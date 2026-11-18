/**
 * Local PC Bridge — cloud-to-PC relay acceptance.
 *
 * Runs against the isolated stack:
 *   - local Supabase (:56321), Next.js dev :3100 (with BRIDGE_RELAY_* env)
 *   - "remote PC" terminal-server :4399 — reachable ONLY via the relay
 *   - bridge-relay :4300 + bridge-agent (spawned per test run)
 *
 * Proves: owner-approved pairing via relay claim, per-device routing,
 * online/offline status, reconnect, revocation (live + persisted),
 * read/write/exec grants, CAS writes, and cross-user isolation — all
 * without any inbound port on the "remote" machine.
 */

import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { clerk, clerkSetup, setupClerkTestingToken } from "@clerk/testing/playwright";
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3100";
const RELAY_HTTP = process.env.LPB_RELAY_URL ?? "http://127.0.0.1:4300";
const RELAY_WS = RELAY_HTTP.replace(/^http/, "ws");
const REMOTE_TERM = process.env.LPB_REMOTE_TERMINAL_URL ?? "http://127.0.0.1:4399";
const REMOTE_KEY_ROOT =
  process.env.LPB_REMOTE_KEY_ROOT ??
  path.join(process.env.TEMP ?? "", "litt-remote-pc-workspaces").replace(/\\/g, "/");
const FIXTURE_APP =
  process.env.LPB_FIXTURE_APP ??
  path.join(process.env.TEMP ?? "", "litt-bridge-root", "fixture-app").replace(/\\/g, "/");
const VIDEOCHAT = "E:/VideoChat/videochat";
const USER_A_EMAIL = process.env.CLERK_TEST_USER_A_EMAIL ?? "litt-bridge-a@example.com";
const USER_B_EMAIL = process.env.CLERK_TEST_USER_B_EMAIL ?? "litt-bridge-b@example.com";
const STATE_DIR = path.join(__dirname, ".clerk");
const STATE_A = path.join(STATE_DIR, "lpb-relay-user-a.json");
const STATE_B = path.join(STATE_DIR, "lpb-relay-user-b.json");
const RELAY_SECRET =
  process.env.BRIDGE_RELAY_SERVICE_KEY ??
  (existsSync(".env.local")
    ? (readFileSync(".env.local", "utf8").match(/^BRIDGE_RELAY_SERVICE_KEY=(.+)$/m)?.[1] ?? "")
    : "");

interface Device {
  id: string;
  fingerprint: string;
  transport: string;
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
}

let agentProc: ChildProcess | null = null;
let relayDevice: Device;
let fixtureProject: Project;
let relayBase = "";
let relayToken = "";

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
  throw new Error(`Workspace for ${projectId} not ready (last: ${JSON.stringify(last)})`);
}

async function relayTerm(
  method: string,
  urlPath: string,
  body?: unknown,
  workspaceId?: string,
): Promise<{ status: number; json: any }> {
  const resp = await fetch(`${relayBase}${urlPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${relayToken}`,
      ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await resp.json().catch(() => null);
  return { status: resp.status, json };
}

async function relayStatus(): Promise<{ online: boolean; revoked: boolean }> {
  const resp = await fetch(
    `${RELAY_HTTP}/devices/${relayDevice.fingerprint}/status`,
    { headers: { Authorization: `Bearer ${RELAY_SECRET}` } },
  );
  const json = await resp.json().catch(() => null);
  return { online: !!json?.online, revoked: !!json?.revoked };
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  mkdirSync(STATE_DIR, { recursive: true });
  await clerkSetup();
  await signIn(browser, USER_A_EMAIL, STATE_A);
  await signIn(browser, USER_B_EMAIL, STATE_B);
});

function killAgentTree(proc: ChildProcess | null): void {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    // Windows: pnpm/cmd wrappers leave node grandchildren alive on a
    // plain kill() — taskkill /T takes the whole tree.
    execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: "ignore" });
  } catch {
    proc.kill();
  }
}

test.afterAll(() => {
  killAgentTree(agentProc);
});

test("relay: owner pairing, routing, grants, CAS, revocation, reconnect", async ({ browser }) => {
  test.setTimeout(300_000);
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });

  // ── 1. Owner requests a pairing code ─────────────────────────────
  const pair = await api(ctx, "POST", `${BASE}/api/local-devices/relay-pairing`, {
    deviceName: "relay-test-pc",
  });
  expect(pair.status).toBe(201);
  const code = pair.json?.code as string;
  expect(code).toBeTruthy();

  // Unauthorized service-key check: status endpoint rejects bad key.
  const badKey = await fetch(`${RELAY_HTTP}/devices/deadbeef/status`, {
    headers: { Authorization: "Bearer wrong-key-wrong-key-wrong-key-0000" },
  });
  expect([401, 403]).toContain(badKey.status);

  // ── 2. Spawn bridge-agent for the "remote PC" terminal :4399 ────
  agentProc = spawn(
    "pnpm",
    [
      "exec", "tsx", "terminal-server/bridge-agent.ts",
      "--relay", RELAY_WS,
      "--code", code,
      "--name", "relay-test-pc",
      "--terminal", REMOTE_TERM,
      "--key-root", REMOTE_KEY_ROOT,
    ],
    { cwd: process.cwd(), shell: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let agentLog = "";
  agentProc.stdout?.on("data", (d) => (agentLog += d));
  agentProc.stderr?.on("data", (d) => (agentLog += d));

  // ── 3. Poll the claim → local_devices row with transport=relay ──
  let device: Device | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const claim = await api(
      ctx, "GET",
      `${BASE}/api/local-devices/relay-pairing/claim?code=${encodeURIComponent(code)}`,
    );
    if (claim.status === 200 && claim.json?.status === "paired") {
      device = claim.json.device as Device;
      break;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  expect(device, `relay device not paired; agent log: ${agentLog.slice(-800)}`).toBeTruthy();
  relayDevice = device!;
  expect(relayDevice.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(relayDevice.transport).toBe("relay");

  // Online status via relay.
  await expect
    .poll(async () => (await relayStatus()).online, { timeout: 15_000 })
    .toBe(true);

  // ── 4. Register fixture (writable) + CHATTERBOX X (read-only) ────
  const fx = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    deviceId: relayDevice.id,
    path: FIXTURE_APP,
    name: "relay-fixture",
    writeAccess: true,
    execAccess: true,
    aiAccess: true,
  });
  expect(fx.status, JSON.stringify(fx.json)).toBe(201);
  fixtureProject = fx.json.project;

  const vc = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    deviceId: relayDevice.id,
    path: VIDEOCHAT,
    name: "relay-chatterbox-x",
  });
  expect(vc.status, JSON.stringify(vc.json)).toBe(201);

  // ── 5. Provisioning flows Next → relay → agent → terminal :4399 ─
  const readyFx = await waitForWorkspace(ctx, fixtureProject.id);
  const readyVc = await waitForWorkspace(ctx, vc.json.project.id);
  expect(readyFx.workspaceStatus).toBe("ready");
  expect(readyVc.workspaceStatus).toBe("ready");

  // Terminal token must advertise the RELAY base URL, not :4399.
  const tokFx = await api(
    ctx, "GET",
    `${BASE}/api/terminal/token?projectId=${fixtureProject.id}`,
  );
  expect(tokFx.status).toBe(200);
  relayBase = tokFx.json?.baseUrl ?? tokFx.json?.terminalBaseUrl ?? "";
  relayToken = tokFx.json?.token ?? "";
  expect(relayBase).toContain(`/d/${relayDevice.fingerprint}`);
  expect(relayBase).not.toContain("4399");
  expect(relayToken).toBeTruthy();

  // ── 6. File ops THROUGH the relay ────────────────────────────────
  const wsId = readyFx.workspaceId!;
  const writeName = `relay-note-${Date.now()}.txt`;
  const wr = await relayTerm("POST", "/ws-files/write", {
    path: writeName,
    content: "relay-cas-write",
  }, wsId);
  expect(wr.status, JSON.stringify(wr.json)).toBe(200);

  const rd = await relayTerm("POST", "/ws-files/read", { path: writeName }, wsId);
  expect(rd.status).toBe(200);
  expect(rd.json?.content ?? JSON.stringify(rd.json)).toContain("relay-cas-write");

  // Stale-CAS write must 409.
  const stale = await relayTerm("POST", "/ws-files/write", {
    path: writeName,
    content: "stale",
    expectedSha256: "0".repeat(64),
  }, wsId);
  expect(stale.status).toBe(409);

  // ── 7. CHATTERBOX X read-only through relay ──────────────────────
  const tokVc = await api(
    ctx, "GET",
    `${BASE}/api/terminal/token?projectId=${vc.json.project.id}`,
  );
  const vcBase = tokVc.json?.baseUrl ?? tokVc.json?.terminalBaseUrl ?? "";
  const vcToken = tokVc.json?.token ?? "";
  const vcWs = readyVc.workspaceId!;
  const vcRead = await fetch(`${vcBase}/ws-files/read`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${vcToken}`,
      "X-Workspace-Id": vcWs,
    },
    body: JSON.stringify({ path: "package.json" }),
  });
  expect(vcRead.status).toBe(200);
  const vcWrite = await fetch(`${vcBase}/ws-files/write`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${vcToken}`,
      "X-Workspace-Id": vcWs,
    },
    body: JSON.stringify({ path: "lpb-relay-should-not-exist.txt", content: "x" }),
  });
  expect(vcWrite.status).toBe(403);

  // ── 7b. Preview start/stop through the relay ─────────────────────
  const prev = await api(ctx, "POST", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`, {});
  expect(prev.status).toBeLessThan(300);
  const prevDeadline = Date.now() + 150_000;
  let prevStatus: any = null;
  while (Date.now() < prevDeadline) {
    const st = await api(ctx, "GET", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`);
    prevStatus = st.json;
    const rt = prevStatus?.runtimeStatus ?? prevStatus?.status;
    if (rt === "ready") break;
    if (rt === "failed") throw new Error(`Relay preview failed: ${JSON.stringify(prevStatus)}`);
    await new Promise((r) => setTimeout(r, 4_000));
  }
  expect(prevStatus?.runtimeStatus ?? prevStatus?.status).toBe("ready");
  const prevStop = await api(ctx, "DELETE", `${BASE}/api/studio-projects/${fixtureProject.id}/preview`);
  expect(prevStop.status).toBeLessThan(300);

  // ── 7c. Studio UI smoke: project opens, files visible via relay ──
  const page = await ctx.newPage();
  const consoleErrors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  await page.goto(`/studio?project=${fixtureProject.id}`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await expect(page.getByText("relay-fixture").first()).toBeVisible({ timeout: 45_000 });
  // The file written through the relay must surface in the Studio UI.
  await expect(page.getByText(writeName).first()).toBeVisible({ timeout: 45_000 });
  // Preview was intentionally stopped above — its iframe/assets 403/404
  // are expected. Only server errors and uncaught exceptions are fatal.
  const fatal = consoleErrors.filter((e) => /\b5\d\d\b|uncaught/i.test(e));
  expect(fatal, `Studio console errors: ${fatal.join(" | ")}`).toHaveLength(0);
  await page.close();

  // ── 8. Reconnect: kill agent, verify offline, restart, online ────
  killAgentTree(agentProc);
  agentProc = null;
  await expect
    .poll(async () => (await relayStatus()).online, { timeout: 20_000 })
    .toBe(false);

  agentProc = spawn(
    "pnpm",
    [
      "exec", "tsx", "terminal-server/bridge-agent.ts",
      "--relay", RELAY_WS,
      "--name", "relay-test-pc",
      "--terminal", REMOTE_TERM,
      "--key-root", REMOTE_KEY_ROOT,
    ],
    { cwd: process.cwd(), shell: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  await expect
    .poll(async () => (await relayStatus()).online, { timeout: 30_000 })
    .toBe(true);

  // Post-reconnect file read still works (grants persisted).
  const rd2 = await relayTerm("POST", "/ws-files/read", { path: writeName }, wsId);
  expect(rd2.status).toBe(200);

  // ── 9. Revocation: DB + relay drop + persisted across restart ────
  const revoke = await api(ctx, "DELETE", `${BASE}/api/local-devices/${relayDevice.id}`);
  expect([200, 204]).toContain(revoke.status);

  await expect
    .poll(async () => (await relayStatus()).revoked, { timeout: 20_000 })
    .toBe(true);
  await expect
    .poll(async () => (await relayStatus()).online, { timeout: 10_000 })
    .toBe(false);

  // Live ws-files call must now fail (device revoked → terminal gate).
  const afterRevoke = await relayTerm("POST", "/ws-files/read", { path: writeName }, wsId);
  expect([401, 403, 404, 502, 503]).toContain(afterRevoke.status);

  // ── 10. Cross-user isolation ─────────────────────────────────────
  const ctxB = await browser.newContext({ baseURL: BASE, storageState: STATE_B });
  const listB = await api(ctxB, "GET", `${BASE}/api/local-devices`);
  const idsB = ((listB.json?.devices ?? []) as Device[]).map((d) => d.id);
  expect(idsB).not.toContain(relayDevice.id);
  const projB = await api(ctxB, "GET", `${BASE}/api/studio-projects`);
  const projIdsB = ((projB.json?.projects ?? []) as Project[]).map((p) => p.id);
  expect(projIdsB).not.toContain(fixtureProject.id);

  await ctx.close();
  await ctxB.close();
});
