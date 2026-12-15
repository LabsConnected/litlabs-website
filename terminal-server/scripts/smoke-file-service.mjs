import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const scratch = await mkdtemp(path.join(tmpdir(), "litt-terminal-e2b-off-"));
const terminalAuth = randomBytes(32).toString("hex");
const internalKey = randomBytes(32).toString("hex");
process.env.TERMINAL_AUTH_SECRET = terminalAuth;
const { mintTerminalToken } = createRequire(serverPath)("./auth.js");
const workspaceRoot = path.join(scratch, "workspaces");
await mkdir(workspaceRoot);
const reservation = net.createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const base = `http://127.0.0.1:${port}`;
const cleanEnv = {
  PATH: process.env.PATH, HOME: scratch, NODE_ENV: "test",
  HOST: "127.0.0.1", PORT: String(port), SANDBOX_PROVIDER: "disabled",
  TERMINAL_USE_DOCKER: "false", TERMINAL_WORKSPACE_ROOT: workspaceRoot,
  TERMINAL_AUTH_SECRET: terminalAuth, TERMINAL_INTERNAL_SERVICE_KEY: internalKey,
};
let proc;
let log;
async function start() {
  log = "";
  proc = spawn(process.execPath, [serverPath], { cwd: scratch, env: cleanEnv });
  proc.stdout.on("data", (x) => { log += x; });
  proc.stderr.on("data", (x) => { log += x; });
  for (let attempt = 0; attempt < 50; attempt++) {
    if (proc.exitCode !== null) throw new Error(log.slice(-2500));
    try {
      const response = await fetch(base + "/health/ready");
      if (response.ok) {
        const health = await response.json();
        assert.equal(health.fileService.readiness, "ready");
        assert.equal(health.terminal.execution, "disabled");
        assert.equal(health.terminal.sandbox.execution, "disabled");
        assert.equal(health.terminal.sandbox.provider, "disabled");
        return;
      }
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
    }
    await delay(100);
  }
  throw new Error("local health did not become ready: " + log.slice(-1500));
}
async function stop() {
  if (!proc || proc.exitCode !== null) return;
  const exiting = once(proc, "exit");
  proc.kill();
  await Promise.race([exiting, delay(1500)]);
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGKILL");
    await exiting;
  }
}
const post = (suffix, headers, body) => fetch(base + suffix, {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
try {
  await start();
  const prepare = await post("/internal/workspace/prepare", { "x-internal-service-key": internalKey },
    { userId: "fixture-owner", projectId: "fixture-site", sourceType: "static", templateId: "blank-static" });
  assert.equal(prepare.status, 200);
  const { workspaceId } = await prepare.json();
  const own = { "x-workspace-id": workspaceId, authorization: "Bearer " + mintTerminalToken("fixture-owner", 120) };
  const foreign = { "x-workspace-id": workspaceId, authorization: "Bearer " + mintTerminalToken("fixture-other", 120) };
  const second = await post("/internal/workspace/prepare", { "x-internal-service-key": internalKey },
    { userId: "fixture-owner", projectId: "fixture-second-site", sourceType: "static", templateId: "blank-static" });
  assert.equal(second.status, 200);
  const secondWorkspace = (await second.json()).workspaceId;
  assert.notEqual(secondWorkspace, workspaceId);
  const secondOwn = { ...own, "x-workspace-id": secondWorkspace };
  const file = { path: "index.html", content: "<h1>Isolated static fixture</h1>" };
  assert.equal((await post("/ws-files/write", secondOwn, { ...file, content: "<h1>Separate project</h1>" })).status, 200);
  assert.equal((await post("/ws-files/write", own, file)).status, 200);
  assert.equal((await post("/ws-files/write", own, { ...file, content: "<h1>Edited fixture</h1>" })).status, 200);
  assert.equal((await post("/ws-files/read", foreign, { path: file.path })).status, 403);
  assert.equal((await post("/ws-files/write", foreign, { ...file, content: "<h1>denied</h1>" })).status, 403);
  assert.equal((await post("/ws-files/read", { "x-workspace-id": workspaceId }, { path: file.path })).status, 401);
  assert.equal((await (await post("/ws-files/read", own, { path: file.path })).json()).content, "<h1>Edited fixture</h1>");
  await stop();
  await start();
  assert.equal((await (await post("/ws-files/read", own, { path: file.path })).json()).content, "<h1>Edited fixture</h1>");
  assert.equal((await (await post("/ws-files/read", secondOwn, { path: file.path })).json()).content, "<h1>Separate project</h1>");
  console.log("PASS: loopback product terminal reported ready files with sandbox/host off; static create, write, edit, read and restart readback worked; foreign read/write and signed-out read denied.");
} finally {
  await stop();
  await rm(scratch, { recursive: true, force: true });
}
