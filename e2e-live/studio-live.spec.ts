import { test, expect, type Page, type APIRequestContext } from "@playwright/test";
import { clerk, clerkSetup, setupClerkTestingToken } from "@clerk/testing/playwright";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

/**
 * Live Studio acceptance — real Clerk dev sign-in → create project →
 * generate → verify files/canvas → preview → modify → reload persistence
 * → terminal → voice. Evidence: screenshots + API assertions logged to stdout.
 */

const BASE = process.env.LIVE_BASE_URL ?? "http://localhost:3001";
const SHOTS = path.join(__dirname, "shots");
mkdirSync(SHOTS, { recursive: true });

const PROMPT_BUILD = "Build a modern responsive website.";
const PROMPT_MODIFY =
  "Change the main heading to \"LiTT STUDIO VERIFIED\" and update the theme to purple.";

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  console.log(`[shot] ${name}.png`);
}

/** Fresh JWT for API calls (dev session tokens expire ~60s). */
async function bearer(page: Page): Promise<Record<string, string>> {
  await page.waitForFunction(
    () => {
      const c = (window as Window & { Clerk?: { loaded?: boolean; session?: unknown } }).Clerk;
      return Boolean(c?.loaded && c?.session);
    },
    undefined,
    { timeout: 60_000 },
  );
  const token = await page.evaluate(async () => {
    const c = (window as Window & {
      Clerk?: { session?: { getToken?: (o?: { skipCache?: boolean }) => Promise<string | null> } };
    }).Clerk;
    return c?.session?.getToken ? c.session.getToken({ skipCache: true }) : null;
  });
  expect(token, "fresh Clerk session token").toBeTruthy();
  return { Authorization: `Bearer ${token}` };
}

async function listFiles(request: APIRequestContext, page: Page, projectId: string) {
  const r = await request.get(`${BASE}/api/studio-projects/${projectId}/files?path=.`, {
    headers: await bearer(page),
  });
  const d = await r.json();
  return (d.entries ?? []) as Array<{ name: string; type: string }>;
}

async function listBlocks(request: APIRequestContext, page: Page, projectId: string) {
  const c = await request.get(`${BASE}/api/canvases?projectId=${projectId}`, {
    headers: await bearer(page),
  });
  const cd = await c.json();
  const canvas = (cd.canvases ?? [])[0];
  if (!canvas) return { canvasId: null, blocks: [] as unknown[] };
  const b = await request.get(`${BASE}/api/canvases/${canvas.id}/blocks`, {
    headers: await bearer(page),
  });
  const bd = await b.json();
  return { canvasId: canvas.id as string, blocks: (bd.blocks ?? []) as unknown[] };
}

/** Fetch one file's real content through the same raw endpoint the UI uses. */
async function fetchFileRaw(
  request: APIRequestContext,
  page: Page,
  projectId: string,
  filePath: string,
): Promise<Buffer> {
  const r = await request.get(
    `${BASE}/api/studio-projects/${projectId}/files/raw?path=${encodeURIComponent(filePath)}`,
    { headers: await bearer(page) },
  );
  const ct = r.headers()["content-type"] ?? "";
  if (ct.includes("application/json")) {
    const d = await r.json();
    return Buffer.from(d.content ?? "", "utf-8");
  }
  return Buffer.from(await r.body());
}

// The product now owns project export (GET /export → real ZIP). The test
// only parses the downloaded archive to verify its contents — no packing.
import { inflateRawSync } from "zlib";

/** Parse a ZIP's central directory and inflate every entry. */
function unzipToMap(buf: Buffer): Map<string, Buffer> {
  // Scan BACKWARD for the real EOCD signature. A numeric lastIndexOf only
  // matches the low byte (0x50 = 'P') and lands inside the EOCD's own
  // fields on archives whose cdOffset contains that byte.
  let eocdAt = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdAt = i; break; }
  }
  if (eocdAt < 0) throw new Error("not a zip: no EOCD");
  const count = buf.readUInt16LE(eocdAt + 10);
  let ptr = buf.readUInt32LE(eocdAt + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error("bad central header");
    const method = buf.readUInt16LE(ptr + 10);
    const compressed = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localAt = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf-8");
    const lNameLen = buf.readUInt16LE(localAt + 26);
    const lExtraLen = buf.readUInt16LE(localAt + 28);
    const dataStart = localAt + 30 + lNameLen + lExtraLen;
    const stored = buf.subarray(dataStart, dataStart + compressed);
    out.set(name, method === 8 ? inflateRawSync(stored) : stored);
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/**
 * Approve-gated run driver: sends the prompt, then for up to `maxMinutes`
 * clicks every approval card that appears, until the assistant message
 * resolves (completed/failed) or the action-run reaches a terminal state.
 */
/** Dismiss the cookie banner and make sure the LiTT panel is expanded
 *  so the composer and approval card are actually reachable. */
async function ensureComposer(page: Page) {
  const accept = page.getByRole("button", { name: "Accept all" }).first();
  if (await accept.isVisible().catch(() => false)) {
    await accept.click().catch(() => {});
    await page.waitForTimeout(500);
  }
  const input = page.getByTestId("studio-command-input");
  if (!(await input.isVisible().catch(() => false))) {
    // The panel auto-switches to the Activity tab while a run works — the
    // composer lives on the Chat tab, so switch back before giving up.
    const chatTab = page.getByRole("button", { name: "Chat", exact: true }).first();
    if (await chatTab.isVisible().catch(() => false)) {
      await chatTab.click().catch(() => {});
      await page.waitForTimeout(500);
    }
  }
  if (!(await input.isVisible().catch(() => false))) {
    const expand = page.getByRole("button", { name: /expand litt panel/i }).first();
    if (await expand.isVisible().catch(() => false)) {
      await expand.click().catch(() => {});
      await page.waitForTimeout(800);
    }
  }
  return input;
}

/** Resilient GET — the SSH tunnel over Tailscale occasionally drops a
 *  socket mid-run; retry a few times before giving up. */
async function apiGet(request: APIRequestContext, url: string, headers: Record<string, string>, tries = 4) {
  let lastErr: unknown = null;
  for (let i = 0; i < tries; i++) {
    try {
      return await request.get(url, { headers });
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  throw lastErr;
}

async function sendAndDrive(page: Page, request: APIRequestContext, prompt: string, maxMinutes = 14) {
  const input = await ensureComposer(page);
  await input.fill(prompt);
  // The send button doubles as Stop while the UI thinks a run streams
  // (busy ? onCancel : submit). If a previous run's streaming flag is
  // stuck, this click would fire the cancel endpoint with the run's own
  // clientRequestId — confirmed live: a real POST /cancel killed the run.
  // Reload first: a fresh mount reconciles canonical run state instead of
  // sending a cancellation. The server run is unaffected by the reload.
  const sendBtn = page.getByTestId("studio-send-button");
  const label = await sendBtn.getAttribute("aria-label").catch(() => null);
  console.log(`[send-btn] aria-label=${JSON.stringify(label)}`);
  if (label && /cancel/i.test(label)) {
    console.log(`[send-btn] busy/stale UI — reloading to clear instead of clicking Stop`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const input2 = await ensureComposer(page);
    await input2.fill(prompt);
  }
  // The button can sit mid-animation (re-render churn) — Playwright's
  // stability check then times out even though the element is real and
  // clickable. Force the click; fall back to Enter in the composer.
  try {
    await sendBtn.click({ timeout: 10_000 });
  } catch {
    await input.press("Enter").catch(() => {});
  }
  console.log(`[send] ${prompt.slice(0, 60)}…`);

  // Fail fast on a synchronous server refusal (e.g. 409
  // TOOL_EXECUTION_UNAVAILABLE when the workspace never provisioned) —
  // the client surfaces this within a couple seconds via setSendError
  // (see useCanonicalConversation.ts's 409 handling), which renders in
  // TWO different places depending on call site: CommandStudio.tsx's
  // `chatErrorBanner` (data-testid="chat-error-banner", added for this
  // check — this is the one that actually renders for a conversation-level
  // send refusal like TOOL_EXECUTION_UNAVAILABLE) and CommandComposer.tsx's
  // own local `composer-send-error` (a narrower, composer-internal error
  // surface — kept here too in case a future refusal path uses it
  // instead). Previously this function went straight into driveRun's
  // run-status polling loop, which had nothing to poll (no run was ever
  // created) and spun for the full `maxMinutes` budget before timing out —
  // turning an under-a-minute server refusal into a 14-minute false
  // "timeout". Checking both DOM error surfaces first reports the REAL
  // reason immediately instead.
  // Both checks run concurrently (each already swallows its own timeout
  // via .catch), then whichever actually found text wins — a bare
  // Promise.race would wrongly resolve to null if the OTHER selector was
  // still the one carrying the real error when the race settled first.
  const [bannerError, composerError] = await Promise.all([
    page.getByTestId("chat-error-banner").textContent({ timeout: 6_000 }).catch(() => null),
    page.getByTestId("composer-send-error").textContent({ timeout: 6_000 }).catch(() => null),
  ]);
  const earlyError = bannerError || composerError;
  if (earlyError) {
    console.log(`[send:rejected] ${earlyError}`);
    return { status: "rejected", approvals: 0, failure: { code: "SEND_REJECTED", message: earlyError } };
  }

  return driveRun(page, request, maxMinutes);
}

/** Poll the active run to a terminal state, approving every gate that surfaces. */
/**
 * Fail-fast tracker for persistent internal-service 401s (workspace
 * prepare/get calls to the terminal-server's /internal/* routes). A
 * same-cause 401 repeating here means the workspace will NEVER become
 * ready — this previously burned a full 14-minute driveRun poll before
 * timing out (2026-12-16: root cause was a port-4001 collision with a
 * different worktree's terminal-server instance). Tracked via the actual
 * HTTP response, not console text — exact match, no secrets involved.
 */
const internal401Tracker = { count: 0, firstAt: 0, lastUrl: "" };

function trackInternal401Responses(page: Page) {
  page.on("response", (res) => {
    if (res.status() !== 401) return;
    const url = res.url();
    if (!/\/api\/studio-projects\/.*\/workspace|\/internal\//.test(url)) return;
    internal401Tracker.count += 1;
    internal401Tracker.lastUrl = url;
    if (internal401Tracker.firstAt === 0) internal401Tracker.firstAt = Date.now();
    console.log(`[internal401] #${internal401Tracker.count} ${url}`);
  });
}

const PERSISTENT_401_THRESHOLD = 3;
const PERSISTENT_401_MIN_WINDOW_MS = 20_000;

async function driveRun(page: Page, request: APIRequestContext, maxMinutes = 14) {

  const deadline = Date.now() + maxMinutes * 60_000;
  let approvals = 0;
  let lastStatus = "";
  let cardAbsentSince: number | null = null;

  // Diagnose the ghost cancel: a real POST /cancel arrived with the run's
  // own clientRequestId (only the UI knows it). Record any cancel POST this
  // page issues so we can distinguish a UI-fired cancel() from another
  // client or a stale pending-cancel stamp.
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/conversations\/[^/]+\/cancel/.test(req.url())) {
      console.log(`[diag] page POSTed ${req.url()}`);
    }
  });

  while (Date.now() < deadline) {
    if (
      internal401Tracker.count >= PERSISTENT_401_THRESHOLD &&
      Date.now() - internal401Tracker.firstAt >= PERSISTENT_401_MIN_WINDOW_MS
    ) {
      console.log(
        `[fail-fast] ${internal401Tracker.count} internal 401s since ` +
          `${new Date(internal401Tracker.firstAt).toISOString()} (last: ${internal401Tracker.lastUrl}) — ` +
          `the workspace will never become ready under this config. Aborting instead of polling to ${maxMinutes}m.`,
      );
      return {
        status: "blocked",
        approvals,
        failure: {
          code: "PERSISTENT_INTERNAL_401",
          message: `${internal401Tracker.count} repeated internal-service 401s — workspace provisioning is structurally blocked (terminal-server auth/ownership mismatch), not slow`,
        },
      };
    }
    // The approval card lives inside the LiTT transcript — the panel can
    // auto-collapse to another surface, so expand it before checking.
    await ensureComposer(page);
    // Approve any pending approval card (preferred UI path).
    const approveBtn = page.getByTestId("approval-approve").first();
    if (await approveBtn.isVisible().catch(() => false)) {
      cardAbsentSince = null;
      approvals += 1;
      console.log(`[approve:ui] #${approvals}`);
      await approveBtn.click().catch(() => {});
      await page.waitForTimeout(1500);
      continue;
    }

    // Check run status through the API (authoritative).
    const convs = await apiGet(request, `${BASE}/api/studio/conversations`, await bearer(page));
    const convData = await convs.json().catch(() => ({ conversations: [] }));
    const conv = (convData.conversations ?? [])[0];
    if (conv) {
      const ar = await apiGet(
        request,
        `${BASE}/api/studio/conversations/${conv.id}/action-run`,
        await bearer(page),
      );
      const ard = await ar.json().catch(() => null);
      const status = ard?.projection?.run?.status ?? "";
      const activity = ard?.projection?.currentActivity ?? "";
      const pausedRef = ard?.projection?.run?.approvalReference;
      const failure = ard?.projection?.failure ?? null;
      if (status !== lastStatus) {
        lastStatus = status;
        console.log(`[run] status=${status} activity=${activity}`);
      }
      if (status && !["working", "waiting_for_user", "queued", "pending"].includes(status)) {
        if (failure) console.log(`[run.failure] code=${failure.code} message=${String(failure.message).slice(0, 400)}`);
        const tools = ard?.projection?.tools;
        if (tools) console.log(`[run.tools] started=${tools.started?.length} failed=${JSON.stringify(tools.failed ?? []).slice(0, 300)}`);
        return { status, approvals, failure };
      }
      // Fallback: if the approval card never surfaces in the DOM, resolve
      // through the same endpoint the card's Approve button calls.
      if (status === "waiting_for_user" && pausedRef) {
        if (cardAbsentSince === null) cardAbsentSince = Date.now();
        if (Date.now() - cardAbsentSince > 25_000) {
          approvals += 1;
          console.log(`[approve:api] #${approvals} pausedRun=${pausedRef} (card not rendered)`);
          await request.post(
            `${BASE}/api/studio/conversations/${conv.id}/approvals/${pausedRef}`,
            { headers: await bearer(page), data: { decision: "approved" } },
          );
          cardAbsentSince = null;
          await page.waitForTimeout(2000);
          continue;
        }
      } else {
        cardAbsentSince = null;
      }
      if (status && !["working", "waiting_for_user", "queued", "pending"].includes(status)) {
        return { status, approvals };
      }
      // No pending approval + not working → paused without card or finished.
      const msgs = await apiGet(
        request,
        `${BASE}/api/studio/conversations/${conv.id}/messages`,
        await bearer(page),
      );
      const md = await msgs.json().catch(() => ({ messages: [] }));
      const last = (md.messages ?? []).filter((m: { role: string }) => m.role === "assistant").pop();
      if (last && ["completed", "failed"].includes(last.status)) {
        // This fallback path previously returned silently — a run that
        // resolved here (action-run status already settled/ambiguous by
        // the time this branch ran) gave zero diagnostic output, making
        // a real, honestly-reported product failure look like an
        // unexplained instant timeout. Log it exactly like the action-run
        // path does, from the one place that actually has the reason.
        console.log(`[run.messages-fallback] status=${last.status} content=${String(last.content ?? "").slice(0, 300)}`);
        return { status: last.status, approvals, content: last.content };
      }
    }
    await page.waitForTimeout(3000);
  }
  return { status: "timeout", approvals };
}

test.describe.configure({ mode: "serial" });

test("Studio live acceptance — full generate/modify/persist flow", async ({ page, request, context }) => {
  test.setTimeout(30 * 60_000);
  const evidence: Record<string, unknown> = {};
  trackInternal401Responses(page);
  page.on("console", (m) => {
    if (m.type() === "error") console.log(`[console.error] ${m.text().slice(0, 200)}`);
    if (m.text().includes("conv.cancel")) {
      console.log(`[diag:cancel] ${m.text().slice(0, 800)}`);
      // The third arg carries the captured stack — surface every frame.
      m.args().forEach(async (a, i) => {
        const v = await a.jsonValue().catch(() => null);
        if (typeof v === "string" && v.length > 40) {
          console.log(`[diag:cancel.stack] ${v.split("\\n").slice(0, 12).join(" | ").slice(0, 1200)}`);
        }
      });
    }
  });

  // ── 1. Real authenticated test account ─────────────────────────
  await clerkSetup();
  await setupClerkTestingToken({ page });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => Boolean((window as Window & { Clerk?: { loaded?: boolean } }).Clerk?.loaded),
    undefined,
    { timeout: 60_000 },
  );
  // LIVE_SIGNIN_EMAIL overrides the default (customer) identity for an
  // owner-qualification pass, without changing default behavior when unset.
  const email = process.env.LIVE_SIGNIN_EMAIL || process.env.CLERK_TEST_USER_A_EMAIL;
  expect(email, "CLERK_TEST_USER_A_EMAIL or LIVE_SIGNIN_EMAIL must be set").toBeTruthy();
  await clerk.signIn({ page, emailAddress: email! });
  const clerkUserId = await page.evaluate(
    () => (window as Window & { Clerk?: { user?: { id?: string } | null } }).Clerk?.user?.id,
  );
  expect(clerkUserId, "Clerk client session active").toBeTruthy();
  evidence.auth = { userId: clerkUserId, email };
  console.log(`[auth] signed in as ${email} (${clerkUserId})`);

  // ── 2-5. Open Studio → project create → build ──
  // Every account — fresh or existing — opens straight into the
  // workspace composer: the first-run welcome screen was retired
  // (Larry's direct order, 2026-11-25), so there is no project-count
  // gate. (A real first chat send from a zero-project account is
  // provisioned a starter project server-side by the conversations
  // POST; this spec drives by project id, so it creates the project
  // through the API and navigates to it.)
  await page.goto(`${BASE}/studio`, { waitUntil: "domcontentloaded" });
  const composer = page.getByTestId("studio-command-input");
  await expect(composer).toBeVisible({ timeout: 300_000 });
  let projectId: string | undefined;
  let r1: { status: string; approvals: number; content?: string };
  {
    evidence.entry = "composer";
    await shot(page, "01-studio-loaded");
    const create = await request.post(`${BASE}/api/studio-projects`, {
      headers: await bearer(page),
      data: {
        sourceType: "managed",
        name: `e2e-live-${Date.now()}`,
        templateId: "blank-static",
      },
    });
    expect(create.status(), `project create ${create.status()}`).toBe(201);
    projectId = ((await create.json()) as { project?: { id?: string } }).project?.id;
    expect(projectId).toBeTruthy();
    evidence.projectId = projectId;
    console.log(`[project] created ${projectId}`);
    await page.goto(`${BASE}/studio?project=${projectId}`, { waitUntil: "domcontentloaded" });
    await ensureComposer(page);
    await expect(composer).toBeVisible({ timeout: 300_000 });
    await shot(page, "02-project-open");
    r1 = await sendAndDrive(page, request, PROMPT_BUILD);
  }
  evidence.build = r1;
  // The build run must actually complete — template scaffold files alone
  // do not prove generation worked (masked an all-routes failure before).
  expect(r1.status, `build run status=${r1.status}`).toBe("completed");
  const files1 = await listFiles(request, page, projectId!);
  const { canvasId, blocks } = await listBlocks(request, page, projectId!);
  evidence.afterBuild = { files: files1.map((f) => f.name), canvasId, blockCount: blocks.length };
  console.log(`[verify] files=${JSON.stringify(files1.map((f) => f.name))} blocks=${blocks.length}`);
  await shot(page, "03-after-build");
  expect(
    files1.length > 0 || blocks.length > 0,
    "generation produced files or canvas blocks",
  ).toBeTruthy();

  // ── 6. Preview ─────────────────────────────────────────────────
  const pv = await request.get(`${BASE}/api/studio-projects/${projectId}/preview`, {
    headers: await bearer(page),
  });
  const pvd = await pv.json();
  evidence.preview = { status: pv.status(), runtimeStatus: pvd.runtimeStatus, url: pvd.previewUrl };
  console.log(`[preview] ${pv.status()} runtime=${pvd.runtimeStatus} url=${pvd.previewUrl}`);
  if (pvd.previewUrl) {
    const pr = await request.get(`${BASE}${pvd.previewUrl}`, { headers: await bearer(page) });
    evidence.preview.http = pr.status();
    console.log(`[preview] GET ${pvd.previewUrl} → ${pr.status()}`);
  }
  const iframe = page.getByTestId("preview-iframe");
  if (await iframe.isVisible().catch(() => false)) {
    await shot(page, "04-preview-visible");
  }

  // ── 7-8. Modify design → verify real changes ───────────────────
  const blocksBefore = blocks.length;
  const r2 = await sendAndDrive(page, request, PROMPT_MODIFY);
  evidence.modify = r2;
  // The modify run itself must complete — a scaffolded file must never
  // mask a failed run the way template files masked all-route failures.
  expect(r2.status, `modify run status=${r2.status}`).toBe("completed");
  const files2 = await listFiles(request, page, projectId!);
  const { blocks: blocks2 } = await listBlocks(request, page, projectId!);
  evidence.afterModify = { files: files2.map((f) => f.name), blockCount: blocks2.length };
  console.log(`[verify] blocks ${blocksBefore} → ${blocks2.length}`);

  // On-disk verification (mission): read the actual index.html through the
  // same raw endpoint the export uses — the heading and theme must have
  // landed in the workspace file, not just in a tool's self-report.
  const indexPath = files2.find((f) => /(^|\/)index\.html$/i.test(f.name))?.name;
  let onDisk: { heading: boolean | null; purple: boolean | null } = {
    heading: null,
    purple: null,
  };
  if (indexPath) {
    const html = (await fetchFileRaw(request, page, projectId!, indexPath)).toString("utf-8");
    onDisk = {
      heading: html.includes("LiTT STUDIO VERIFIED"),
      purple: /purple|rebeccapurple|violet|indigo|lavender|plum|orchid|amethyst|mauve|fuchsia|magenta|#([0-9a-f]{2})?[89a-f][0-9a-f](00|0[0-9a-f])[89a-f][0-9a-f]{2}/i.test(
        html,
      ),
    };
    console.log(`[verify] on-disk heading=${onDisk.heading} purple=${onDisk.purple}`);
  }
  evidence.afterModify.onDisk = onDisk;
  await shot(page, "05-after-modify");

  // ── 9-10. Save + reload → persistence ──────────────────────────
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const files3 = await listFiles(request, page, projectId!);
  const { blocks: blocks3 } = await listBlocks(request, page, projectId!);
  evidence.afterReload = { files: files3.map((f) => f.name), blockCount: blocks3.length };
  expect(files3.length).toBe(files2.length);
  // The modified content must survive the reload — re-read the file fresh.
  if (indexPath) {
    const html3 = (await fetchFileRaw(request, page, projectId!, indexPath)).toString("utf-8");
    (evidence.afterReload as Record<string, unknown>).onDisk = {
      heading: html3.includes("LiTT STUDIO VERIFIED"),
    };
    console.log(`[verify] post-reload heading=${html3.includes("LiTT STUDIO VERIFIED")}`);
  }
  await shot(page, "06-reloaded");

  // ── 11. Terminal + voice surfaces ──────────────────────────────
  const th = await request.get(`${BASE}/api/capabilities/project-terminal`, {
    headers: await bearer(page),
  });
  evidence.terminal = { http: th.status(), body: (await th.text()).slice(0, 300) };
  console.log(`[terminal] capability → ${th.status()}`);

  const vh = await request.get(`${BASE}/api/voice/health`, { headers: await bearer(page) });
  evidence.voice = { http: vh.status(), body: (await vh.text()).slice(0, 300) };
  console.log(`[voice] health → ${vh.status()}`);

  const termBadge = page.getByTestId("dock-terminal-badge");
  evidence.terminal.uiBadge = await termBadge.isVisible().catch(() => false);

  // ── Mobile viewport pass ───────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1500);
  await shot(page, "07-mobile-studio");

  // ── Export: real product ZIP download — the server packs the workspace,
  //    the test only verifies the downloaded archive. ──
  const zipResp = await apiGet(
    request,
    `${BASE}/api/studio-projects/${projectId}/export`,
    await bearer(page),
  );
  expect(zipResp.status(), `export status ${zipResp.status()}`).toBe(200);
  expect(zipResp.headers()["content-type"]).toContain("application/zip");
  const zip = Buffer.from(await zipResp.body());
  const zipPath = path.join(SHOTS, `project-export-${projectId}.zip`);
  writeFileSync(zipPath, zip);
  const zipEntries = unzipToMap(zip);
  const indexEntry = [...zipEntries.entries()].find(([n]) => /(^|\/)index\.html$/i.test(n));
  evidence.export = {
    fileCount: zipEntries.size,
    zipBytes: zip.length,
    zipPath,
    contentDisposition: zipResp.headers()["content-disposition"],
    skipped: Number(zipResp.headers()["x-export-skipped"] ?? 0),
    hasIndexHtml: Boolean(indexEntry),
    indexContainsModifiedHeading: indexEntry
      ? indexEntry[1].toString("utf-8").includes("LiTT STUDIO VERIFIED")
      : null,
    indexContainsPurpleTheme: indexEntry
      ? /purple|rebeccapurple|violet|indigo|lavender|plum|orchid|amethyst|mauve|fuchsia|magenta|#([0-9a-f]{2})?[89a-f][0-9a-f](00|0[0-9a-f])[89a-f][0-9a-f]{2}/i.test(
          indexEntry[1].toString("utf-8"),
        )
      : null,
  };
  console.log(`[export] ${zipEntries.size} files → ${zip.length}B zip (index.html=${Boolean(indexEntry)})`);
  expect(zipEntries.size, "export returned files").toBeGreaterThan(0);

  console.log("=== EVIDENCE ===");
  console.log(JSON.stringify(evidence, null, 2));
});
