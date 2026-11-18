/**
 * Local PC Bridge — cloud relay RELEASE GATES.
 *
 * Supplements local-bridge-relay.spec.ts with the remaining release
 * blockers on the same isolated stack (Supabase :56321, Next :3100,
 * relay :4300):
 *
 *   - authenticated terminal EXECUTION through the relay
 *   - exec-grant denial and mid-session revocation
 *   - two devices connected simultaneously with routing isolation
 *   - heartbeat-driven offline/online transitions + reconnect
 *
 * "Remote PCs" are separate terminal-server processes (:4399, :4398)
 * with distinct device key roots, reachable ONLY via the relay.
 */

import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { clerk, clerkSetup, setupClerkTestingToken } from "@clerk/testing/playwright";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3100";
const RELAY_HTTP = process.env.LPB_RELAY_URL ?? "http://127.0.0.1:4300";
const RELAY_WS = RELAY_HTTP.replace(/^http/, "ws");
const TERM_1 = process.env.LPB_REMOTE_TERMINAL_URL ?? "http://127.0.0.1:4399";
const TERM_2 = "http://127.0.0.1:4398";
const KEY_ROOT_1 =
  process.env.LPB_GATE_KEY_ROOT_1 ??
  path.join(process.env.TEMP ?? "", "litt-gate-pc1").replace(/\\/g, "/");
const KEY_ROOT_2 =
  process.env.LPB_GATE_KEY_ROOT_2 ??
  path.join(process.env.TEMP ?? "", "litt-gate-pc2").replace(/\\/g, "/");
const WS_ROOT_2 =
  process.env.LPB_GATE_WS_ROOT_2 ??
  path.join(process.env.TEMP ?? "", "litt-gate-pc2-workspaces").replace(/\\/g, "/");
const FIXTURE_APP =
  process.env.LPB_FIXTURE_APP ??
  path.join(process.env.TEMP ?? "", "litt-bridge-root", "fixture-app").replace(/\\/g, "/");
const LOCAL_ROOTS =
  process.env.LITT_LOCAL_PROJECT_ROOTS ??
  "E:\\VideoChat;C:\\Users\\litbi\\AppData\\Local\\Temp\\litt-bridge-root";
const USER_A_EMAIL = process.env.CLERK_TEST_USER_A_EMAIL ?? "litt-bridge-a@example.com";
const STATE_DIR = path.join(__dirname, ".clerk");
const STATE_A = path.join(STATE_DIR, "lpb-gate-user-a.json");

function envValue(name: string): string {
  if (process.env[name]) return process.env[name]!;
  const env = existsSync(".env.local") ? readFileSync(".env.local", "utf8") : "";
  return env.match(new RegExp(`^${name}=(.+)$`, "m"))?.[1] ?? "";
}
const INTERNAL_KEY = envValue("TERMINAL_INTERNAL_SERVICE_KEY");
const AUTH_SECRET = envValue("TERMINAL_AUTH_SECRET");

interface Device {
  id: string;
  fingerprint: string;
  transport: string;
}
interface Project {
  id: string;
  workspaceId: string | null;
  workspaceStatus: string;
}

const children: ChildProcess[] = [];
/** Kill the whole process tree — pnpm/cmd wrappers orphan the real
 *  node worker on Windows if only the wrapper PID is signaled. */
function killTree(p: ChildProcess | null | undefined): void {
  if (!p?.pid) return;
  try {
    spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    try { p.kill(); } catch { /* noop */ }
  }
}
function spawnTracked(cmd: string, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  const p = spawn(cmd, args, {
    cwd: process.cwd(),
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: env ? { ...process.env, ...env } : process.env,
  });
  children.push(p);
  return p;
}
function killAll(): void {
  for (const p of children.splice(0)) killTree(p);
}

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

async function relayStatus(fp: string): Promise<{ online: boolean; revoked: boolean }> {
  const resp = await fetch(`${RELAY_HTTP}/devices/${fp}/status`, {
    headers: { Authorization: `Bearer ${envValue("BRIDGE_RELAY_SERVICE_KEY")}` },
  });
  const json = await resp.json().catch(() => null);
  return { online: !!json?.online, revoked: !!json?.revoked };
}

async function pairDevice(
  ctx: BrowserContext,
  name: string,
  terminalUrl: string,
  keyRoot: string,
): Promise<{ device: Device; agent: ChildProcess }> {
  const pair = await api(ctx, "POST", `${BASE}/api/local-devices/relay-pairing`, { deviceName: name });
  expect(pair.status, JSON.stringify(pair.json)).toBe(201);
  const code = pair.json?.code as string;
  expect(code).toBeTruthy();

  const agent = spawnTracked(
    "pnpm",
    [
      "exec", "tsx", "terminal-server/bridge-agent.ts",
      "--relay", RELAY_WS,
      "--code", code,
      "--name", name,
      "--terminal", terminalUrl,
      "--key-root", keyRoot,
    ],
  );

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
  expect(device, `device ${name} not paired`).toBeTruthy();
  await expect
    .poll(async () => (await relayStatus(device!.fingerprint)).online, { timeout: 20_000 })
    .toBe(true);
  return { device: device!, agent };
}

async function registerProject(
  ctx: BrowserContext,
  deviceId: string,
  name: string,
  grants: { write?: boolean; exec?: boolean; ai?: boolean },
): Promise<Project> {
  const resp = await api(ctx, "POST", `${BASE}/api/studio-projects`, {
    sourceType: "local",
    deviceId,
    path: FIXTURE_APP,
    name,
    writeAccess: grants.write ?? false,
    execAccess: grants.exec ?? false,
    aiAccess: grants.ai ?? false,
  });
  expect(resp.status, JSON.stringify(resp.json)).toBe(201);
  const project = resp.json.project as Project;
  return waitForWorkspace(ctx, project.id);
}

async function terminalToken(
  ctx: BrowserContext,
  projectId: string,
  deviceId: string,
): Promise<{ base: string; token: string; userId: string }> {
  const resp = await api(ctx, "GET", `${BASE}/api/terminal/token?projectId=${projectId}`);
  expect(resp.status, JSON.stringify(resp.json)).toBe(200);
  const token = resp.json?.token ?? "";
  // Terminal tokens are opaque — take userId from the paired device row.
  const devices = await api(ctx, "GET", `${BASE}/api/local-devices`);
  const device = ((devices.json?.devices ?? []) as Array<{ id: string; userId?: string }>).find(
    (d) => d.id === deviceId,
  );
  return {
    base: resp.json?.baseUrl ?? resp.json?.terminalBaseUrl ?? "",
    token,
    userId: device?.userId ?? "",
  };
}

async function relayExec(
  base: string,
  token: string,
  internalKey: string,
  userId: string,
  workspaceId: string,
  command: string,
): Promise<{ status: number; json: any }> {
  const resp = await fetch(`${base}/internal/workspace/${encodeURIComponent(workspaceId)}/exec`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Internal-Service-Key": internalKey,
    },
    body: JSON.stringify({ userId, command }),
  });
  const json = await resp.json().catch(() => null);
  return { status: resp.status, json };
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  mkdirSync(STATE_DIR, { recursive: true });
  mkdirSync(WS_ROOT_2, { recursive: true });
  await clerkSetup();
  await signIn(browser, USER_A_EMAIL, STATE_A);
});

test.afterAll(() => {
  killAll();
});

test("release gates: exec through relay, denial, revocation, two-device isolation", async ({ browser }) => {
  test.setTimeout(600_000);
  const ctx = await browser.newContext({ baseURL: BASE, storageState: STATE_A });

  // ── Spawn second "remote PC" terminal on :4398 ──────────────────
  const term2 = spawnTracked(
    "pnpm",
    ["exec", "tsx", "terminal-server/server.ts"],
    {
      PORT: "4398",
      TERMINAL_SERVER_PORT: "4398",
      TERMINAL_WORKSPACE_ROOT: WS_ROOT_2,
      LITT_LOCAL_WORKSPACE_ROOTS: LOCAL_ROOTS,
      NODE_ENV: "development",
      LITT_LOCAL_EXECUTION_OPT_IN: "true",
      LITT_ISOLATION_VERIFIED: "true",
      TERMINAL_INTERNAL_SERVICE_KEY: INTERNAL_KEY,
      TERMINAL_AUTH_SECRET: AUTH_SECRET,
    },
  );
  await expect
    .poll(async () => {
      try {
        const r = await fetch(`${TERM_2}/health/live`);
        return r.ok;
      } catch { return false; }
    }, { timeout: 60_000 })
    .toBe(true);

  // ── Pair device 1 (exec-capable fixture) ─────────────────────────
  const d1 = await pairDevice(ctx, "gate-pc-1", TERM_1, KEY_ROOT_1);

  const fx1 = await registerProject(ctx, d1.device.id, "gate-fixture-1", {
    write: true, exec: true, ai: true,
  });
  const noExec = await registerProject(ctx, d1.device.id, "gate-fixture-noexec", {});

  const tok1 = await terminalToken(ctx, fx1.id, d1.device.id);
  expect(tok1.base).toContain(`/d/${d1.device.fingerprint}`);
  const ws1 = fx1.workspaceId!;

  // ── GATE 1: authenticated exec THROUGH the relay ────────────────
  const ex = await relayExec(tok1.base, tok1.token, INTERNAL_KEY, tok1.userId, ws1, "node --version");
  expect(ex.status, JSON.stringify(ex.json)).toBe(200);
  expect(ex.json?.exitCode, JSON.stringify(ex.json)).toBe(0);

  // ── GATE 2a: exec DENIED without grant ───────────────────────────
  const wsNoExec = noExec.workspaceId!;
  const denied = await relayExec(tok1.base, tok1.token, INTERNAL_KEY, tok1.userId, wsNoExec, "node --version");
  expect(denied.status).toBe(403);
  expect(JSON.stringify(denied.json)).toContain("LOCAL_EXEC_NOT_GRANTED");

  // ── GATE 3: pair device 2 simultaneously ────────────────────────
  const d2 = await pairDevice(ctx, "gate-pc-2", TERM_2, KEY_ROOT_2);
  expect(d2.device.fingerprint).not.toBe(d1.device.fingerprint);

  const fx2 = await registerProject(ctx, d2.device.id, "gate-fixture-2", { write: true });
  const tok2 = await terminalToken(ctx, fx2.id, d2.device.id);
  expect(tok2.base).toContain(`/d/${d2.device.fingerprint}`);
  expect(tok2.base).not.toBe(tok1.base);
  const ws2 = fx2.workspaceId!;

  const wsRead = (base: string, token: string, wsId: string) =>
    fetch(`${base}/ws-files/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Workspace-Id": wsId,
      },
      body: JSON.stringify({ path: "notes.txt" }),
    });

  // Routing isolation: each base only knows its own terminal's workspaces.
  const crossA = await wsRead(tok1.base, tok1.token, ws2);
  expect(crossA.status).not.toBe(200);
  const crossB = await wsRead(tok2.base, tok2.token, ws1);
  expect(crossB.status).not.toBe(200);

  // Each device reads its own workspace fine.
  const ownA = await wsRead(tok1.base, tok1.token, ws1);
  expect(ownA.status).toBe(200);
  const ownB = await wsRead(tok2.base, tok2.token, ws2);
  expect(ownB.status).toBe(200);

  // ── GATE 6: heartbeat — kill agent 1, offline, reconnect ─────────
  killTree(d1.agent);
  await expect
    .poll(async () => (await relayStatus(d1.device.fingerprint)).online, { timeout: 30_000 })
    .toBe(false);

  // While offline, calls through device 1's proxy must fail closed.
  const offline = await wsRead(tok1.base, tok1.token, ws1);
  expect([502, 503, 504]).toContain(offline.status);

  // Device 2 stays online and functional during device 1's outage.
  const stillB = await wsRead(tok2.base, tok2.token, ws2);
  expect(stillB.status).toBe(200);

  // Reconnect agent 1 (same key root → same fingerprint, no pairing code).
  const agent1b = spawnTracked(
    "pnpm",
    [
      "exec", "tsx", "terminal-server/bridge-agent.ts",
      "--relay", RELAY_WS,
      "--name", "gate-pc-1",
      "--terminal", TERM_1,
      "--key-root", KEY_ROOT_1,
    ],
  );
  await expect
    .poll(async () => (await relayStatus(d1.device.fingerprint)).online, { timeout: 30_000 })
    .toBe(true);

  // Post-reconnect exec still works (grants persisted).
  const ex2 = await relayExec(tok1.base, tok1.token, INTERNAL_KEY, tok1.userId, ws1, "node --version");
  expect(ex2.status, JSON.stringify(ex2.json)).toBe(200);
  expect(ex2.json?.exitCode, JSON.stringify(ex2.json)).toBe(0);

  // ── GATE 2b: mid-session revocation kills live access ───────────
  const revoke = await api(ctx, "DELETE", `${BASE}/api/local-devices/${d1.device.id}`);
  expect([200, 204]).toContain(revoke.status);

  await expect
    .poll(async () => (await relayStatus(d1.device.fingerprint)).revoked, { timeout: 20_000 })
    .toBe(true);
  await expect
    .poll(async () => (await relayStatus(d1.device.fingerprint)).online, { timeout: 15_000 })
    .toBe(false);

  const afterRevoke = await relayExec(tok1.base, tok1.token, INTERNAL_KEY, tok1.userId, ws1, "node --version");
  expect(afterRevoke.status).not.toBe(200);

  // Device 2 unaffected by device 1's revocation.
  const stillB2 = await wsRead(tok2.base, tok2.token, ws2);
  expect(stillB2.status).toBe(200);

  killTree(agent1b);
  killTree(term2);
  await ctx.close();
});
