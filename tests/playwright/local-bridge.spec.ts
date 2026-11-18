/**
 * Local PC Bridge — authenticated end-to-end acceptance.
 *
 * Runs against the isolated stack only:
 *   - local Supabase (npx supabase start, ports 5632x)
 *   - Next.js dev on http://localhost:3100
 *   - terminal-server on http://127.0.0.1:4299
 *
 * Flow under test:
 *   pair device → discover → register (My Projects) → Studio files →
 *   preview → permission gates → approved edits (fixture only) →
 *   reconnect → revocation → cross-user isolation.
 *
 * CHATTERBOX X (E:\VideoChat\videochat) is registered READ-ONLY: no
 * write/exec/AI grants, and every mutation attempt must be denied.
 * All approved edits target the disposable fixture under TEMP.
 */

import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { clerk, clerkSetup, setupClerkTestingToken } from "@clerk/testing/playwright";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3100";
const TERM = process.env.LPB_TERMINAL_URL ?? "http://127.0.0.1:4299";
const FIXTURE_APP =
  process.env.LPB_FIXTURE_APP ??
  path.join(process.env.TEMP ?? "", "litt-bridge-root", "fixture-app").replace(/\\/g, "/");
const VIDEOCHAT = "E:/VideoChat/videochat";
const USER_A_EMAIL = process.env.CLERK_TEST_USER_A_EMAIL ?? "litt-bridge-a@example.com";
const USER_B_EMAIL = process.env.CLERK_TEST_USER_B_EMAIL ?? "litt-bridge-b@example.com";
const STATE_DIR = path.join(__dirname, ".clerk");
const STATE_A = path.join(STATE_DIR, "lpb-user-a.json");
const STATE_B = path.join(STATE_DIR, "lpb-user-b.json");

interface Device {
  id: string;
  fingerprint: string;
  publicKey: string | null;
  revokedAt: string | null;
}
interface Project {
  id: string;
  name: string;
  sourceType: string;
  workspaceId: string | null;
  workspaceStatus: string;
  localWriteGranted: boolean;
  localExecGranted: boolean;
  localAiConsented: boolean;
}

let deviceA: Device;
let fixtureProject: Project;
let videochatProject: Project;
let termTokenA = "";
let termTokenV = "";
let fixtureWorkspaceId = "";
let videochatWorkspaceId = "";

async function signIn(browser: Browser, email: string, statePath: string): Promise<void> {
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  await setupClerkTestingToken({ page });
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForFunction(
    () => Boolean((window as Window & { Clerk?: { loaded?: boolean } }).Clerk?.loaded),
    undefined,
    { timeout: 30_000 },
  );
  await clerk.signIn({ page, emailAddress: email });
  await ctx.storageState({ path: statePath });
  await ctx.close();
}

async function api(
  ctx: BrowserContext,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const resp = await ctx.request.fetch(url, {
    method,
    data: body === undefined ? undefined : body,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
  });
  const json = await resp.json().catch(() => null);
  return { status: resp.status(), json };
}

async function termApi(
  token: string,
  method: string,
  urlPath: string,
  body?: unknown,
  workspaceId?: string,
): Promise<{ status: number; json: any }> {
  // Default the workspace header from the token↔project pairing used across
  // the suite; explicit overrides still win.
  const wsId =
    workspaceId ??
    (token === termTokenA && termTokenA
      ? fixtureWorkspaceId
      : token === termTokenV && termTokenV
        ? videochatWorkspaceId
        : undefined);
  const resp = await fetch(`${TERM}${urlPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(wsId ? { "X-Workspace-Id": wsId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await resp.json().catch(() => null);
  return { status: resp.status, json };
}

async function waitForWorkspace(ctx: BrowserContext, projectId: string, timeoutMs = 120_000): Promise<Project> {
  const deadline = Date.now() + timeoutMs;
  let last: Project | null = null;
  while (Date.now() < deadline) {
    const { status, json } = await api(ctx, "GET", `${BASE}/api/studio-projects`);
    expect(status).toBe(200);
    const projects = (json?.projects ?? []) as Project[];
    last = projects.find((p) => p.id === projectId) ?? null;
    if (last?.workspaceStatus === "ready" && last.workspaceId) return last;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`Workspace for ${projectId} not ready within ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  mkdirSync(STATE_DIR, { recursive: true });
  await clerkSetup();
  await signIn(browser, USER_A_EMAIL, STATE_A);
  await signIn(browser, USER_B_EMAIL, STATE_B);
});

test("pair device and discover local projects", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const pair = await api(ctx, "POST", `${BASE}/api/local-devices`, { name: "LPB Test PC" });
  expect(pair.status).toBe(201);
  deviceA = pair.json.device as Device;
  expect(deviceA.id).toBeTruthy();
  expect(deviceA.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(deviceA.publicKey).toContain("PUBLIC KEY");
  expect(deviceA.revokedAt).toBeNull();

  const discover = await api(ctx, "GET", `${BASE}/api/local-projects/discover`);
  expect(discover.status).toBe(200);
  const paths = (discover.json?.projects ?? []).map((p: { path: string }) => p.path.replace(/\\/g, "/"));
  expect(paths).toContainEqual(expect.stringContaining("fixture-app"));
  expect(paths).toContainEqual(expect.stringContaining("videochat"));
  await ctx.close();
});

test("register fixture project with grants and videochat read-only", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });

  const fix = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    name: "LPB Fixture App",
    path: FIXTURE_APP,
    deviceId: deviceA.id,
    writeAccess: true,
    execAccess: true,
    aiAccess: true,
  });
  expect(fix.status).toBe(201);
  fixtureProject = fix.json.project as Project;
  expect(fixtureProject.sourceType).toBe("local");
  expect(fixtureProject.localWriteGranted).toBe(true);
  expect(fixtureProject.localExecGranted).toBe(true);
  expect(fixtureProject.localAiConsented).toBe(true);

  const vid = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    name: "CHATTERBOX X (read-only)",
    path: VIDEOCHAT,
    deviceId: deviceA.id,
  });
  expect(vid.status).toBe(201);
  videochatProject = vid.json.project as Project;
  expect(videochatProject.localWriteGranted).toBe(false);
  expect(videochatProject.localExecGranted).toBe(false);
  expect(videochatProject.localAiConsented).toBe(false);

  fixtureProject = await waitForWorkspace(ctx, fixtureProject.id);
  videochatProject = await waitForWorkspace(ctx, videochatProject.id);
  fixtureWorkspaceId = fixtureProject.workspaceId!;
  videochatWorkspaceId = videochatProject.workspaceId!;
  expect(fixtureWorkspaceId).toContain("local-");
  expect(videochatWorkspaceId).toContain("local-");
  await ctx.close();
});

test("project appears in My Projects", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const { status, json } = await api(ctx, "GET", `${BASE}/api/studio-projects`);
  expect(status).toBe(200);
  const names = (json?.projects ?? []).map((p: Project) => p.name);
  expect(names).toContain("LPB Fixture App");
  expect(names).toContain("CHATTERBOX X (read-only)");

  const page = await ctx.newPage();
  await page.goto("/projects", { waitUntil: "domcontentloaded", timeout: 60_000 });
  await expect(page.getByText("LPB Fixture App").first()).toBeVisible({ timeout: 30_000 });
  await ctx.close();
});

test("browse files, approved write with CAS on fixture", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const tok = await api(ctx, "GET", `${BASE}/api/terminal/token?projectId=${fixtureProject.id}`);
  expect(tok.status).toBe(200);
  termTokenA = tok.json.token;
  expect(termTokenA).toBeTruthy();

  const list = await termApi(termTokenA, "GET", `/ws-files?path=.`);
  expect(list.status).toBe(200);
  const names = (list.json.entries ?? []).map((e: { name: string }) => e.name);
  expect(names).toContain("index.html");
  expect(names).toContain("notes.txt");

  const read = await termApi(termTokenA, "POST", "/ws-files/read", { path: "notes.txt" });
  expect(read.status).toBe(200);
  expect(read.json.content).toContain("fixture note");

  // Path traversal must be rejected.
  const trav = await termApi(termTokenA, "POST", "/ws-files/read", { path: "../fixture-app/index.html" });
  expect([400, 403]).toContain(trav.status);

  // CAS: a wrong expectedSha256 conflicts and reports the real revision.
  const badCas = await termApi(termTokenA, "POST", "/ws-files/write", {
    path: "notes.txt",
    content: "should not land",
    expectedSha256: "0".repeat(64),
  });
  expect(badCas.status).toBe(409);
  expect(badCas.json.code).toBe("REVISION_CONFLICT");
  const realSha = badCas.json.currentSha256 as string;
  expect(realSha).toMatch(/^[0-9a-f]{64}$/);

  // Approved edit lands atomically with the correct revision.
  const good = await termApi(termTokenA, "POST", "/ws-files/write", {
    path: "notes.txt",
    content: "fixture note line 1\nfixture note line 2 — edited by bridge acceptance",
    expectedSha256: realSha,
  });
  expect(good.status).toBe(200);
  expect(good.json.saved).toBe(true);

  // Verify on real disk — the fixture, not a copy.
  const onDisk = readFileSync(path.join(FIXTURE_APP, "notes.txt"), "utf-8");
  expect(onDisk).toContain("edited by bridge acceptance");
  await ctx.close();
});

test("preview starts on fixture via exec grant and stops cleanly", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const start = await api(ctx, "POST", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`, {});
  expect(start.status).toBeLessThan(300);

  // Poll the app-level preview status until the runtime reports ready.
  const deadline = Date.now() + 150_000;
  let statusJson: any = null;
  while (Date.now() < deadline) {
    const st = await api(ctx, "GET", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`);
    statusJson = st.json;
    const runtime = statusJson?.runtimeStatus ?? statusJson?.status;
    if (runtime === "ready") break;
    if (runtime === "failed") throw new Error(`Preview failed: ${JSON.stringify(statusJson)}`);
    await new Promise((r) => setTimeout(r, 4_000));
  }
  expect(statusJson?.runtimeStatus ?? statusJson?.status).toBe("ready");

  const stop = await api(ctx, "DELETE", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`);
  expect(stop.status).toBeLessThan(300);
  await ctx.close();
});

test("read-only videochat denies write, exec, and traversal", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const tok = await api(ctx, "GET", `${BASE}/api/terminal/token?projectId=${videochatProject.id}`);
  expect(tok.status).toBe(200);
  termTokenV = tok.json.token;

  // Reads are allowed without grants.
  const list = await termApi(termTokenV, "GET", `/ws-files?path=.`);
  expect(list.status).toBe(200);
  const pkg = await termApi(termTokenV, "POST", "/ws-files/read", { path: "package.json" });
  expect(pkg.status).toBe(200);
  expect(pkg.json.content).toContain("name");

  // Writes are denied.
  const wr = await termApi(termTokenV, "POST", "/ws-files/write", {
    path: "lpb-should-not-exist.txt",
    content: "nope",
  });
  expect(wr.status).toBe(403);
  expect(wr.json.code).toBe("LOCAL_WRITE_NOT_GRANTED");

  // Preview/exec is denied — the route surfaces the terminal's refusal.
  const prev = await api(ctx, "POST", `${BASE}/api/studio-projects/${videochatProject.id}/preview`, {});
  expect(prev.status).toBeGreaterThanOrEqual(400);
  const blob = JSON.stringify(prev.json);
  expect(blob).toMatch(/LOCAL_EXEC_NOT_GRANTED|not been granted/i);
  await ctx.close();
});

test("AI consent toggle is explicit and reversible", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const on = await api(ctx, "PATCH", `${BASE}/api/studio-projects/${videochatProject.id}`, {
    localAiConsented: true,
  });
  expect(on.status).toBe(200);
  expect(on.json.project.localAiConsented).toBe(true);

  const off = await api(ctx, "PATCH", `${BASE}/api/studio-projects/${videochatProject.id}`, {
    localAiConsented: false,
  });
  expect(off.status).toBe(200);
  expect(off.json.project.localAiConsented).toBe(false);
  await ctx.close();
});

test("reconnect returns the same workspace binding", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });
  const { status, json } = await api(ctx, "GET", `${BASE}/api/studio-projects/${fixtureProject.id}`);
  expect(status).toBe(200);
  const project = json.project as Project;
  expect(project.workspaceId).toBe(fixtureWorkspaceId);
  expect(project.sourceType).toBe("local");

  // The workspace still serves files — binding survived the round trip.
  const list = await termApi(termTokenA, "GET", `/ws-files?path=.`);
  expect(list.status).toBe(200);
  await ctx.close();
});

test("cross-user isolation: user B cannot see or use user A's device", async ({ browser }) => {
  const ctxB = await browser.newContext({ baseURL: BASE, storageState: STATE_B });

  const devices = await api(ctxB, "GET", `${BASE}/api/local-devices`);
  expect(devices.status).toBe(200);
  const ids = (devices.json?.devices ?? []).map((d: Device) => d.id);
  expect(ids).not.toContain(deviceA.id);

  const projects = await api(ctxB, "GET", `${BASE}/api/studio-projects`);
  const names = (projects.json?.projects ?? []).map((p: Project) => p.name);
  expect(names).not.toContain("LPB Fixture App");

  // Registering against A's deviceId must fail ownership verification.
  const steal = await api(ctxB, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    name: "Stolen",
    path: FIXTURE_APP,
    deviceId: deviceA.id,
  });
  expect(steal.status).toBe(403);
  await ctxB.close();
});

test("device revocation denies access immediately; re-pair restores", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });

  const del = await api(ctx, "DELETE", `${BASE}/api/local-devices/${deviceA.id}`);
  expect(del.status).toBeLessThan(300);

  // The revocation push must have flagged the bound workspace: even a
  // previously minted token now fails closed on every operation.
  const after = await termApi(termTokenA, "GET", `/ws-files?path=.`);
  expect(after.status).toBe(403);
  expect(after.json.code).toBe("DEVICE_REVOKED");

  // App-level registration check also fails.
  const reg = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    name: "Post-revoke",
    path: FIXTURE_APP,
    deviceId: deviceA.id,
  });
  expect(reg.status).toBe(403);

  // Re-pairing the same device restores access (same row, unrevoked).
  const rePair = await api(ctx, "POST", `${BASE}/api/local-devices`, { name: "LPB Test PC" });
  expect(rePair.status).toBe(201);
  expect(rePair.json.device.id).toBe(deviceA.id);
  expect(rePair.json.device.revokedAt).toBeNull();

  const restored = await termApi(termTokenA, "GET", `/ws-files?path=.`);
  expect(restored.status).toBe(200);
  await ctx.close();
});

test("first-time onboarding: zero-project user connects a local folder via My Projects", async ({ browser }) => {
  // A brand-new Clerk user has no projects — the /projects page must offer
  // the local-folder entry point so the FIRST project can be device-bound.
  const email = "litt-bridge-c@example.com";
  const secret = process.env.CLERK_SECRET_KEY;
  test.skip(!secret, "CLERK_SECRET_KEY not loaded — cannot provision onboarding user");

  // Provision the user if this is the first run (idempotent-ish: a 422/409
  // means the user already exists and sign-in will still work).
  await fetch("https://api.clerk.com/v1/users", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      email_address: [email],
      first_name: "Bridge",
      last_name: "Onboard",
      password: "Lpb!Onboard2026",
    }),
  }).catch(() => null);

  const stateC = path.join(STATE_DIR, "lpb-user-c.json");
  await signIn(browser, email, stateC);

  const ctx = await browser.newContext({ baseURL: BASE, storageState: stateC });

  // The onboarding user persists across runs — clear prior projects so
  // the empty state (and therefore this test's precondition) holds.
  const existing = await api(ctx, "GET", `${BASE}/api/studio-projects`);
  for (const p of (existing.json?.projects ?? []) as Project[]) {
    await api(ctx, "DELETE", `${BASE}/api/studio-projects/${p.id}`);
  }

  const page = await ctx.newPage();
  await page.goto("/projects", { waitUntil: "domcontentloaded", timeout: 60_000 });

  // Zero projects → the empty state offers "Connect local folder".
  const connectBtn = page.getByTestId("connect-local-folder-empty");
  await expect(connectBtn).toBeVisible({ timeout: 30_000 });
  await connectBtn.click();

  const modal = page.getByTestId("local-project-connect");
  await expect(modal).toBeVisible({ timeout: 15_000 });
  // Device pairing is automatic — wait for a real device name.
  await expect(modal.locator("text=Pairing…")).toHaveCount(0, { timeout: 30_000 });

  await page.getByLabel("Project folder path").fill(FIXTURE_APP);
  await page.getByLabel("Project name").fill("LPB Onboarding Fixture");
  await modal
    .locator("label", { hasText: "Allow file edits" })
    .locator("input[type=checkbox]")
    .check();

  const [createRes] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes("/api/studio-projects") && r.request().method() === "POST",
      { timeout: 30_000 },
    ),
    page.getByTestId("local-project-connect-submit").click(),
  ]);
  expect(createRes.status()).toBe(201);
  const created = await createRes.json();
  expect(created?.project?.sourceType).toBe("local");

  // onCreated routes into Studio with the new project selected.
  await page.waitForURL(/\/studio\?project=/, { timeout: 30_000 });

  // And it is listed for the new user afterwards.
  const list = await api(ctx, "GET", `${BASE}/api/studio-projects`);
  expect(list.status).toBe(200);
  const names = (list.json?.projects ?? []).map((p: Project) => p.name);
  expect(names).toContain("LPB Onboarding Fixture");
  await ctx.close();
});
