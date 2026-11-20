/**
 * Staging validation for the cloud-to-PC relay — multi-instance,
 * durable revocation, restart persistence.
 *
 * Usage (tsx):
 *   pnpm exec tsx bridge-relay/staging-validate.ts pair <relayA> <relayB>
 *   pnpm exec tsx bridge-relay/staging-validate.ts verify <relayA> <relayB>
 *
 * Env:
 *   BRIDGE_RELAY_SERVICE_KEY   service key (required)
 *   STAGING_KEY_ROOT           device key root (default: temp dir)
 *   STAGING_STATE_FILE         fingerprint handoff file (default: temp dir)
 *
 * `pair` issues a pairing code on relay A, authenticates a device agent
 * against A, confirms online status, revokes via A, then proves relay B
 * (same Postgres, different process) reports revoked:true and rejects a
 * fresh agent auth. The live agent socket is expected to be closed.
 *
 * `verify` is run AFTER restarting relay A: proves the revocation
 * survived the restart (read from Postgres, not memory), that both
 * instances still deny agent auth, then un-revokes via B and proves A
 * observes the cleared state and accepts a fresh auth.
 */

import os from "node:os";
import path from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import WebSocket from "ws";
import { getDeviceIdentity, signDeviceNonce } from "../terminal-server/device-identity";
import { fingerprintForPublicKey } from "./protocol";

const SERVICE_KEY = process.env.BRIDGE_RELAY_SERVICE_KEY ?? "";
const KEY_ROOT = process.env.STAGING_KEY_ROOT ?? path.join(os.tmpdir(), "litt-relay-staging-keys");
const STATE_FILE =
  process.env.STAGING_STATE_FILE ?? path.join(os.tmpdir(), "litt-relay-staging-state.json");

if (!SERVICE_KEY) {
  console.error("BRIDGE_RELAY_SERVICE_KEY is required");
  process.exit(2);
}

const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function svcHeaders(): Record<string, string> {
  return { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
}

async function api(base: string, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: svcHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

interface AgentOutcome {
  fingerprint: string;
  outcome: "ready" | "auth-error" | "timeout" | "closed";
  error?: string;
  ws: WebSocket;
}

function tryAgentAuth(
  relayHttp: string,
  pairingCode?: string,
  holdOpen = false,
  echoDevice = false,
): Promise<AgentOutcome> {
  const identity = getDeviceIdentity(KEY_ROOT);
  const fingerprint = fingerprintForPublicKey(identity.publicKeyPem);
  const wsUrl = new URL(relayHttp.replace(/^http/, "ws"));
  wsUrl.pathname = "/agent";
  if (pairingCode) wsUrl.searchParams.set("code", pairingCode);
  wsUrl.searchParams.set("name", "staging-validator");

  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl.toString());
    let settled = false;
    const finish = (outcome: AgentOutcome["outcome"], error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!holdOpen) ws.close();
      resolve({ fingerprint, outcome, error, ws });
    };
    const timer = setTimeout(() => finish("timeout"), 15_000);
    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "challenge") {
        const signature = signDeviceNonce(KEY_ROOT, String(msg.nonce ?? ""));
        ws.send(
          JSON.stringify({
            type: "auth",
            publicKey: identity.publicKeyPem,
            name: "staging-validator",
            signature,
            pairingCode,
          }),
        );
      } else if (msg.type === "ready") {
        finish("ready");
      } else if (msg.type === "auth-error") {
        finish("auth-error", String(msg.error ?? "unknown"));
      } else if (echoDevice && holdOpen) {
        // Minimal device responder: answers /call envelopes and echoes
        // /d/ WS stream frames so forwarding can be verified end-to-end.
        const m = msg as Record<string, unknown>;
        if (m.type === "call") {
          ws.send(
            JSON.stringify({
              type: "call-res",
              id: m.id,
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ echo: true, path: m.path })).toString("base64"),
            }),
          );
        } else if (m.type === "stream-open") {
          ws.send(JSON.stringify({ type: "stream-opened", id: m.id }));
        } else if (m.type === "stream-data") {
          ws.send(JSON.stringify({ type: "stream-data", id: m.id, data: m.data }));
        } else if (m.type === "stream-end") {
          ws.send(JSON.stringify({ type: "stream-end", id: m.id }));
        }
      }
    });
    ws.on("close", () => finish("closed"));
    ws.on("error", (err) => finish("closed", err.message));
  });
}

async function waitOnline(base: string, fp: string, want: boolean, tries = 20): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const { json } = await api(base, "GET", `/devices/${fp}/status`);
    if (json.online === want) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function waitRevoked(base: string, fp: string, want: boolean, tries = 20): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const { json } = await api(base, "GET", `/devices/${fp}/status`);
    if (json.revoked === want) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function saveFp(fp: string) {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify({ fingerprint: fp }), { mode: 0o600 });
}
function loadFp(): string {
  return (JSON.parse(readFileSync(STATE_FILE, "utf-8")) as { fingerprint: string }).fingerprint;
}

async function pair(relayA: string, relayB: string) {
  // 1. Issue pairing code on instance A.
  const pc = await api(relayA, "POST", "/pairing-codes");
  check("pairing code issued on A", pc.status === 200 && typeof pc.json.code === "string");
  const code = String(pc.json.code);

  // 2. Agent authenticates to A with the code.
  const agent = await tryAgentAuth(relayA, code, true);
  check("agent auth on A", agent.outcome === "ready", `outcome=${agent.outcome} fp=${agent.fingerprint.slice(0, 12)}`);
  const fp = agent.fingerprint;
  saveFp(fp);

  // 3. Claim is visible to the service (single-read) — proves code→claim worked.
  const claim = await api(relayA, "GET", `/claims/${code}`);
  check("pairing claim recorded on A", claim.status === 200 && claim.json.fingerprint === fp);

  // 4. Online status on A.
  check("device online on A", await waitOnline(relayA, fp, true));

  // 5. Revoke via instance A.
  const rz = await api(relayA, "POST", "/device-authz", { fingerprint: fp, revoked: true });
  check("revoke accepted on A", rz.status === 200 && rz.json.ok === true);

  // 6. Instance B (same DB, different process) must report revoked.
  check("revocation visible on B", await waitRevoked(relayB, fp, true));

  // 7. Fresh agent auth to B must be denied.
  const deniedB = await tryAgentAuth(relayB);
  check("agent auth denied on B", deniedB.outcome === "auth-error" && deniedB.error === "DEVICE_REVOKED",
    `outcome=${deniedB.outcome} error=${deniedB.error}`);

  // 8. Live socket on A must be closed by the revocation push.
  const closed = await new Promise<boolean>((resolve) => {
    if (agent.ws.readyState === WebSocket.CLOSED) return resolve(true);
    const t = setTimeout(() => resolve(agent.ws.readyState === WebSocket.CLOSED), 10_000);
    agent.ws.on("close", () => { clearTimeout(t); resolve(true); });
  });
  check("live agent socket closed on revoke", closed);

  // 9. Status on A reports revoked too.
  check("revocation visible on A", await waitRevoked(relayA, fp, true));

  agent.ws.close();
  report();
}

async function verify(relayA: string, relayB: string) {
  const fp = loadFp();

  // 1. After A's restart, revocation must come from Postgres — still revoked.
  check("revocation survives A restart", await waitRevoked(relayA, fp, true));
  check("revocation still visible on B", await waitRevoked(relayB, fp, true));

  // 2. Both instances deny fresh agent auth.
  const deniedA = await tryAgentAuth(relayA);
  check("agent auth denied on restarted A", deniedA.outcome === "auth-error" && deniedA.error === "DEVICE_REVOKED",
    `outcome=${deniedA.outcome} error=${deniedA.error}`);
  const deniedB2 = await tryAgentAuth(relayB);
  check("agent auth still denied on B", deniedB2.outcome === "auth-error" && deniedB2.error === "DEVICE_REVOKED",
    `outcome=${deniedB2.outcome} error=${deniedB2.error}`);

  // 3. /call must be denied on both instances.
  const callA = await api(relayA, "POST", `/call/${fp}`, { method: "GET", path: "/health" });
  check("/call denied on A", callA.status === 403 && callA.json.code === "DEVICE_REVOKED");
  const callB = await api(relayB, "POST", `/call/${fp}`, { method: "GET", path: "/health" });
  check("/call denied on B", callB.status === 403 && callB.json.code === "DEVICE_REVOKED");

  // 4. Un-revoke via B — A must observe the cleared state (cross-instance write).
  const un = await api(relayB, "POST", "/device-authz", { fingerprint: fp, revoked: false });
  check("un-revoke accepted on B", un.status === 200 && un.json.ok === true);
  check("un-revoke visible on A", await waitRevoked(relayA, fp, false));

  // 5. Fresh auth on A succeeds again.
  const again = await tryAgentAuth(relayA);
  check("agent auth restored on A", again.outcome === "ready", `outcome=${again.outcome}`);
  again.ws.close();

  report();
}

function wsConnect(relayHttp: string, devicePath: string): Promise<WebSocket> {
  const wsUrl = new URL(relayHttp.replace(/^http/, "ws"));
  wsUrl.pathname = devicePath;
  const ws = new WebSocket(wsUrl.toString());
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

async function cluster(relayA: string, relayB: string) {
  // Ensure the shared test device starts un-revoked.
  const fp = fingerprintForPublicKey(getDeviceIdentity(KEY_ROOT).publicKeyPem);
  await api(relayA, "POST", "/device-authz", { fingerprint: fp, revoked: false });

  // 1. Pair + connect an echo-device agent to instance A only.
  const pc = await api(relayA, "POST", "/pairing-codes");
  check("cluster: pairing code on A", pc.status === 200);
  const agent = await tryAgentAuth(relayA, String(pc.json.code), true, true);
  check("cluster: agent auth on A", agent.outcome === "ready", `fp=${agent.fingerprint.slice(0, 12)}`);

  // 2. Presence propagates: B must report the device online.
  check("cluster: device online on B via presence", await waitOnline(relayB, fp, true));
  check("cluster: device still online on A", await waitOnline(relayA, fp, true));

  // 3. /call issued to B must be forwarded to A and answered.
  const callB = await api(relayB, "POST", `/call/${fp}`, {
    method: "GET",
    path: "/cluster-probe",
    headers: {},
  });
  const callBody = callB.json.body ? JSON.parse(Buffer.from(String(callB.json.body), "base64").toString()) : {};
  check(
    "cluster: /call on B forwarded to A",
    callB.status === 200 && callB.json.status === 200 && callBody.echo === true && callBody.path === "/cluster-probe",
    `status=${callB.status}/${callB.json.status} body=${JSON.stringify(callBody).slice(0, 80)}`,
  );

  // 4. /d/ HTTP issued to B must be forwarded to A.
  const dRes = await fetch(`${relayB}/d/${fp}/cluster-http`, { method: "GET" });
  const dJson = (await dRes.json().catch(() => ({}))) as Record<string, unknown>;
  check(
    "cluster: /d/ HTTP on B forwarded to A",
    dRes.status === 200 && dJson.echo === true,
    `status=${dRes.status} body=${JSON.stringify(dJson).slice(0, 80)}`,
  );

  // 5. /d/ WS upgrade issued to B must bridge through to A's device.
  //    The relay only forwards stream frames — the client must send
  //    first; the echo device reflects them back.
  try {
    const dws = await wsConnect(relayB, `/d/${fp}/cluster-ws`);
    dws.send("cluster-hello");
    const reply = await new Promise<unknown>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no echo")), 10_000);
      dws.on("message", (d) => { clearTimeout(t); resolve(d); });
      dws.on("close", () => { clearTimeout(t); reject(new Error("ws closed")); });
      dws.on("error", (e) => { clearTimeout(t); reject(e); });
    });
    const replyText = Buffer.isBuffer(reply) ? reply.toString() : String(reply);
    check("cluster: /d/ WS on B bridged to A", replyText === "cluster-hello", `reply=${replyText.slice(0, 40)}`);
    dws.close();
  } catch (e) {
    check("cluster: /d/ WS on B bridged to A", false, String(e));
  }

  // 6. Revoke via B — every surface must deny, and A must kill the socket.
  const rz = await api(relayB, "POST", "/device-authz", { fingerprint: fp, revoked: true });
  check("cluster: revoke via B accepted", rz.status === 200);
  const callA = await api(relayA, "POST", `/call/${fp}`, { method: "GET", path: "/x" });
  check("cluster: /call denied on A after B revoke", callA.status === 403 && callA.json.code === "DEVICE_REVOKED");
  const callB2 = await api(relayB, "POST", `/call/${fp}`, { method: "GET", path: "/x" });
  check("cluster: /call denied on B after revoke", callB2.status === 403);
  const socketKilled = await new Promise<boolean>((resolve) => {
    if (agent.ws.readyState === WebSocket.CLOSED) return resolve(true);
    const t = setTimeout(() => resolve(agent.ws.readyState === WebSocket.CLOSED), 35_000);
    agent.ws.on("close", () => { clearTimeout(t); resolve(true); });
  });
  check("cluster: owner instance killed socket after remote revoke", socketKilled);
  // Offline status is only truthful once the owner's socket is gone —
  // the heartbeat revocation check runs on a 20s interval.
  check(
    "cluster: status offline on both",
    (await waitOnline(relayA, fp, false, 80)) && (await waitOnline(relayB, fp, false, 20)),
  );

  // 7. Un-revoke via A, reconnect to B — forwarding target moves with the agent.
  await api(relayA, "POST", "/device-authz", { fingerprint: fp, revoked: false });
  const agent2 = await tryAgentAuth(relayB, undefined, true, true);
  check("cluster: agent re-authed on B", agent2.outcome === "ready", `outcome=${agent2.outcome}`);
  await new Promise((r) => setTimeout(r, 1500)); // presence register is async
  const callA2 = await api(relayA, "POST", `/call/${fp}`, { method: "GET", path: "/after-move" });
  const callBody2 = callA2.json.body ? JSON.parse(Buffer.from(String(callA2.json.body), "base64").toString()) : {};
  check(
    "cluster: /call on A forwarded to B after agent moved",
    callA2.status === 200 && callBody2.echo === true && callBody2.path === "/after-move",
    `status=${callA2.status} body=${JSON.stringify(callBody2).slice(0, 80)}`,
  );
  agent2.ws.close();
  agent.ws.close();

  report();
}

function report() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

const [mode, relayA, relayB] = process.argv.slice(2);
if (!relayA || !relayB) {
  console.error("usage: staging-validate.ts <pair|verify> <relayA-http> <relayB-http>");
  process.exit(2);
}
void (async () => {
  if (mode === "pair") await pair(relayA, relayB);
  else if (mode === "verify") await verify(relayA, relayB);
  else if (mode === "cluster") await cluster(relayA, relayB);
  else {
    console.error(`unknown mode: ${mode}`);
    process.exit(2);
  }
})();
