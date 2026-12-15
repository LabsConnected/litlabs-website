/**
 * Pure helpers for the Brain Bridge preflight doctor.
 * Kept separate from doctor.mjs so the parsing/classification logic is testable
 * without touching the real machine.
 */

export const DEFAULT_EXPECTED_MODELS = [
  "litt-builder:8k",
  "litt-coder:16k",
  "litt-coder:8k",
  "litt-hermes-fast:4k",
  "litt-tools:4k",
  "litt-opencode:8k",
];

/** Parses `netstat -ano` output into listener rows. */
export function parseNetstat(text) {
  const rows = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(TCP|UDP)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\d+))?\s*$/i);
    if (!match) continue;
    const [, proto, local, remote, state, pid] = match;
    if (!/LISTENING/i.test(state || "")) continue;
    rows.push({ proto: proto.toUpperCase(), local, remote, state, pid: pid ? Number(pid) : null });
  }
  return rows;
}

export function splitHostPort(address) {
  const value = String(address || "");
  const lastColon = value.lastIndexOf(":");
  if (lastColon === -1) return { host: value, port: null };
  return {
    host: value.slice(0, lastColon).replace(/^\[|\]$/g, ""),
    port: Number(value.slice(lastColon + 1)),
  };
}

export function isLoopback(host) {
  return /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|::1)$/i.test(String(host || ""));
}

export function isTailscale(host) {
  const value = String(host || "").toLowerCase();
  // Tailscale IPv6 ULA range (fd7a:115c:a1e0::/48) plus its IPv4 CGNAT range.
  if (value.startsWith("fd7a:115c:a1e0:")) return true;
  const parts = value.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isWildcard(host) {
  return host === "0.0.0.0" || host === "::" || host === "*";
}

/**
 * Classifies every listener bound to the brain or bridge ports.
 * Returns findings, each with a severity and a human explanation.
 */
export function classifyListeners(rows, { ollamaPort = 11434, bridgePort = 11435 } = {}) {
  const findings = [];
  const onOllama = rows.filter((row) => splitHostPort(row.local).port === ollamaPort);
  const onBridge = rows.filter((row) => splitHostPort(row.local).port === bridgePort);

  if (onOllama.length === 0) {
    findings.push({ id: "ollama_listener", status: "fail", detail: `no listener on port ${ollamaPort}` });
  }
  for (const row of onOllama) {
    const { host } = splitHostPort(row.local);
    if (isWildcard(host)) {
      findings.push({
        id: "ollama_lan",
        status: "fail",
        detail: `Ollama is bound to ${row.local} — LAN/public exposure`,
      });
    } else if (!isLoopback(host) && !isTailscale(host)) {
      findings.push({
        id: "ollama_nonloopback",
        status: "fail",
        detail: `Ollama listener ${row.local} is neither loopback nor Tailscale`,
      });
    }
  }
  if (onOllama.length > 0 && !findings.some((f) => f.id.startsWith("ollama_"))) {
    findings.push({
      id: "ollama_lan",
      status: "pass",
      detail: `Ollama localhost-only (${onOllama.map((r) => r.local).join(", ")})`,
    });
  }
  if (onOllama.some((row) => isLoopback(splitHostPort(row.local).host))) {
    findings.push({ id: "ollama_localhost", status: "pass", detail: `127.0.0.1:${ollamaPort} serving` });
  } else if (onOllama.length > 0) {
    findings.push({ id: "ollama_localhost", status: "warn", detail: "no loopback Ollama listener found" });
  }
  if (onOllama.some((row) => isTailscale(splitHostPort(row.local).host))) {
    findings.push({ id: "tailscale", status: "pass", detail: "Tailscale listener present" });
  }

  for (const row of onBridge) {
    findings.push({
      id: "bridge_port",
      status: "warn",
      detail: `port ${bridgePort} is in use by pid ${row.pid ?? "unknown"} (${row.local})`,
    });
  }
  if (onBridge.length === 0) {
    findings.push({ id: "bridge_port", status: "pass", detail: `port ${bridgePort} free` });
  }

  // Note: multiple PIDs on 11434 is normal here — tailscaled proxies the
  // tailnet address to 127.0.0.1:11434. Duplicate-daemon detection is done
  // against the actual ollama process list in doctor.mjs, not netstat PIDs.
  return findings;
}

export function evaluateModels(found, expected = DEFAULT_EXPECTED_MODELS) {
  const present = new Set((found || []).map((name) => String(name)));
  const missing = expected.filter((name) => !present.has(name));
  return {
    status: missing.length === 0 ? "pass" : "fail",
    present: expected.filter((name) => present.has(name)),
    missing,
    unexpected: [...present].filter((name) => !expected.includes(name)),
  };
}

export function classifyEdgeStatus(statusCode) {
  if (statusCode === 200) {
    return { status: "fail", detail: "brain hostname answered 200 without credentials — exposed" };
  }
  if ([401, 403, 302].includes(statusCode)) {
    return { status: "pass", detail: `edge enforces auth (HTTP ${statusCode})` };
  }
  if (statusCode === 0) {
    return { status: "pending", detail: "brain hostname not active yet (no DNS/connector)" };
  }
  if ([502, 503, 522, 523, 530].includes(statusCode)) {
    return { status: "pending", detail: `edge not ready (HTTP ${statusCode}; connector or origin offline)` };
  }
  return { status: "warn", detail: `unexpected edge status ${statusCode}` };
}

/**
 * The local proxy must reject an unauthenticated request. A 200 here is a
 * credential bypass and therefore fatal; a closed port is just "not started".
 */
export function classifyLocalAuth(statusCode) {
  if (statusCode === 0) return { status: "pending", detail: "proxy not listening yet" };
  if (statusCode === 200) return { status: "fail", detail: "proxy answered 200 without credentials" };
  if ([401, 403].includes(statusCode)) return { status: "pass", detail: `unauthenticated request rejected (HTTP ${statusCode})` };
  return { status: "warn", detail: `unexpected local status ${statusCode}` };
}

/** A created-but-unconnected tunnel is provisioned, not operational. */
export function classifyTunnelState(tunnel, connectionCount = 0) {
  if (!tunnel) return { status: "pending", detail: "dedicated tunnel not created yet" };
  if (connectionCount === 0) {
    return {
      status: "pending",
      detail: `tunnel ${tunnel.name} exists (${tunnel.id}) but has 0 connectors — activation pending`,
    };
  }
  return {
    status: "pass",
    detail: `tunnel ${tunnel.name} exists (${tunnel.id}) with ${connectionCount} connector${connectionCount === 1 ? "" : "s"}`,
  };
}
