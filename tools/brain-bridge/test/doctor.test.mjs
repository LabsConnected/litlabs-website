import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyEdgeStatus,
  classifyListeners,
  classifyLocalAuth,
  classifyTunnelState,
  evaluateModels,
  isLoopback,
  isTailscale,
  parseNetstat,
  splitHostPort,
} from "../lib/doctor-lib.mjs";

const NETSTAT = `
  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       7240
  TCP    100.107.123.73:11434   0.0.0.0:0              LISTENING       7888
  TCP    192.168.0.112:11434    0.0.0.0:0              LISTENING       9999
  TCP    127.0.0.1:11435        0.0.0.0:0              LISTENING       16696
  UDP    0.0.0.0:5353           *:*                                    1234
`;

test("parses netstat listener rows", () => {
  const rows = parseNetstat(NETSTAT);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].pid, 7240);
  assert.equal(rows[1].local, "100.107.123.73:11434");
});

test("splits host and port", () => {
  assert.deepEqual(splitHostPort("127.0.0.1:11434"), { host: "127.0.0.1", port: 11434 });
  assert.deepEqual(splitHostPort("[::1]:11435"), { host: "::1", port: 11435 });
});

test("loopback and tailscale classification", () => {
  assert.equal(isLoopback("127.0.0.1"), true);
  assert.equal(isLoopback("::1"), true);
  assert.equal(isTailscale("100.107.123.73"), true);
  assert.equal(isTailscale("100.0.0.1"), false);
  assert.equal(isTailscale("192.168.0.112"), false);
  assert.equal(isTailscale("fd7a:115c:a1e0::4337:7b49"), true);
  assert.equal(isTailscale("fe80::1"), false);
});

test("accepts Tailscale IPv6 listeners proxied by tailscaled", () => {
  const rows = parseNetstat(`
    TCP    127.0.0.1:11434   0.0.0.0:0   LISTENING  7240
    TCP    [fd7a:115c:a1e0::1]:11434   [::]:0   LISTENING  7888
  `);
  const findings = classifyListeners(rows);
  assert.equal(findings.some((f) => f.status === "fail"), false, JSON.stringify(findings));
  assert.equal(findings.find((f) => f.id === "tailscale").status, "pass");
});

test("flags LAN exposure", () => {
  const findings = classifyListeners(parseNetstat(NETSTAT));
  const lan = findings.find((f) => f.id === "ollama_nonloopback");
  assert.ok(lan, "LAN listener must be flagged");
  assert.equal(lan.status, "fail");
  assert.equal(findings.find((f) => f.id === "tailscale").status, "pass");
});

test("accepts loopback + tailscale only", () => {
  const rows = parseNetstat(`
    TCP    127.0.0.1:11434   0.0.0.0:0  LISTENING  1
    TCP    100.107.123.73:11434   0.0.0.0:0  LISTENING  1
  `);
  const findings = classifyListeners(rows);
  assert.equal(findings.some((f) => f.status === "fail"), false);
  assert.equal(findings.find((f) => f.id === "ollama_lan").status, "pass");
  assert.equal(findings.find((f) => f.id === "bridge_port").status, "pass");
});

test("flags a wildcard Ollama bind", () => {
  const rows = parseNetstat("TCP    0.0.0.0:11434    0.0.0.0:0    LISTENING    5");
  const findings = classifyListeners(rows);
  assert.equal(findings.find((f) => f.id === "ollama_lan").status, "fail");
});

test("evaluates the six expected models", () => {
  const all = [
    "litt-builder:8k",
    "litt-coder:16k",
    "litt-coder:8k",
    "litt-hermes-fast:4k",
    "litt-tools:4k",
    "litt-opencode:8k",
  ];
  assert.equal(evaluateModels(all).status, "pass");
  const partial = evaluateModels(all.filter((m) => m !== "litt-tools:4k"));
  assert.equal(partial.status, "fail");
  assert.deepEqual(partial.missing, ["litt-tools:4k"]);
  assert.equal(evaluateModels([...all, "extra:1b"]).unexpected.length, 1);
});

test("classifies the public edge status", () => {
  assert.equal(classifyEdgeStatus(200).status, "fail");
  assert.equal(classifyEdgeStatus(401).status, "pass");
  assert.equal(classifyEdgeStatus(403).status, "pass");
  assert.equal(classifyEdgeStatus(302).status, "pass");
  assert.equal(classifyEdgeStatus(0).status, "pending");
  assert.equal(classifyEdgeStatus(502).status, "pending");
  assert.equal(classifyEdgeStatus(530).status, "pending");
  assert.equal(classifyEdgeStatus(500).status, "warn");
});

test("classifies the local proxy auth probe", () => {
  assert.equal(classifyLocalAuth(401).status, "pass");
  assert.equal(classifyLocalAuth(403).status, "pass");
  assert.equal(classifyLocalAuth(0).status, "pending");
  assert.equal(classifyLocalAuth(200).status, "fail");
  assert.equal(classifyLocalAuth(500).status, "warn");
});

test("a created tunnel without a connector is pending, not operational", () => {
  const tunnel = { id: "f7485a46", name: "litt-brain" };
  assert.equal(classifyTunnelState(null, 0).status, "pending");
  assert.equal(classifyTunnelState(tunnel, 0).status, "pending");
  assert.match(classifyTunnelState(tunnel, 0).detail, /0 connectors/);
  assert.equal(classifyTunnelState(tunnel, 4).status, "pass");
});
