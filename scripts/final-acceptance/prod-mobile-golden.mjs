/**
 * LiTT V1 Final Acceptance — Production Mobile Golden Journey
 *
 * Drives a REAL authenticated session on https://www.litlabs.net from a
 * Pixel-7-class mobile context:
 *
 *   sign-in (Clerk sign_in_token redeemed on BASE's /sign-in page)
 *   → Studio → mobile chat (chat-first: plain entry is chat only,
 *     Board/Preview opens on demand) → real build request
 *   → SSE stream capture (tool_execution, preview, deploy events)
 *   → live preview iframe verification (CSP frame-src / XFO proof)
 *   → keyboard-shrink composer survival
 *   → deploy + production URL verification (when ship routing engages)
 *
 * Auth: Clerk Backend API sign_in_tokens → real browser session.
 * No mocks. No test routes. No bypassed middleware.
 *
 * Usage:
 *   CLERK_SECRET_KEY=sk_live_... node scripts/final-acceptance/prod-mobile-golden.mjs
 *   node scripts/final-acceptance/prod-mobile-golden.mjs --env-file /path/.env
 *
 * Optional env:
 *   LITT_PROD_BASE_URL        (default https://www.litlabs.net)
 *   LITT_ACCEPTANCE_USER_ID   (default the known QA user; REQUIRED in CI —
 *                              see below, this script refuses to silently
 *                              fall back when running under GitHub Actions)
 *   LITT_ACCEPTANCE_PROMPT    (default a small static landing page build)
 *   LITT_ACCEPTANCE_DEPLOY    "1" to request deploy in the prompt (default on)
 *   LITT_GOLDEN_PROJECT_ID    the permanent "Golden Acceptance — Ember Roast"
 *                              project. REQUIRED in CI — every run mutates
 *                              this project; local runs without it create the
 *                              project once under the canonical name.
 */

import { chromium, devices } from "@playwright/test";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "fs";
import path from "path";
import { resolveAcceptanceUserId } from "./acceptance-user.mjs";
import { exitCodeForVerdict } from "./verdict-exit.mjs";
import { ensureMobileChatVisible, openMobileBoardPreview } from "./mobile-chat-surface.mjs";
import { driveApprovalChain, DEPLOY_TOOL_IDS } from "./approval-chain.mjs";
import {
  nodeWait,
  withTimeout,
  boundedClose,
  attachCrashRecorder,
  applyCrashToVerdict,
  startResourceSampler,
  launchFullChromium,
  killProcessTree,
  hasBrowserDisconnected,
  reclassifyDisconnectedCleanup,
  cleanupFailureEntries,
  SKIPPED_BROWSER_DISCONNECTED,
} from "./harness-guard.mjs";

// ─── Config ────────────────────────────────────────────────────
const BASE = (process.env.LITT_PROD_BASE_URL || "https://www.litlabs.net").replace(/\/$/, "");

// GITHUB_ACTIONS is set unconditionally by every Actions runner (unlike CI,
// which is only present if a step opts in), so it's the reliable signal that
// we're in the production CI run rather than a local/manual invocation.
const FRESH_ACCOUNT_REQUESTED = process.env.LITT_ACCEPTANCE_FRESH_ACCOUNT === "1";
let USER_ID = FRESH_ACCOUNT_REQUESTED
  ? resolveAcceptanceUserId({ isCI: true, envUserId: process.env.LITT_ACCEPTANCE_USER_ID })
  : resolveAcceptanceUserId({
      isCI: process.env.GITHUB_ACTIONS === "true",
      envUserId: process.env.LITT_ACCEPTANCE_USER_ID,
    });
const DEPLOY_REQUESTED = (process.env.LITT_ACCEPTANCE_DEPLOY ?? "1") !== "0";

const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

// The permanent golden project. Every CI run mutates THIS project — no more
// timestamped throwaway copies. Registered as the LITT_GOLDEN_PROJECT_ID
// repository secret; in CI an unset value fails the run clearly (same rule
// as LITT_ACCEPTANCE_USER_ID) rather than silently creating a new project.
// Local/manual runs may omit it — the script then creates the project under
// the canonical name so it can be adopted as the permanent one.
const GOLDEN_PROJECT_ID = process.env.LITT_GOLDEN_PROJECT_ID?.trim() || null;
const GOLDEN_PROJECT_NAME = "Golden Acceptance — Ember Roast";
const FRESH_PROJECT_TEMPLATE = process.env.LITT_ACCEPTANCE_TEMPLATE_ID?.trim() || "empty-static";
const REUSE_GOLDEN_PROJECT = !!GOLDEN_PROJECT_ID && !FRESH_ACCOUNT_REQUESTED;

// The exact literal the run asks the model to write. The stamp makes every
// run's mutation verifiably fresh on the permanent project — a no-op answer
// ("it's already there") can never produce this text.
const GOLDEN_MARKER = `Golden build ${STAMP}`;
const PROMPT =
  process.env.LITT_ACCEPTANCE_PROMPT ||
  (REUSE_GOLDEN_PROJECT
    ? DEPLOY_REQUESTED
      ? `In the Ember Roast landing site in index.html, update the footer so it contains exactly this text: ${GOLDEN_MARKER}. Keep everything else unchanged, then publish it live to a public URL.`
      : `In the Ember Roast landing site in index.html, update the footer so it contains exactly this text: ${GOLDEN_MARKER}. Keep everything else unchanged.`
    : DEPLOY_REQUESTED
      ? "Build a simple single-page landing site for a coffee roastery called Ember Roast with a hero, a menu section, and a contact section. This is an empty static workspace: write the runnable entry at the workspace root as index.html (not public/index.html), then publish it live to a public URL."
      : "Build a simple single-page landing site for a coffee roastery called Ember Roast with a hero, a menu section, and a contact section. This is an empty static workspace: write the runnable entry at the workspace root as index.html (not public/index.html).");
const ARTIFACT_DIR = path.join("artifacts", "final-acceptance", STAMP);
const SHOT_DIR = path.join(ARTIFACT_DIR, "screenshots");
mkdirSync(SHOT_DIR, { recursive: true });

const KEYBOARD_VIEWPORT = { width: 412, height: 500 };

// ─── Env loading (never printed) ───────────────────────────────
function loadSecret() {
  if (process.env.CLERK_SECRET_KEY) return process.env.CLERK_SECRET_KEY;
  const envFile = process.argv.find((a) => a.startsWith("--env-file="))?.split("=")[1];
  if (envFile && existsSync(envFile)) {
    const content = readFileSync(envFile, "utf-8");
    const m = content.match(/CLERK_SECRET_KEY=(sk_\S+)/);
    if (m) return m[1].trim();
  }
  throw new Error("CLERK_SECRET_KEY not available (env or --env-file)");
}

// ─── Result accumulator ────────────────────────────────────────
const verdict = {
  base: BASE,
  userId: USER_ID,
  goldenProjectId: GOLDEN_PROJECT_ID,
  prompt: PROMPT,
  startedAt: new Date().toISOString(),
  steps: {},
  sseEvents: [],
  consoleErrors: [],
  pageErrors: [],
  filesChangedEvents: [],
  networkSummary: [],
  screenshots: [],
  verdict: "INCOMPLETE",
  notes: [],
  freshAccount: false,
  crash: null,
  crashEvents: [],
  browser: null,
  resourceSamples: [],
  cleanup: [],
};

let lastStepName = null;

function step(name, ok, detail) {
  lastStepName = name;
  verdict.steps[name] = { ok, detail: detail ?? null, at: new Date().toISOString() };
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function shot(page, name) {
  const p = path.join(SHOT_DIR, `${name}.png`);
  // Bounded: a screenshot against a crashed renderer must not hang
  // the attempt before its verdict/result can be recorded.
  await withTimeout(`screenshot:${name}`, () =>
    page.screenshot({ path: p, animations: "disabled" }), 15_000);
  verdict.screenshots.push(p);
}

// The cookie-consent dialog can re-render after full navigations
// (goto/goBack) and overlays the mobile trigger + composer. Dismiss it
// whenever it appears so assertions hit the real surface underneath.
async function dismissCookieConsent(page) {
  const btn = page
    .getByRole("button", { name: /accept all|essential only/i })
    .first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click().catch(() => {});
    await page.waitForTimeout(500);
  }
}

// Mobile chat surface: plain entry is chat only (hybrid shell chat
// column + composer, Board pull-up tab standing by). The retired
// classic-layout litt-mobile-sheet never mounts in the studio
// destination, so this vehicle must not wait for it — that mismatch
// was the 2026-12-30 golden 0/10. ensureMobileChatVisible /
// openMobileBoardPreview (mobile-chat-surface.mjs) drive the current
// surface and return through the Board's Back to chat when needed.

// ─── Clerk sign-in token ───────────────────────────────────────
// Returns the raw ticket token (not the magic-link URL). The magic link
// redeems through Clerk's Frontend API and lands on the instance's
// configured sign-in page — the production host, not BASE — so the harness
// redeems the ticket directly on BASE's own /sign-in page instead (see
// Step 1). The prebuilt <SignIn> component consumes __clerk_ticket.
async function createSignInToken(secretKey) {
  const resp = await fetch("https://api.clerk.com/v1/sign_in_tokens", {
    method: "POST",
    headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: USER_ID, expires_in_seconds: 900 }),
  });
  if (!resp.ok) throw new Error(`sign_in_tokens failed: ${resp.status}`);
  const data = await resp.json();
  if (!data.token) throw new Error("sign_in_tokens response missing token");
  return data.token;
}

// ─── SSE parser ────────────────────────────────────────────────
function parseSSE(raw) {
  const events = [];
  for (const chunk of raw.split("\n\n")) {
    const line = chunk.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      events.push({ type: "DONE" });
      continue;
    }
    try {
      events.push(JSON.parse(payload));
    } catch {
      events.push({ type: "unparsed", payload: payload.slice(0, 200) });
    }
  }
  return events;
}

// ─── Main ──────────────────────────────────────────────────────
async function main() {
  const secretKey = loadSecret();
  const signInToken = await createSignInToken(secretKey);

  // Full Chromium build via launchServer+connect — never the
  // headless shell (2027-01-01 strict Golden attempts 2/11: shell
  // renderer crashed with heap/RAM healthy). Fail closed: no shell
  // fallback if the full build cannot launch.
  const launched = await launchFullChromium(chromium);
  const browser = launched.browser;
  const browserServer = launched.browserServer;
  verdict.browser = {
    channel: launched.channel,
    version: launched.version,
    headless: true,
    pid: launched.pid,
  };
  console.log(`browser: channel=${launched.channel} version=${launched.version}`);
  const context = await browser.newContext({
    ...devices["Pixel 7"],
    recordVideo: { dir: path.join(ARTIFACT_DIR, "video"), size: { width: 412, height: 915 } },
  });

  // Evidence collectors installed before any navigation.
  await context.addInitScript(() => {
    window.__littFilesChanged = [];
    window.addEventListener("studio:files-changed", (e) => {
      window.__littFilesChanged.push({ at: Date.now(), detail: e?.detail ?? null });
    });
    // Run the golden journey in AUTO execution mode — the same mode a user
    // can select in the Studio header. AUTO auto-approves the workspace-safe
    // tool set (files.write, mkdir, rename, patch, commit) so the autonomous
    // build chain streams to completion on a single SSE session. The ACT
    // approval gate and the sensitive-action gate (deploy.execute, push,
    // delete) are intentionally NOT bypassed — they are proven separately.
    try { localStorage.setItem("litt:executionMode", "auto"); } catch {}
  });

  // With launchServer+connect, recordVideo.dir is server-side and
  // its temp artifacts are deleted on server close — recordings
  // must be pulled back with video.saveAs() before disconnect
  // (Greptile, PR #1408; verified on the PC). Collect every page's
  // video handle as pages open.
  const pageVideos = [];
  context.on("page", (p) => {
    const v = p.video();
    if (v) pageVideos.push(v);
  });

  const page = await context.newPage();

  // Crash diagnostics (2027-01-01 attempts 1/8): record renderer
  // crash / browser disconnect with step context, trace the run
  // (saved on failure), and sample JS heap + host free RAM so the
  // next crash is classifiable. A crash still fails the attempt.
  const crashRecorder = attachCrashRecorder({
    page,
    browser,
    verdict,
    getStep: () => lastStepName,
  });
  const tracingStart = await withTimeout("tracing_start", () =>
    // No screenshots/snapshots: they ballooned traces to 124-170MB
    // and tracing_stop timed out / lost JPEGs on the crash path
    // (attempts 9/11). Events + sources-off trace stays small.
    context.tracing.start({ screenshots: false, snapshots: false, sources: false }), 15_000);
  if (tracingStart.outcome !== "ok") {
    verdict.notes.push(`tracing start ${tracingStart.outcome}: ${tracingStart.error ?? ""}`);
  }
  const resourceSampler = startResourceSampler({
    page,
    verdict,
    getStep: () => lastStepName,
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      verdict.consoleErrors.push(msg.text().slice(0, 400));
    }
  });
  page.on("pageerror", (err) => verdict.pageErrors.push(String(err).slice(0, 400)));

  // Capture the canonical chat/build API exchange.
  let messagesApiSeen = null;
  let messagesApiBody = null;
  let messagesApiResponseBody = null;
  page.on("response", (resp) => {
    const url = resp.url();
    if (/\/api\//.test(url)) {
      verdict.networkSummary.push({ status: resp.status(), url: url.replace(BASE, "") });
    }
    if (/\/api\/studio\/conversations\/[^/]+\/messages/.test(url) && resp.request().method() === "POST") {
      messagesApiSeen = { status: resp.status(), url };
      messagesApiBody = resp.request().postData();
      resp.body().then((b) => { messagesApiResponseBody = b.toString("utf8"); }).catch(() => {});
    }
  });

  // Inject a fetch interceptor to capture SSE events in real-time.
  // Playwright's resp.body() waits for the entire stream to close, which
  // may take minutes for long agent loops. This interceptor captures
  // events as they arrive and stores them in window.__littSSEEvents.
  await page.addInitScript(() => {
    window.__littSSEEvents = [];
    window.__littSSEComplete = false;
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
      const resp = await origFetch.apply(this, args);
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url ?? "";
      if (/\/api\/studio\/conversations\/[^/]+\/messages/.test(url)) {
        const contentType = resp.headers.get("content-type") ?? "";
        if (contentType.includes("text/event-stream") && resp.body) {
          // resp.clone() tees the stream — reading the original body here would
          // lock it and the app's own getReader() would throw, breaking the run.
          const reader = resp.clone().body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          (async () => {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) { window.__littSSEComplete = true; break; }
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";
                let currentEvent = null;
                for (const line of lines) {
                  if (line.startsWith("data: ")) {
                    try {
                      const evt = JSON.parse(line.slice(6));
                      window.__littSSEEvents.push(evt);
                    } catch {}
                  }
                }
              }
            } catch {
              window.__littSSEComplete = true;
            }
          })();
        }
      }
      return resp;
    };
  });

  try {
    // ── Step 1: sign in via ticket on the configured origin ──
    // Redeem the ticket on BASE's own /sign-in page: the prebuilt <SignIn>
    // component consumes __clerk_ticket and the session cookie is set on
    // BASE's origin. (Visiting Clerk's magic-link URL instead redeems
    // through Clerk's Frontend API and lands on the instance's configured
    // sign-in page — the production host — so the session would belong to
    // the wrong origin and the auth probe below would fail.)
    // After success the page redirects to /studio, the app's default
    // post-login destination.
    const baseOrigin = new URL(BASE).origin;
    const signInPage = `${BASE}/sign-in?__clerk_ticket=${encodeURIComponent(signInToken)}`;
    await page.goto(signInPage, { waitUntil: "domcontentloaded", timeout: 60_000 });
    // Wait until the browser has left /sign-in for a post-login page, then
    // verify the landing URL's origin is exactly BASE. A landing anywhere
    // else means the session belongs to another host and the auth probe
    // below would be meaningless — fail fast with the actual URL recorded.
    let landedUrl = page.url();
    try {
      await page.waitForURL((url) => {
        const u = new URL(url);
        return u.origin === baseOrigin && !u.pathname.startsWith("/sign-in");
      }, { timeout: 60_000 });
      landedUrl = page.url();
    } catch (err) {
      landedUrl = page.url();
      step("sign_in_origin", false,
        `never left /sign-in on ${baseOrigin} (still at ${landedUrl}): ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    const landed = new URL(landedUrl);
    step("sign_in_origin", landed.origin === baseOrigin,
      `landed ${landedUrl} (origin ${landed.origin}, expected ${baseOrigin})`);
    if (landed.origin !== baseOrigin) {
      throw new Error(`sign-in landed on ${landed.origin}, expected origin ${baseOrigin}`);
    }
    await page.waitForTimeout(4000);
    const authProbe = await page.request.get(`${BASE}/api/studio-projects`, { timeout: 60_000 });
    step("sign_in", authProbe.status() === 200, `GET /api/studio-projects → ${authProbe.status()}`);
    const authBody = await authProbe.json().catch(() => null);
    const initialProjects = Array.isArray(authBody?.projects) ? authBody.projects : [];
    const freshAccountProof = FRESH_ACCOUNT_REQUESTED && authProbe.status() === 200 && initialProjects.length === 0;
    verdict.freshAccount = freshAccountProof;
    step("fresh_account", freshAccountProof,
      FRESH_ACCOUNT_REQUESTED
        ? `new Clerk user ${USER_ID} has ${initialProjects.length} existing project(s)`
        : "fresh-account mode is required for this acceptance");
    await shot(page, "01-signed-in");

    // ── Step 1.5: resolve the permanent golden project + provision workspace ──
    // When LITT_GOLDEN_PROJECT_ID is set the run reuses that exact project —
    // persistence across runs is part of what the acceptance proves. Without
    // it (local/manual runs only) the script creates the project once under
    // the canonical name; CI refuses to run without the ID.
    let projectId = null;
    if (REUSE_GOLDEN_PROJECT) {
      const getResp = await page.request.get(`${BASE}/api/studio-projects/${GOLDEN_PROJECT_ID}`, { timeout: 60_000 });
      const getBody = await getResp.json().catch(() => null);
      const found = getResp.status() === 200 && (getBody?.project?.id ?? getBody?.id) === GOLDEN_PROJECT_ID;
      projectId = found ? GOLDEN_PROJECT_ID : null;
      verdict.projectId = projectId;
      verdict.workspaceId = getBody?.project?.workspaceId ?? getBody?.workspaceId ?? null;
      step("golden_project_resolved", found, `GET /api/studio-projects/${GOLDEN_PROJECT_ID} → ${getResp.status()}`);
    } else {
      const projResp = await page.request.post(`${BASE}/api/studio-projects`, {
        data: { sourceType: "blank", name: GOLDEN_PROJECT_NAME, templateId: FRESH_PROJECT_TEMPLATE },
        timeout: 60_000,
      });
      const projBody = await projResp.json().catch(() => null);
      projectId = projBody?.project?.id ?? null;
      step("golden_project_resolved", projResp.status() === 201 && !!projectId,
        `created dedicated ${FRESH_PROJECT_TEMPLATE} project "${GOLDEN_PROJECT_NAME}" HTTP ${projResp.status()} id=${projectId}`);
      if (projectId && !FRESH_ACCOUNT_REQUESTED) verdict.notes.push(`adopt as permanent: LITT_GOLDEN_PROJECT_ID=${projectId}`);
    }

    let workspaceReady = false;
    if (projectId) {
      const prepResp = await page.request.post(`${BASE}/api/studio-projects/${projectId}/workspace/prepare`, { timeout: 120_000 });
      const prepBody = await prepResp.json().catch(() => null);
      verdict.notes.push(`workspace/prepare → ${prepResp.status()} ${JSON.stringify(prepBody)?.slice(0, 200)}`);
      workspaceReady = prepResp.status() === 200 && prepBody?.workspaceStatus === "ready";
      // If a 409 "provisioning" race occurred, poll the preview endpoint until ready.
      const prepDeadline = Date.now() + 3 * 60 * 1000;
      while (!workspaceReady && Date.now() < prepDeadline) {
        await page.waitForTimeout(5000);
        const st = await page.request.get(`${BASE}/api/studio-projects/${projectId}/preview`, { timeout: 30_000 }).catch(() => null);
        const proj = await page.request.get(`${BASE}/api/studio-projects/${projectId}`, { timeout: 30_000 }).catch(() => null);
        const pj = proj ? await proj.json().catch(() => null) : null;
        if (pj?.project?.workspaceStatus === "ready" || pj?.workspaceStatus === "ready") workspaceReady = true;
      }
      step("workspace_ready", workspaceReady, `projectId=${projectId}`);

      // The explicit empty-static contract is stronger than merely having a
      // blank-looking preview: before the first request the managed workspace
      // must contain no user application files. Git metadata is not a user
      // project file and is intentionally excluded from this proof.
      const filesResp = await page.request.get(
        `${BASE}/api/studio-projects/${projectId}/files?path=${encodeURIComponent(".")}`,
        { timeout: 60_000 },
      ).catch(() => null);
      const filesBody = filesResp ? await filesResp.json().catch(() => null) : null;
      const entries = Array.isArray(filesBody?.entries) ? filesBody.entries : [];
      const userEntries = entries.filter((entry) => entry?.name !== ".git");
      step("fresh_project_zero_user_files",
        !REUSE_GOLDEN_PROJECT && FRESH_PROJECT_TEMPLATE === "empty-static" && filesResp?.status() === 200 && userEntries.length === 0,
        `template=${FRESH_PROJECT_TEMPLATE} HTTP ${filesResp?.status() ?? "unreachable"} userFiles=${userEntries.length}`);
    }

    // Always start a new conversation. Selecting the first existing
    // conversation is convenient in Studio, but invalid for acceptance: it
    // can silently reuse an old run and make a fresh account claim false.
    let conversationId = null;
    if (projectId) {
      const conversationResp = await page.request.post(`${BASE}/api/studio/conversations`, {
        data: { projectId, title: GOLDEN_PROJECT_NAME, activeAgentSlug: "litt" },
        timeout: 60_000,
      });
      const conversationBody = await conversationResp.json().catch(() => null);
      conversationId = conversationBody?.conversation?.id ?? null;
      step("fresh_conversation", conversationResp.status() === 201 && !!conversationId,
        `created conversation HTTP ${conversationResp.status()} id=${conversationId}`);
    } else {
      step("fresh_conversation", false, "no project available for a new conversation");
    }

    // ── Step 2: Studio loads on mobile with the project selected ──
    const studioResp = await page.goto(`${BASE}/studio?project=${projectId ?? ""}&conversation=${conversationId ?? ""}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    step("studio_load", studioResp?.status() === 200, `HTTP ${studioResp?.status()}`);
    await page.waitForTimeout(6000);
    const shellVisible = await page.locator(".studio-shell").isVisible().catch(() => false);
    // Plain mobile entry (chat-first ruling): chat column + composer +
    // slim top bar + Board pull-up tab, Board region hidden, and NO
    // classic litt-mobile-sheet (it only mounts when the hybrid shell
    // is inactive, which never happens in the studio destination).
    // All mount behind hydration — poll briefly rather than sampling once.
    let chatColumnVisible = false;
    let composerVisible = false;
    let topbarVisible = false;
    let boardPullupVisible = false;
    let sheetVisible = false;
    for (let i = 0; i < 20 && !(chatColumnVisible && composerVisible && topbarVisible); i++) {
      chatColumnVisible = await page.getByTestId("studio-hybrid-chat-column").isVisible().catch(() => false);
      composerVisible = await page.getByTestId("studio-command-input").isVisible().catch(() => false);
      topbarVisible = await page.getByTestId("mobile-studio-topbar").isVisible().catch(() => false);
      boardPullupVisible = await page.getByTestId("studio-hybrid-board-pullup").isVisible().catch(() => false);
      sheetVisible = await page.getByTestId("litt-mobile-sheet").isVisible().catch(() => false);
      if (!(chatColumnVisible && composerVisible && topbarVisible)) await page.waitForTimeout(2000);
    }
    step("studio_shell",
      shellVisible && chatColumnVisible && composerVisible && topbarVisible && boardPullupVisible && !sheetVisible,
      `shell=${shellVisible} chatColumn=${chatColumnVisible} composer=${composerVisible} topbar=${topbarVisible} boardPullup=${boardPullupVisible} legacySheet=${sheetVisible}`);
    await shot(page, "02-studio-mobile");

    // ── Step 3: mobile chat front, composer usable ──
    // Plain entry already lands on chat; the helper only intervenes
    // if a Board/tool surface is covering it.
    await dismissCookieConsent(page);
    const chatSurface = await ensureMobileChatVisible(page);
    const composer = page.getByTestId("studio-command-input");
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    step("mobile_sheet_open", true, `chat surface via ${chatSurface}`);
    await shot(page, "03-sheet-open");

    // ── Step 4: keyboard-open geometry (simulated shrink) ──
    await composer.focus();
    await composer.fill(PROMPT.slice(0, 40));
    await page.setViewportSize(KEYBOARD_VIEWPORT);
    await page.waitForTimeout(800);
    const kb = await page.evaluate(() => {
      const r = (el) => el ? el.getBoundingClientRect() : null;
      const sheet = document.querySelector('[data-testid="studio-hybrid-chat-column"]')
        ?? document.querySelector('[data-testid="litt-mobile-sheet"]');
      const comp = document.querySelector('[data-testid="studio-command-composer"]');
      const input = document.querySelector('[data-testid="studio-command-input"]');
      const send = document.querySelector('[data-testid="studio-send-button"]');
      return { vh: window.innerHeight, vw: window.innerWidth, sheet: r(sheet), composer: r(comp), input: r(input), send: r(send) };
    });
    const inView = (r) => r && r.y < kb.vh && r.y + r.height > 0 && r.x >= 0 && r.x + r.width <= kb.vw + 1;
    const kbOk = inView(kb.sheet) && inView(kb.composer) && inView(kb.input) && inView(kb.send);
    step("keyboard_geometry", kbOk, JSON.stringify({ vh: kb.vh, inputBottom: kb.input ? kb.input.y + kb.input.height : null, sendVisible: !!inView(kb.send) }));
    await shot(page, "04-keyboard-open");
    await page.setViewportSize(devices["Pixel 7"].viewport);
    await composer.fill("");
    await page.waitForTimeout(500);

    // ── Step 5: send the real build request ──
    await composer.fill(PROMPT);
    const sendBtn = page.getByTestId("studio-send-button");
    await sendBtn.waitFor({ state: "visible" });
    await shot(page, "05-prompt-typed");
    await sendBtn.click();
    step("message_sent", true, `prompt="${PROMPT.slice(0, 80)}"`);

    // Wait for the messages POST to appear, then for its stream to finish.
    const deadline = Date.now() + 10 * 60 * 1000; // 10 min budget for build+preview(+deploy)
    while (!messagesApiSeen && Date.now() < deadline) await page.waitForTimeout(500);
    if (!messagesApiSeen) throw new Error("canonical messages API was never called");
    step("canonical_api_called", messagesApiSeen.status === 200, `POST ${messagesApiSeen.url.replace(BASE, "")} → ${messagesApiSeen.status}`);
    verdict.projectId = projectId;
    verdict.conversationId = messagesApiSeen.url.match(/conversations\/([^/]+)/)?.[1] ?? null;

    // Poll until the SSE body is fully captured (response completes)
    // OR until the injected interceptor captures a "done" event.
    while (!messagesApiResponseBody && Date.now() < deadline) {
      await page.waitForTimeout(2000);
      // Check if the injected interceptor has captured a done event
      const sseComplete = await page.evaluate(() => window.__littSSEComplete);
      const sseEvents = await page.evaluate(() => window.__littSSEEvents || []);
      const hasDone = sseEvents.some((e) => e.type === "done" || e.type === "error");
      if (sseComplete || hasDone) {
        // Use the injected events as the response body
        if (!messagesApiResponseBody && sseEvents.length > 0) {
          messagesApiResponseBody = sseEvents.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
        }
      }
      // Surface live progress in the meantime
      const sheetText = await page.getByTestId("studio-hybrid-chat-column").innerText({ timeout: 1000 }).catch(() => "");
      if (sheetText) process.stdout.write(".");
    }
    console.log("");
    step("stream_completed", !!messagesApiResponseBody, messagesApiResponseBody ? `${messagesApiResponseBody.length} bytes SSE` : "stream never finished");

    const events = parseSSE(messagesApiResponseBody || "");
    verdict.sseEvents = events.map((e) => ({ ...e, text: e.text ? String(e.text).slice(0, 200) : e.text, summary: e.summary ? String(e.summary).slice(0, 200) : e.summary }));
    writeFileSync(path.join(ARTIFACT_DIR, "sse-events.json"), JSON.stringify(events, null, 2));

    const toolEvents = events.filter((e) => e.type === "tool_execution");
    // Count only successful real file mutations — a read-only tool (files.list,
    // files.read, project.scan) must never satisfy this step.
    const writeEvents = toolEvents.filter((e) =>
      e.success === true &&
      /^(files\.write|files\.mkdir|files\.rename|files\.delete|apply_patch)$/.test(String(e.toolId)));
    // A run paused on an approval gate has legitimately not mutated yet —
    // the mutation lands in the resumed run driven below, and the durable
    // proof stays file_content_exact. Deferral is not failure.
    const streamApprovalPause = events.some((e) => e.type === "pending_approval");
    const filesChangedCount = await page.evaluate(() => (window.__littFilesChanged || []).length);
    step("files_written", writeEvents.length > 0 || filesChangedCount > 0 || streamApprovalPause,
      streamApprovalPause && writeEvents.length === 0 && filesChangedCount === 0
        ? "no writes in initial stream — run paused on an approval gate; mutation proof deferred to file_content_exact"
        : `${writeEvents.length} write-ish tool events, ${filesChangedCount} files-changed events`);
    verdict.filesChangedEvents = await page.evaluate(() => window.__littFilesChanged || []);

    const responseShapeEvents = events.filter((e) => e.type === "model_response");
    writeFileSync(path.join(ARTIFACT_DIR, "provider-response-shapes.json"), JSON.stringify(responseShapeEvents, null, 2));
    step("provider_response_evidence", responseShapeEvents.length > 0,
      responseShapeEvents.length > 0
        ? responseShapeEvents.map((e) => `${e.provider}/${e.model} toolCalls=${e.toolCalls.length}`).join("; ")
        : "no redacted provider response-shape event was streamed");

    // The approval chain is driven below, immediately after the
    // stream settles and BEFORE preview verification — whether or
    // not the deploy leg is requested. A fresh build pauses on
    // site.compose; files/preview only exist after that approval
    // resumes. Gating the chain on DEPLOY_REQUESTED was the
    // 2026-12-31 golden 0/10 (deploy leg off on staging): the
    // vehicle never approved the build, then failed every
    // downstream check. See approval-chain.mjs.
    const approvalEvents = events.filter((e) => e.type === "pending_approval");
    const firstPause = approvalEvents[0] ?? null;
    let deployResult = events.find((e) => e.type === "deploy_result");
    const deployVerify = events.find((e) => e.type === "deploy_verify");
    let productionUrl = deployResult?.productionUrl || deployVerify?.url || null;
    const convId = (messagesApiSeen?.url ?? "").match(/conversations\/([^/]+)\/messages/)?.[1];

    const previewResult = events.find((e) => e.type === "preview_result");
    const previewStart = events.find((e) => e.type === "preview_start");
    const previewUrl = previewResult?.previewUrl || null;
    // A run that paused before the preview phase emits no preview events —
    // preview arrives later through the approval-resume boundary and is
    // proven by the iframe/status checks below, not by stream events.
    const pausedBeforePreview = !previewStart && !previewResult && !!firstPause;
    step("preview_event", !!(previewStart || previewResult) || pausedBeforePreview,
      previewResult
        ? `success=${previewResult.success}`
        : pausedBeforePreview
          ? `no stream preview event — run paused on ${firstPause?.toolId} before the preview phase; preview arrives via approval resume`
          : "no preview_result event");

    const doneEvt = events.find((e) => e.type === "done");
    const finalText = events.filter((e) => e.type === "text").map((e) => e.text).join("");
    step("assistant_completed", !!doneEvt || finalText.length > 0, finalText.slice(0, 200));

    // Raw model tool-call protocol must never reach the user-visible
    // transcript — a run that "completed" on <tool_call> markup is a
    // false success. Scan every streamed text field, not just the tail.
    const TRANSCRIPT_MARKUP = /<\/?(?:tool_call|dots_function_call|function_call|function_calls)\b|<invoke\b|<arg_(?:key|value)\b|```(?:tool_call|function_call)\b/i;
    const transcriptText = events
      .filter((e) => e.type === "text" || e.type === "done" || e.type === "error")
      .map((e) => String(e.text ?? e.summary ?? ""))
      .join("\n");
    const markupHit = transcriptText.match(TRANSCRIPT_MARKUP)?.[0] ?? null;
    step("no_tool_markup_in_transcript", markupHit === null,
      markupHit ? `leaked protocol token ${JSON.stringify(markupHit)}` : "no raw markup in streamed text");
    await shot(page, "06-after-build");

    // ── Step 5.5: drive the approval chain like the user's taps ──
    // Runs before preview verification so the resumed build has
    // landed when the iframe/file checks judge it. Deploy tools are
    // approved only when the deploy leg was requested; infra
    // self-deploy tools are refused always (approval-chain.mjs).
    let approvalChain = { pauseChain: [], hops: 0, chainError: null, deployApprovalMeta: null };
    if (firstPause?.pausedRunId && convId) {
      approvalChain = await driveApprovalChain({
        firstPause,
        deployRequested: DEPLOY_REQUESTED,
        postApproval: async (pausedRunId) => {
          const resp = await page.request.post(
            `${BASE}/api/studio/conversations/${convId}/approvals/${pausedRunId}`,
            { data: { decision: "approved" }, timeout: 30_000 },
          ).catch(() => null);
          if (!resp) return null;
          return { status: resp.status(), body: await resp.json().catch(() => null) };
        },
        getApprovalStatus: async (pausedRunId) => {
          const resp = await page.request.get(
            `${BASE}/api/studio/conversations/${convId}/approvals/${pausedRunId}`,
            { timeout: 15_000 },
          ).catch(() => null);
          if (!resp) return null;
          return { ok: resp.ok(), body: await resp.json().catch(() => null) };
        },
        // Node timer, not page.waitForTimeout: approval state is
        // server-side and polling/reporting must survive (and name)
        // a renderer death instead of dying as a wait error.
        wait: nodeWait,
        abortReason: () => crashRecorder.crashReason(),
        onNote: (message) => verdict.notes.push(message),
        onHop: ({ pause, approvalBody, runResult }) => {
          if (DEPLOY_TOOL_IDS.has(pause.toolId)) {
            writeFileSync(path.join(ARTIFACT_DIR, "deploy-approval-response.json"), JSON.stringify(approvalBody, null, 2));
          }
          const deployCall = (runResult?.toolCalls ?? []).find((c) => DEPLOY_TOOL_IDS.has(c.toolId));
          if (deployCall) {
            // summarizeToolResult JSON-encodes object results; publicUrl may be
            // truncated at 200 chars, so fall back to constructing the URL from
            // the deploymentId (both fields sit early in the serialized object).
            const summary = String(deployCall.summary ?? "");
            productionUrl = productionUrl
              ?? summary.match(/"publicUrl":"(https?:\/\/[^"]+)"/)?.[1]
              ?? (() => { const id = summary.match(/"deploymentId":"([^"]+)"/)?.[1]; return id ? `${BASE}/sites/${id}/` : null; })()
              ?? summary.match(/https?:\/\/[^\s"'\\]+\/sites\/[^\s"'\\]+/)?.[0]
              ?? null;
            deployResult = deployResult ?? {
              success: deployCall.success === true && !!productionUrl && /"status":"ready"/.test(summary),
              productionUrl,
              error: String(summary).slice(0, 200),
            };
            if (deployCall.toolId !== "project.deploy") {
              verdict.notes.push(`Deploy executed via station alias ${deployCall.toolId} — registered delegate of project.deploy (same canonical execution path).`);
            }
          }
        },
      });
    }
    step("build_approval_chain",
      !firstPause || (approvalChain.chainError === null && approvalChain.hops > 0),
      firstPause
        ? approvalChain.chainError ?? `approved chain: ${approvalChain.pauseChain.join(" → ")}`
        : "no approval pause in stream");
    // Never continue a dead customer session: a crash ends the
    // attempt here as FAIL, it is not recovered or retried.
    if (crashRecorder.crashReason()) {
      throw new Error(`page crashed during build approval: ${crashRecorder.crashReason()}`);
    }

    // ── Step 6: live preview verification ──
    // Board opens on demand on the phone: pull the Board sheet up and
    // select Preview the way a user does, then wait for the iframe.
    // (The panel polls /preview independently once mounted.)
    await dismissCookieConsent(page);
    const previewSurface = await openMobileBoardPreview(page).catch(() => "unavailable");
    verdict.notes.push(`preview surface via ${previewSurface}`);
    const iframe = page.getByTestId("preview-iframe");
    let iframeSrc = null;
    const iframeDeadline = Date.now() + 3 * 60 * 1000;
    while (Date.now() < iframeDeadline) {
      iframeSrc = await iframe.getAttribute("src").catch(() => null);
      if (iframeSrc) break;
      await page.waitForTimeout(3000);
    }
    // The panel stops polling once it lands in "offline" (first status probe
    // raced the build). A real user recovers via the Refresh/Prepare button —
    // exercise that recovery path if the iframe never appeared on its own.
    let manualRecovery = false;
    if (!iframeSrc) {
      const recoverBtn = page.getByTestId("preview-refresh").or(page.getByTestId("preview-prepare"));
      if (await recoverBtn.first().isVisible().catch(() => false)) {
        await recoverBtn.first().click().catch(() => {});
        manualRecovery = true;
        const recDeadline = Date.now() + 2 * 60 * 1000;
        while (Date.now() < recDeadline) {
          iframeSrc = await iframe.getAttribute("src").catch(() => null);
          if (iframeSrc) break;
          await page.waitForTimeout(3000);
        }
      }
    }
    step("preview_iframe_present", !!iframeSrc,
      iframeSrc ? `${iframeSrc.slice(0, 160)}${manualRecovery ? " (after manual refresh)" : ""}` : "no iframe src");

    if (iframeSrc) {
      // Wait for the frame to load
      await page.waitForTimeout(8000);
      const frameUrls = page.frames().map((f) => f.url());
      const childFrame = page.frames().find((f) => f !== page.mainFrame());
      step("preview_frame_loaded", !!childFrame && !!childFrame.url() && childFrame.url() !== "about:blank",
        `frames=${JSON.stringify(frameUrls.map((u) => u.slice(0, 100)))}`);

      // Direct fetch of the preview URL — proves content is actually served.
      // iframeSrc can be relative (/api/preview/<id>/...) — resolve against BASE
      // because page.request.get requires an absolute URL. Cold previews can
      // also refuse the first request while the dev server binds; retry
      // briefly so the check measures serving, not startup timing.
      const previewFetchUrl = new URL(iframeSrc, BASE).toString();
      let status = -1;
      let body = "";
      for (let attempt = 0; attempt < 3 && !(status === 200 && body.length > 100); attempt++) {
        if (attempt > 0) await page.waitForTimeout(4000);
        const direct = await page.request.get(previewFetchUrl, { timeout: 30_000 }).catch((e) => ({ status: () => -1, headers: async () => ({}), text: async () => String(e) }));
        status = typeof direct.status === "function" ? direct.status() : -1;
        body = typeof direct.text === "function" ? await direct.text() : "";
      }
      step("preview_serves_content", status === 200 && body.length > 100, `HTTP ${status}, ${body.length} bytes`);
      writeFileSync(path.join(ARTIFACT_DIR, "preview-body.html"), body.slice(0, 50_000));
      await shot(page, "07-preview-iframe");
    }

    // CSP/XFO violation check — the mobile-Chrome failure mode
    const frameViolations = verdict.consoleErrors.filter((e) =>
      /Refused to (display|frame)|X-Frame-Options|frame-src|framed by/i.test(e),
    );
    step("no_frame_violations", frameViolations.length === 0, frameViolations[0] ?? "clean");

    // ── Step 7: deploy — approval gate, resumed execution, live URL ──
    // project.deploy is the canonical sensitive action; deploy.preview is
    // its only registered station delegate (src/lib/station-control/stations/deploy.ts
    // setDelegateToolId). deploy.execute and deploy.production are NOT
    // delegates — deploy.ts's own comment documents deploy.execute as
    // redeploying LiTT's OWN Railway service ("the LiTT app itself, not
    // the user's project"), and deploy.production was removed from
    // customer-facing registries 2026-11-02 for exactly this confusion
    // (golden run 41505296694). This harness previously treated all four
    // as interchangeable and auto-approved whichever one paused — on
    // 2026-12-01 the model picked deploy.execute and this harness's blanket
    // approval loop approved it, redeploying real production repeatedly.
    // The chain itself was driven in step 5.5 (before preview
    // verification, deploy leg or not). This step only asserts the
    // deploy-specific outcomes when the deploy leg was requested.
    if (DEPLOY_REQUESTED) {
      const pauseChain = approvalChain.pauseChain;
      const deployApprovalMeta = approvalChain.deployApprovalMeta;
      const chainError = approvalChain.chainError;

      const deployGateSeen = pauseChain.some((t) => DEPLOY_TOOL_IDS.has(t));
      step("deploy_approval_gate", deployGateSeen, deployGateSeen
        ? `approval chain: ${pauseChain.join(" → ")}`
        : pauseChain.length > 0
          ? `paused on ${pauseChain.join(",")} — never reached a deploy hop`
          : deployResult ? "deploy executed with NO approval pause — gate bypassed" : "no pending_approval event in stream");

      if (deployApprovalMeta) {
        step("deploy_approved",
          (deployApprovalMeta.status === 202 || deployApprovalMeta.status === 200) && deployApprovalMeta.body?.resolved === true,
          `HTTP ${deployApprovalMeta.status ?? "no-request"} resolved=${deployApprovalMeta.body?.resolved} status=${deployApprovalMeta.body?.status ?? "none"}`);
      }

      if (!deployResult && chainError) {
        deployResult = { success: false, productionUrl: null, error: chainError };
      }

      if (deployResult) {
        step("deploy_result", deployResult.success === true,
          deployResult.success ? `url=${productionUrl}` : `error=${deployResult.error ?? "failed"}`);
      } else {
        verdict.notes.push("Deploy requested but produced no deploy_result event and no resumable project.deploy pause.");
        step("deploy_result", false, "no deploy evidence");
      }

      // Deployment URLs are directory URLs: relative asset refs in the
      // served HTML (assets/images/x) only resolve under the deployment
      // when the base ends in "/". A slash-less base resolves them to
      // /sites/assets/... — outside the deployment — which is what
      // produced the image-audit 503s on staging run 42693622298.
      if (productionUrl && /\/sites\/[^/?#]+$/.test(productionUrl)) productionUrl += "/";

      if (productionUrl) {
        // A fresh deployment can take a moment to propagate — retry briefly
        // so the check measures the served site, not propagation timing.
        let prodStatus = -1;
        let prodBody = "";
        for (let attempt = 0; attempt < 3 && prodStatus !== 200; attempt++) {
          if (attempt > 0) await page.waitForTimeout(5000);
          const prodResp = await page.request.get(productionUrl, { timeout: 45_000 }).catch(() => null);
          prodStatus = prodResp?.status() ?? -1;
          if (prodResp && prodStatus === 200) prodBody = await prodResp.text().catch(() => "");
        }
        writeFileSync(path.join(ARTIFACT_DIR, "deployment-body.html"), prodBody.slice(0, 50_000));
        verdict.liveDeploymentUrl = productionUrl;
        step("production_url_verified",
          prodStatus === 200 && prodBody.length > 100 && /ember roast/i.test(prodBody),
          `GET ${productionUrl} → ${prodStatus} (${prodBody.length}b, expectedContent=${/ember roast/i.test(prodBody)})${deployVerify ? `; flow verify=${deployVerify.success}` : ""}`);

        // Visual completeness: a 200 is not proof of a professional site.
        // Every image the markup references must actually load, and the
        // page needs real photography — not placeholder SVGs or hotlinks.
        if (prodStatus === 200 && prodBody) {
          const imgSrcs = [
            ...[...prodBody.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
            ...[...prodBody.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)].map((m) => m[1]),
          ].filter((s) => s && !/^(data:|blob:|javascript:|about:)/i.test(s));
          const resolveRef = (s) => (/^https?:\/\//i.test(s) ? s : new URL(s, productionUrl).href);
          const results = [];
          for (const src of [...new Set(imgSrcs)].slice(0, 20)) {
            // Freshly deployed assets blip 503 for ~1s while the file rows
            // settle — the audit runs immediately after deploy approval,
            // so it must retry transient statuses instead of recording a
            // false "broken image". Bounded: 3 attempts on 5xx/429/network
            // failures only; a definitive 4xx fails fast (real breakages
            // must not hide behind retries). Same discipline as the
            // production_url_verified fetch above.
            let resp = null;
            let status = -1;
            let bytes = 0;
            for (let attempt = 0; attempt < 3; attempt++) {
              if (attempt > 0) await page.waitForTimeout(3000);
              resp = await page.request.get(resolveRef(src), { timeout: 30_000 }).catch(() => null);
              status = resp?.status() ?? -1;
              const transient = status === -1 || status === 408 || status === 429 || status >= 500;
              if (!transient) break;
            }
            if (resp && status === 200) bytes = Number((await resp.body().catch(() => null))?.length ?? 0);
            results.push({ src, status, bytes });
          }
          const broken = results.filter((r) => r.status !== 200);
          const photos = results.filter((r) => r.status === 200 && !r.src.toLowerCase().endsWith(".svg") && r.bytes > 8000);
          writeFileSync(path.join(ARTIFACT_DIR, "image-audit.json"), JSON.stringify(results, null, 2));
          step("visual_images_verified",
            imgSrcs.length > 0 && broken.length === 0 && photos.length >= 3,
            `${imgSrcs.length} img/css ref(s), ${photos.length} real photo(s) >8KB, broken=${broken.length}${broken.length ? " " + broken.map((b) => `${b.src.split("/").pop()}:${b.status}`).join(",") : ""}`);
        }
      } else {
        step("production_url_verified", false, "no productionUrl in events or resumed run");
      }
    } else {
      verdict.notes.push("Deploy not requested (LITT_ACCEPTANCE_DEPLOY=0).");
    }

    // ── Step 7.5: exact-content + placeholder verification via file read-back ──
    // The golden prompt requests a stamped literal ("Golden build <stamp>");
    // the fresh-create path requests the Ember Roast brand. Either way the
    // file on disk must contain the exact requested text — this is the
    // [PERSON_NAME] regression check (a completion claim with the wrong
    // content is a false success).
    const EXPECTED_LITERAL = REUSE_GOLDEN_PROJECT ? GOLDEN_MARKER : "Ember Roast";
    const readWorkspaceFile = async (filePath) => {
      if (!projectId) return null;
      const resp = await page.request
        .get(`${BASE}/api/studio-projects/${projectId}/files/raw?path=${encodeURIComponent(filePath)}`, { timeout: 60_000 })
        .catch(() => null);
      if (!resp?.ok()) return null;
      // files/raw streams .html as text/html; other text files come back
      // as { content } JSON.
      const ct = resp.headers()["content-type"] ?? "";
      if (ct.includes("application/json")) {
        const body = await resp.json().catch(() => null);
        return typeof body?.content === "string" ? body.content : null;
      }
      return resp.text().catch(() => null);
    };
    let indexHtml = await readWorkspaceFile("index.html");
    verdict.expectedLiteral = EXPECTED_LITERAL;
    if (indexHtml !== null) {
      writeFileSync(path.join(ARTIFACT_DIR, "index.html"), indexHtml);
    }
    step("file_content_exact",
      indexHtml !== null && indexHtml.includes(EXPECTED_LITERAL),
      indexHtml === null
        ? "files/raw?path=index.html returned no readable content"
        : indexHtml.includes(EXPECTED_LITERAL)
          ? `index.html contains ${JSON.stringify(EXPECTED_LITERAL)}`
          : `index.html (${indexHtml.length}b) missing ${JSON.stringify(EXPECTED_LITERAL)}`);

    // Unresolved redaction/template tokens must never reach disk. Same token
    // families the mutation boundary rejects (patch-validation.ts).
    const PLACEHOLDER = /\{\{\s*[^}{]+\s*\}\}|\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\]|\[(?:EMAIL|PHONE|ADDRESS)\]/;
    const placeholderHit = indexHtml?.match(PLACEHOLDER)?.[0] ?? null;
    step("no_unresolved_placeholders", indexHtml !== null && placeholderHit === null,
      indexHtml === null ? "no file content to scan" : placeholderHit ? `found ${JSON.stringify(placeholderHit)}` : "clean");

    // ── Step 7.5b: workspace export produces a valid ZIP containing the site ──
    const exportResp = projectId
      ? await page.request.get(`${BASE}/api/studio-projects/${projectId}/export`, { timeout: 60_000 }).catch(() => null)
      : null;
    const zipBuf = exportResp?.ok() ? await exportResp.body().catch(() => null) : null;
    step("export_zip",
      !!zipBuf && zipBuf.length > 500 && zipBuf.readUInt32LE(0) === 0x04034b50 && zipBuf.includes("index.html"),
      exportResp
        ? `GET /export → ${exportResp.status()} (${zipBuf?.length ?? 0}b, pkMagic=${zipBuf ? zipBuf.readUInt32LE(0) === 0x04034b50 : false}, hasIndex=${zipBuf ? zipBuf.includes("index.html") : false})`
        : "export request failed");

    // ── Step 7.6: hard refresh preserves project/workspace/conversation/file ──
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => null);
    await page.waitForTimeout(6000);
    const refreshUrl = page.url();
    const projectStillSelected = refreshUrl.includes(`/studio`) && refreshUrl.includes(projectId ?? "\0");
    const shellAfterRefresh = await page.locator(".studio-shell").isVisible().catch(() => false);
    // File read-back after reload — proves the workspace (not just the UI)
    // still holds the mutation.
    const refreshHtml = await readWorkspaceFile("index.html");
    const filePersisted = refreshHtml !== null && refreshHtml.includes(EXPECTED_LITERAL);
    step("hard_refresh_persists",
      projectStillSelected && shellAfterRefresh && filePersisted,
      `url=${refreshUrl.replace(BASE, "")} shell=${shellAfterRefresh} filePersisted=${filePersisted}`);
    await shot(page, "07-after-refresh");

    // ── Step 7.7: browser back/forward keeps Builder on its canonical surface ──
    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(2000);
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const backUrl = page.url();
    step("back_forward_stable",
      backUrl.includes("/studio") && backUrl.includes(projectId ?? "\0"),
      `goBack → ${backUrl.replace(BASE, "")}`);

    // ── Step 7.7b: preview still serves after the refresh ──
    // API-level probe — the iframe itself may not have re-materialized yet.
    // Poll (mirroring the step-1.5 prepare poll): a single unretried probe
    // can catch a transient terminal blip — a staging redeploy or a slow
    // /ws-files/read — and fail the run on a false not_started/unreachable
    // for a preview that is actually serving. Accept as soon as the pass
    // condition holds; the failure detail below keeps the LAST probe.
    let prevProbe = null;
    let prevBody = null;
    const probePreview = async () => {
      prevProbe = projectId
        ? await page.request.get(`${BASE}/api/studio-projects/${projectId}/preview`, { timeout: 30_000 }).catch(() => null)
        : null;
      prevBody = prevProbe ? await prevProbe.json().catch(() => null) : null;
      return !!prevProbe && prevProbe.status() === 200 &&
        !!(prevBody?.previewUrl || prevBody?.runtimeStatus === "ready" || prevBody?.runtimeStatus === "running" || prevBody?.runtimeStatus === "starting");
    };
    let previewRecovered = await probePreview();
    const prevDeadline = Date.now() + 75_000;
    while (!previewRecovered && Date.now() < prevDeadline) {
      await page.waitForTimeout(5000);
      previewRecovered = await probePreview();
    }
    step("preview_recovers_after_refresh",
      previewRecovered,
      `GET /preview → ${prevProbe?.status() ?? "unreachable"} ${JSON.stringify(prevBody)?.slice(0, 160)}`);

    // ── Step 7.8: no stale approval card left after run resolution ──
    // A resolved run must not leave an actionable Approve/Deny card behind.
    const staleApprove = await page.getByTestId("approval-approve").first().isVisible().catch(() => false);
    const staleDeny = await page.getByTestId("approval-deny").first().isVisible().catch(() => false);
    step("no_stale_approval", !staleApprove && !staleDeny,
      staleApprove || staleDeny ? `actionable approval card still visible (approve=${staleApprove} deny=${staleDeny})` : "none");

    // ── Step 8: post-build mobile usability re-check ──
    // An approval resolved out-of-band (this script approves via the API, not
    // the in-page button) converges through the client's read-only approval
    // watcher, which polls the paused-run status on an interval. Assert the
    // composer becomes usable within a bounded settle window — still fails if
    // the surface never returns to Chat — rather than requiring the flip to
    // land before this script's own status poll.
    //
    // After the refresh/goBack a plain load lands back on chat (Board
    // down), and the cookie-consent dialog may have re-rendered over
    // the composer. Dismiss + ensure chat is front, then assert.
    await page.setViewportSize(KEYBOARD_VIEWPORT);
    await dismissCookieConsent(page);
    const commandInput = page.getByTestId("studio-command-input");
    let stillUsable = false;
    let chatUp = false;
    let chatReturn = null;
    const usableDeadline = Date.now() + 15_000;
    while (Date.now() < usableDeadline) {
      // Board may still be up from the preview step — return through
      // its Back to chat; plain chat needs no intervention.
      chatReturn = await ensureMobileChatVisible(page, { timeout: 5_000 }).catch(() => null);
      chatUp = chatReturn !== null;
      stillUsable = await commandInput.isVisible().catch(() => false);
      if (stillUsable && chatUp) break;
      await page.waitForTimeout(500);
    }
    if (stillUsable) {
      await commandInput.focus().catch(() => {});
    }
    step("post_build_keyboard_usable", stillUsable && chatUp, `input=${stillUsable} chat=${chatUp} via=${chatReturn}`);
    await shot(page, "08-post-build-keyboard");

    // Finish the mobile acceptance contract with an actual follow-up sent
    // through the reopened composer. The follow-up must mutate the existing
    // project, so this gate proves the complete edit path rather than only
    // proving that the messages POST returned 200.
    if (stillUsable && chatUp) {
      const followUpMarker = "Golden Acceptance follow-up verified";
      const followUp = `Update the existing Ember Roast site footer to include exactly: ${followUpMarker}. Keep the rest of the site unchanged and save the edit to index.html.`;
      await commandInput.fill(followUp);
      const followUpResponse = page.waitForResponse((response) =>
        /\/api\/studio\/conversations\/[^/]+\/messages/.test(response.url()) &&
        response.request().method() === "POST",
        { timeout: 60_000 },
      ).catch(() => null);
      await page.getByTestId("studio-send-button").click().catch(() => {});
      const followUpResult = await followUpResponse;
      step("post_build_follow_up_submitted", !!followUpResult && followUpResult.status() === 200,
        followUpResult ? `POST follow-up → ${followUpResult.status()}` : "follow-up messages POST not observed");

      if (followUpResult?.status() === 200) {
        // Preserve the second provider/model response for diagnosis. This is
        // the raw SSE response for the follow-up only; it is kept separate
        // from the initial build stream so a no-op assistant answer cannot be
        // mistaken for a successful edit.
        const followUpRaw = await followUpResult.text().catch(() => "");
        const followUpEvents = parseSSE(followUpRaw);
        writeFileSync(path.join(ARTIFACT_DIR, "follow-up-sse-events.json"), JSON.stringify(followUpEvents, null, 2));
        const followUpProviderShapes = followUpEvents.filter((event) => event.type === "model_response");
        writeFileSync(path.join(ARTIFACT_DIR, "follow-up-provider-response-shapes.json"), JSON.stringify(followUpProviderShapes, null, 2));
        step("post_build_follow_up_provider_evidence", followUpProviderShapes.length > 0,
          followUpProviderShapes.length > 0
            ? followUpProviderShapes.map((event) => `${event.provider}/${event.model} toolCalls=${event.toolCalls?.length ?? 0}`).join("; ")
            : "no model response was present in the follow-up stream");

        // If the follow-up paused on a legitimate approval gate, drive it
        // exactly like a user clicking Approve on each card — a follow-up
        // can reach any gated tool, not just deploy. AUTO-mode routine
        // writes (files.write and its station delegates like code.writeFile)
        // never pause, so a gate here means the model asked for something
        // genuinely approval-worthy. The file/preview checks below then
        // judge what actually landed — this only unblocks the execution.
        const followUpPause = followUpEvents.find((e) => e.type === "pending_approval" && e.pausedRunId) ?? null;
        if (followUpPause && convId) {
          const chainDeadline = Date.now() + 5 * 60 * 1000;
          const chain = [String(followUpPause.toolId ?? "unknown")];
          let currentPause = followUpPause;
          let hops = 0;
          let lastRunError = null;
          while (currentPause?.pausedRunId && hops < 4 && Date.now() < chainDeadline) {
            hops++;
            await page.request.post(
              `${BASE}/api/studio/conversations/${convId}/approvals/${currentPause.pausedRunId}`,
              { data: { decision: "approved" }, timeout: 30_000 },
            ).catch(() => null);
            let runResult = null;
            let runStatus = "processing";
            while (runStatus === "processing" && Date.now() < chainDeadline) {
              const crashReason = crashRecorder.crashReason();
              if (crashReason) throw new Error(`follow-up approval wait aborted: ${crashReason}`);
              await nodeWait(3000);
              const statusResp = await page.request.get(
                `${BASE}/api/studio/conversations/${convId}/approvals/${currentPause.pausedRunId}`,
                { timeout: 15_000 },
              ).catch(() => null);
              if (!statusResp?.ok()) continue;
              const statusBody = await statusResp.json().catch(() => null);
              if (!statusBody) continue;
              if (statusBody.runStatus === "completed" && statusBody.runResult) {
                runResult = statusBody.runResult;
                runStatus = "completed";
              } else if (statusBody.runStatus === "failed") {
                lastRunError = statusBody.runError ?? "resumed run failed";
                runStatus = "failed";
              }
            }
            const nested = runResult?.pendingApproval ?? null;
            if (nested?.pausedRunId) {
              currentPause = { toolId: nested.toolId, pausedRunId: nested.pausedRunId };
              chain.push(String(nested.toolId ?? "unknown"));
              continue;
            }
            break;
          }
          verdict.notes.push(`follow-up approval chain driven: ${chain.join(" → ")} (${hops} hop(s) approved${lastRunError ? `, last run error: ${lastRunError}` : ""})`);
        }

        const followUpFile = await readWorkspaceFile("index.html");
        step("post_build_follow_up_mutation",
          followUpFile !== null && followUpFile.includes(followUpMarker),
          followUpFile === null
            ? "index.html could not be read after the follow-up"
            : followUpFile.includes(followUpMarker)
              ? `index.html contains ${JSON.stringify(followUpMarker)}`
              : `index.html did not contain ${JSON.stringify(followUpMarker)} after the follow-up`);

        const followUpPreviewUrl = iframeSrc ? new URL(iframeSrc, BASE).toString() : null;
        const followUpPreview = followUpPreviewUrl
          ? await page.request.get(`${followUpPreviewUrl}${followUpPreviewUrl.includes("?") ? "&" : "?"}acceptance_follow_up=${Date.now()}`, { timeout: 45_000 }).catch(() => null)
          : null;
        const followUpPreviewBody = followUpPreview ? await followUpPreview.text().catch(() => "") : "";
        step("post_build_follow_up_preview",
          followUpPreview?.status() === 200 && followUpPreviewBody.includes(followUpMarker),
          `HTTP ${followUpPreview?.status() ?? "unreachable"}, marker=${followUpPreviewBody.includes(followUpMarker)}`);
      } else {
        step("post_build_follow_up_mutation", false, "follow-up request did not complete successfully");
        step("post_build_follow_up_preview", false, "follow-up request did not complete successfully");
      }
    } else {
      step("post_build_follow_up_submitted", false, "composer was not usable after the drawer was closed and LiTT was reopened");
      step("post_build_follow_up_mutation", false, "composer was not usable after the drawer was closed and LiTT was reopened");
      step("post_build_follow_up_preview", false, "composer was not usable after the drawer was closed and LiTT was reopened");
    }

    // Verify the generated site from a real desktop viewport as well. This
    // is deliberately a separate browser page so the mobile composer proof
    // remains independent of responsive reflow.
    // With the deploy leg off there is no live URL by design — the
    // desktop proof then judges the generated site at its preview
    // URL (same authenticated context) instead of failing on the
    // missing deployment the run never requested.
    const desktopUrl = verdict.liveDeploymentUrl ||
      (iframeSrc ? new URL(iframeSrc, BASE).toString() : null);
    if (desktopUrl) {
      const desktopPage = await context.newPage();
      await desktopPage.setViewportSize({ width: 1440, height: 900 });
      const desktopResp = await desktopPage.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => null);
      const desktopBody = await desktopPage.locator("body").innerText().catch(() => "");
      step("desktop_generated_site", desktopResp?.status() === 200 && /ember roast/i.test(desktopBody),
        `HTTP ${desktopResp?.status() ?? "unreachable"} body=${desktopBody.length}b via=${verdict.liveDeploymentUrl ? "live" : "preview"}`);
      await desktopPage.close().catch(() => {});
    } else {
      step("desktop_generated_site", false, "no live deployment or preview URL to verify");
    }

  } catch (err) {
    step("fatal", false, err instanceof Error ? err.message : String(err));
    await shot(page, "99-fatal");
  }

  // Final verdict. A recorded crash forces FAIL even if every
  // completed step passed — the customer's page died. Cleanup runs
  // before the verdict is written, bounded, and a cleanup failure
  // fails the attempt rather than being swallowed.
  await resourceSampler.stop();
  applyCrashToVerdict(verdict);
  const failedBeforeCleanup = Object.entries(verdict.steps).filter(([, v]) => !v.ok).map(([k]) => k);
  // Save the trace on failure only; discard it on PASS. When
  // browser_disconnected was already recorded (2027-01-02 attempt
  // 10), tracing.stop can only error "Browser closed" — record it
  // explicitly as skipped_browser_disconnected instead of adding
  // harness_cleanup noise on top of the page_crash FAIL.
  if (hasBrowserDisconnected(verdict)) {
    verdict.cleanup.push({
      label: "tracing_stop",
      outcome: SKIPPED_BROWSER_DISCONNECTED,
      error: "browser_disconnected already recorded; tracing stop not attempted",
    });
  } else {
    const traceStop = await withTimeout("tracing_stop", () =>
      failedBeforeCleanup.length === 0
        ? context.tracing.stop()
        : context.tracing.stop({ path: path.join(ARTIFACT_DIR, "trace.zip") }), 15_000);
    verdict.cleanup.push({ label: "tracing_stop", outcome: traceStop.outcome, error: traceStop.error ?? null });
    if (failedBeforeCleanup.length > 0 && traceStop.outcome === "ok") verdict.trace = "trace.zip";
  }
  // Normal close emits browser "disconnected" — not a crash.
  crashRecorder.beginShutdown();
  verdict.cleanup.push(await boundedClose("context_close", () => context.close()));
  // Pull recordings back before disconnect (see pageVideos above).
  // Bounded and recorded: a lost video is a cleanup failure, never
  // silently swallowed.
  verdict.videos = [];
  for (const [i, video] of pageVideos.entries()) {
    const videoPath = path.join(ARTIFACT_DIR, "video", `page-${i}.webm`);
    if (hasBrowserDisconnected(verdict)) {
      // Same disconnect consequence as tracing_stop above: explicit
      // skipped entry, never ok, never a harness_cleanup failure.
      verdict.cleanup.push({
        label: `video_save_${i}`,
        outcome: SKIPPED_BROWSER_DISCONNECTED,
        error: "browser_disconnected already recorded; video save not attempted",
      });
      continue;
    }
    const saved = await withTimeout(`video_save_${i}`, () => video.saveAs(videoPath), 15_000);
    verdict.cleanup.push({ label: `video_save_${i}`, outcome: saved.outcome, error: saved.error ?? null });
    if (saved.outcome === "ok") verdict.videos.push(videoPath);
  }
  verdict.cleanup.push(await boundedClose("browser_close", () => browser.close()));
  verdict.cleanup.push(await boundedClose("browser_server_close", () => browserServer.close()));
  // An orphan browser process tree can hold the runner's stdio
  // (the runner hung past its written verdict and needed Ctrl-C,
  // 2027-01-02 attempt 10) — including when every close() reported
  // ok after a disconnect. Kill OUR launched tree unconditionally,
  // bounded, and record the kill — never swallow it, never raise a
  // timeout to hide it. Already-gone is ok (taskkill 128 / ESRCH).
  verdict.cleanup.push(await killProcessTree(launched.pid));
  // A disconnect recorded mid-cleanup (before beginShutdown) turns
  // tracing/video "Browser closed" errors into explicit skipped
  // entries; any other cleanup failure still fails below.
  reclassifyDisconnectedCleanup(verdict.cleanup, verdict);
  // Re-apply the crash verdict AFTER cleanup: a crash recorded
  // during cleanup (after the first apply above) must still fail
  // the attempt — otherwise an all-steps-passed run could PASS
  // with a dead renderer.
  applyCrashToVerdict(verdict);
  const cleanupFailed = cleanupFailureEntries(verdict.cleanup);
  if (cleanupFailed.length > 0) {
    step("harness_cleanup", false,
      cleanupFailed.map((c) => `${c.label}:${c.outcome}`).join(", "));
  }
  const failed = Object.entries(verdict.steps).filter(([, v]) => !v.ok).map(([k]) => k);
  verdict.verdict = failed.length === 0 ? "PASS" : `FAIL: ${failed.join(", ")}`;
  verdict.finishedAt = new Date().toISOString();
  writeFileSync(path.join(ARTIFACT_DIR, "verdict.json"), JSON.stringify(verdict, null, 2));
  console.log(`\n=== VERDICT: ${verdict.verdict} ===`);
  console.log(`Artifacts: ${ARTIFACT_DIR}`);

  // Explicit exit: a stalled close() must not keep Node (and the
  // attempt) alive past its recorded verdict.
  process.exit(exitCodeForVerdict(verdict));
}

main().catch((err) => {
  console.error("RUNNER ERROR:", err);
  verdict.verdict = "RUNNER_ERROR";
  writeFileSync(path.join(ARTIFACT_DIR, "verdict.json"), JSON.stringify(verdict, null, 2));
  process.exit(1);
});
