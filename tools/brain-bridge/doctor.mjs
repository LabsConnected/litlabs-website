#!/usr/bin/env node
/**
 * Brain Bridge preflight doctor.
 *
 *   node tools/brain-bridge/doctor.mjs            # read-only report
 *   node tools/brain-bridge/doctor.mjs --json     # machine-readable
 *   node tools/brain-bridge/doctor.mjs --strict   # pending install artifacts count as failures
 *   node tools/brain-bridge/doctor.mjs --rollback --yes
 *
 * Read-only by default. Missing installation artifacts (scheduled task, shared
 * secret, config, heartbeat, Access metadata) are classified as **pending**
 * during initial provisioning, not fatal failures — only `--strict` turns them
 * into failures for post-install verification.
 *
 * Exit code: 0 = no failures, 1 = at least one failure (or, with --strict, a
 * pending item), 2 = only warnings.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  classifyEdgeStatus,
  classifyListeners,
  classifyLocalAuth,
  classifyTunnelState,
  DEFAULT_EXPECTED_MODELS,
  evaluateModels,
  parseNetstat,
} from "./lib/doctor-lib.mjs";

const HOME = process.env.BRAIN_BRIDGE_HOME || "C:\\ProgramData\\LiTT\\brain-bridge";
const TASK_NAME = "LiTT Brain Bridge";
const args = new Set(process.argv.slice(2));
const jsonOutput = args.has("--json");
const strict = args.has("--strict");

const checks = [];
function add(id, status, detail) {
  checks.push({ id, status, detail });
}

function run(command, commandArgs, { timeout = 15000 } = {}) {
  try {
    return { ok: true, out: execFileSync(command, commandArgs, { timeout, encoding: "utf8", windowsHide: true }) };
  } catch (error) {
    return { ok: false, out: `${error.stdout || ""}${error.stderr || ""}`, error: error.message };
  }
}

function powershell(script) {
  return run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

async function fetchStatus(url, timeoutMs = 8000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    return response.status;
  } catch {
    return 0;
  }
}

async function checkOllama() {
  const status = await fetchStatus("http://127.0.0.1:11434/api/tags");
  if (status !== 200) {
    add("ollama_reachable", "fail", `GET /api/tags returned ${status}`);
    return;
  }
  const response = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(8000) });
  const payload = await response.json();
  const names = (payload.models || []).map((model) => model.name);
  add("ollama_reachable", "pass", `${names.length} models served`);

  const models = evaluateModels(names, DEFAULT_EXPECTED_MODELS);
  add(
    "ollama_models",
    models.status,
    models.missing.length === 0
      ? `all ${DEFAULT_EXPECTED_MODELS.length} expected models present`
      : `missing: ${models.missing.join(", ")}${models.unexpected.length ? `; other: ${models.unexpected.join(", ")}` : ""}`,
  );
}

function checkServices() {
  const service = powershell("(Get-Service cloudflared -ErrorAction SilentlyContinue).Status");
  const status = String(service.out || "").trim();
  add("cloudflared_service", status === "Running" ? "pass" : "fail", `cloudflared service: ${status || "absent"}`);

  const tunnels = run("cloudflared", ["tunnel", "list", "-o", "json"]);
  let parsed = [];
  try {
    parsed = JSON.parse(tunnels.out || "[]");
  } catch {
    parsed = [];
  }
  const brain = parsed.find((tunnel) => tunnel && tunnel.name === "litt-brain") ?? null;
  const connections = Array.isArray(brain?.connections) ? brain.connections.length : 0;
  const tunnelVerdict = classifyTunnelState(brain, connections);
  add("tunnel", tunnelVerdict.status, tunnelVerdict.detail);

  if (brain) {
    const candidates = [join(HOME, "cloudflared", "tunnel.token")];
    if (brain.id) {
      candidates.push(join(HOME, "cloudflared", `${brain.id}.json`));
      candidates.push(
        join(process.env.USERPROFILE || process.env.HOME || "", ".cloudflared", `${brain.id}.json`),
      );
    }
    const found = candidates.find((file) => file && existsSync(file));
    add(
      "tunnel_credentials",
      found ? "pass" : "pending",
      found ? "tunnel credentials present (path not printed)" : "tunnel credentials not found in the bridge home or ~/.cloudflared",
    );
  }

  const task = powershell(`(Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue).State`);
  const taskState = String(task.out || "").trim();
  if (taskState === "Running") add("scheduled_task", "pass", `task ${TASK_NAME}: Running`);
  else if (taskState) add("scheduled_task", "pending", `task ${TASK_NAME}: ${taskState} (not running)`);
  else add("scheduled_task", "pending", `task ${TASK_NAME} not installed yet (initial provisioning)`);

  const secret = join(HOME, "bridge.secret");
  const config = join(HOME, "config.json");
  if (!existsSync(secret) || !existsSync(config)) {
    add(
      "credentials",
      "pending",
      `${!existsSync(secret) ? "shared secret" : "config.json"} not created yet (runs after Access is provisioned)`,
    );
  } else {
    let cfg = {};
    try {
      cfg = JSON.parse(readFileSync(config, "utf8"));
    } catch {
      cfg = {};
    }
    const present = Boolean(cfg.team_domain && cfg.aud);
    add("credentials", present ? "pass" : "fail", present ? "team_domain + AUD configured" : "config.json missing team_domain/AUD");

    const acl = run("icacls", [secret]);
    const aclText = acl.out || "";
    const broad = /Everyone|Users:(\(|F|M)|Authenticated Users/i.test(aclText);
    add("secret_acl", !broad ? "pass" : "fail", broad ? "secret file ACL is broader than SYSTEM/Administrators" : "secret file ACL restricted");
  }

  const accessMeta = join(HOME, "cloudflare", "access.json");
  add(
    "access_protection",
    existsSync(accessMeta) ? "pass" : "pending",
    existsSync(accessMeta)
      ? "Access application metadata present (AUD recorded)"
      : "Access application not provisioned yet (public hostname must stay inactive)",
  );
}

async function checkLocalAuth() {
  const status = await fetchStatus("http://127.0.0.1:11435/api/tags", 5000);
  const verdict = classifyLocalAuth(status);
  add("bridge_local_auth", verdict.status, verdict.detail);
}

async function checkEdge() {
  const status = await fetchStatus("https://brain.litlabs.net/api/tags", 10000);
  const verdict = classifyEdgeStatus(status);
  add("public_edge", verdict.status, verdict.detail);
}

function checkHealthFile() {
  const file = join(HOME, "health.json");
  if (!existsSync(file)) {
    add("service_health", "pending", "no heartbeat yet (proxy not installed/running)");
    return;
  }
  try {
    const health = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - Date.parse(health.checked_at || "");
    if (!Number.isFinite(age) || age > 120000) {
      add("service_health", "fail", `heartbeat stale (${Number.isFinite(age) ? Math.round(age / 1000) + "s" : "unparseable"})`);
    } else {
      add(
        "service_health",
        health.status === "operational" ? "pass" : "warn",
        `heartbeat ${health.status} pid=${health.pid} age=${Math.round(age / 1000)}s`,
      );
    }
  } catch {
    add("service_health", "fail", "heartbeat file unreadable");
  }
}

function checkProcesses() {
  const result = powershell(
    "Get-Process ollama -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }",
  );
  const pids = String(result.out || "").trim().split(/\s+/).filter(Boolean);
  if (pids.length === 1) {
    add("ollama_processes", "pass", `one Ollama daemon (pid ${pids[0]})`);
  } else if (pids.length === 0) {
    add("ollama_processes", "fail", "no ollama.exe process found");
  } else {
    add("ollama_processes", "fail", `${pids.length} ollama.exe processes (${pids.join(", ")}) — duplicate daemon`);
  }
}

function checkPorts() {
  const netstat = run("netstat", ["-ano"]);
  const rows = parseNetstat(netstat.out || "");
  for (const finding of classifyListeners(rows)) add(finding.id, finding.status, finding.detail);
}

async function rollback() {
  if (!args.has("--yes")) {
    console.error("rollback requires --yes (stops the task and deletes the ProgramData directory)");
    process.exit(2);
  }
  powershell(`Stop-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue`);
  powershell(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue`);
  if (existsSync(HOME)) rmSync(HOME, { recursive: true, force: true });
  console.log(`Rolled back: task '${TASK_NAME}' removed, ${HOME} deleted.`);
  console.log("Cloudflare tunnel/DNS/Access objects are NOT touched — remove them in the dashboard if no longer wanted.");
  process.exit(0);
}

async function main() {
  if (args.has("--rollback")) return rollback();

  if (process.platform !== "win32") {
    add("platform", "warn", `not Windows (${process.platform}); service checks skipped`);
  }

  await checkOllama();
  checkPorts();
  if (process.platform === "win32") {
    checkProcesses();
    checkServices();
    checkHealthFile();
  }
  await checkLocalAuth();
  await checkEdge();

  const failed = checks.filter((check) => check.status === "fail");
  const pending = checks.filter((check) => check.status === "pending");
  const warned = checks.filter((check) => check.status === "warn");
  const strictFailures = strict ? pending : [];

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          checks,
          failed: failed.map((check) => check.id),
          pending: pending.map((check) => check.id),
          warned: warned.map((check) => check.id),
          strict,
        },
        null,
        2,
      ),
    );
  } else {
    for (const check of checks) {
      const mark =
        check.status === "pass" ? "PASS" : check.status === "pending" ? "PEND" : check.status === "warn" ? "WARN" : "FAIL";
      console.log(`${mark}  ${check.id.padEnd(20)} ${check.detail}`);
    }
    console.log(
      `\n${checks.length - failed.length - pending.length - warned.length}/${checks.length} pass, ` +
        `${pending.length} pending, ${warned.length} warn, ${failed.length} fail${strict ? " (strict)" : ""}`,
    );
  }

  if (failed.length > 0 || strictFailures.length > 0) process.exit(1);
  process.exit(warned.length > 0 ? 2 : 0);
}

main().catch((error) => {
  console.error(`doctor crashed: ${error.stack ?? error.message}`);
  process.exit(1);
});
