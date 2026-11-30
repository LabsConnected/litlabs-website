/**
 * LiTT Cloud Bridge — outbound bridge agent.
 *
 * Runs on the user's PC alongside the terminal-server. It dials OUT to
 * the LiTT Cloud Relay over WSS — no inbound router ports, no public IP,
 * works behind NAT/CGNAT.
 *
 *   npx tsx terminal-server/bridge-agent.ts \
 *     --relay ws://127.0.0.1:4300 \
 *     --code ABCD2345 \
 *     --terminal http://127.0.0.1:4299 \
 *     --key-root "C:\\path\\to\\keydir"
 *
 * Customer installs use --config <file> (see bridge-agent/install.ps1)
 * so the pairing code travels via config/env, never the process list.
 *
 * Auth: the agent proves possession of the device Ed25519 keypair
 * (device-identity.ts, same .litt-device-key.json format the
 * terminal-server uses) by signing the relay-issued nonce. The relay
 * binds the connection to sha256("litt-local-device:" + publicKey) —
 * the same fingerprint Studio stores in local_devices.
 *
 * Channels after auth:
 *   call        → HTTP request forwarded to the local terminal-server
 *                 (headers preserved verbatim, incl. X-Internal-Service-Key
 *                 and terminal JWTs — end-to-end auth unchanged).
 *   stream-open → raw TCP pipe to the terminal-server port carrying a
 *                 reconstructed HTTP request head (WebSocket upgrades for
 *                 Socket.IO/PTY and any other Upgrade traffic).
 *
 * Uses the Node 22 global WebSocket — no extra dependency.
 */

import { connect as netConnect, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDeviceIdentity, signDeviceNonce } from "./device-identity";

const TERMINAL_PORT_DEFAULT = 4001;

interface AgentConfig {
  relayUrl: string;
  pairingCode?: string;
  deviceName: string;
  terminalBase: string;
  keyRoot: string;
  /** When false the agent records status and exits without dialing out. */
  enabled: boolean;
  /** Installed/config runs are silent by default; --verbose or BRIDGE_AGENT_QUIET=0 re-enables logs. */
  quiet: boolean;
  /** Optional JSON config file — lowest precedence, never contains secrets. */
  configPath?: string;
}

interface FileConfig {
  relayUrl?: string;
  pairingCode?: string;
  deviceName?: string;
  terminalUrl?: string;
  keyRoot?: string;
  enabled?: boolean;
}

function loadFileConfig(path: string | undefined): FileConfig {
  if (!path || !existsSync(path)) return {};
  try {
    // PowerShell's `Set-Content -Encoding UTF8` emits a BOM — strip it.
    const raw = readFileSync(path, "utf-8").replace(/^﻿/, "");
    return JSON.parse(raw) as FileConfig;
  } catch {
    return {};
  }
}

function parseArgs(argv: string[]): AgentConfig {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const configPath = get("--config") ?? process.env.BRIDGE_AGENT_CONFIG;
  const file = loadFileConfig(configPath);
  const relayUrl =
    get("--relay") ?? process.env.BRIDGE_RELAY_URL ?? file.relayUrl ?? "";
  if (!relayUrl) throw new Error("--relay <ws(s)://host> is required (or BRIDGE_RELAY_URL / config relayUrl)");
  const terminalBase = (
    get("--terminal") ??
    process.env.BRIDGE_TERMINAL_URL ??
    file.terminalUrl ??
    "http://127.0.0.1:4001"
  ).replace(/\/+$/, "");
  const keyRoot = get("--key-root") ?? process.env.BRIDGE_KEY_ROOT ?? file.keyRoot ?? process.cwd();
  const disabled =
    argv.includes("--disable") ||
    process.env.BRIDGE_AGENT_DISABLED === "1" ||
    process.env.BRIDGE_AGENT_ENABLED === "0" ||
    file.enabled === false;
  const verbose = argv.includes("--verbose");
  const quiet = Boolean(configPath) && !verbose && process.env.BRIDGE_AGENT_QUIET !== "0";
  return {
    relayUrl,
    pairingCode: get("--code") ?? process.env.BRIDGE_PAIRING_CODE ?? file.pairingCode,
    deviceName: get("--name") ?? process.env.BRIDGE_DEVICE_NAME ?? file.deviceName ?? "local-pc",
    terminalBase,
    keyRoot,
    enabled: !disabled,
    quiet,
    configPath,
  };
}

/**
 * Local status file for `litt-bridge status` — state only, never
 * credentials. Written next to the device keys so uninstall can keep
 * or remove it together with them.
 */
function statusFileFor(keyRoot: string): string {
  return join(keyRoot, ".litt-bridge-status.json");
}

function writeStatus(keyRoot: string, state: Record<string, unknown>): void {
  try {
    const file = statusFileFor(keyRoot);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...state, ts: new Date().toISOString() }, null, 2));
  } catch {
    /* status is best-effort */
  }
}

function wsUrlForRelay(relayUrl: string): string {
  const u = new URL(relayUrl);
  if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol === "http:") u.protocol = "ws:";
  u.pathname = "/agent";
  return u.toString();
}

/** Forward an HTTP call envelope to the local terminal-server. */
async function handleCall(
  msg: { id: string; method: string; path: string; headers: Record<string, string>; body?: string },
  terminalBase: string,
): Promise<{ type: "call-res"; id: string; status: number; headers: Record<string, string>; body: string }> {
  try {
    const resp = await fetch(`${terminalBase}${msg.path}`, {
      method: msg.method,
      headers: msg.headers,
      body: msg.body ? Buffer.from(msg.body, "base64") : undefined,
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    const headers: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      if (!["content-length", "transfer-encoding", "connection"].includes(k)) headers[k] = v;
    });
    return {
      type: "call-res",
      id: msg.id,
      status: resp.status,
      headers,
      body: buf.toString("base64"),
    };
  } catch (err) {
    return {
      type: "call-res",
      id: msg.id,
      status: 502,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ error: "terminal unreachable", detail: String(err) })).toString("base64"),
    };
  }
}

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

interface StreamCallbacks {
  reply: (msg: unknown) => void;
  sendData: (id: string, buf: Buffer) => void;
  endStream: (id: string) => void;
  register: (id: string, socket: Socket) => void;
  unregister: (id: string) => void;
}

/**
 * Open a raw TCP pipe to the terminal-server carrying a reconstructed
 * HTTP request head. Used for WebSocket upgrades (Socket.IO/PTY) — the
 * bytes after the head flow untouched in both directions.
 */
function handleStreamOpen(
  msg: { id: string; method: string; path: string; headers: Record<string, string> },
  terminalBase: string,
  cb: StreamCallbacks,
): void {
  const termUrl = new URL(terminalBase);
  const port = Number(termUrl.port || TERMINAL_PORT_DEFAULT);
  const host = termUrl.hostname;
  const headLines = [`${msg.method} ${msg.path} HTTP/1.1`, `Host: ${host}:${port}`];
  for (const [k, v] of Object.entries(msg.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headLines.push(`${k}: ${v}`);
  }
  headLines.push("", "");
  const head = Buffer.from(headLines.join("\r\n"), "utf-8");

  const socket: Socket = netConnect(port, host);
  cb.register(msg.id, socket);
  socket.on("data", (chunk: Buffer) => cb.sendData(msg.id, chunk));
  socket.on("error", () => {
    cb.reply({ type: "stream-error", id: msg.id, error: "terminal connect failed" });
    socket.destroy();
    cb.unregister(msg.id);
  });
  const finish = () => {
    cb.unregister(msg.id);
    cb.endStream(msg.id);
  };
  socket.on("close", finish);
  socket.on("end", finish);
  socket.once("connect", () => {
    cb.reply({ type: "stream-opened", id: msg.id });
    socket.write(head);
  });
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 300_000;
const RECONNECT_JITTER_RATIO = 0.25;

/**
 * Dial watchdog: undici's WebSocket can swallow the close event when the
 * dial itself is refused (TCP RST before the handshake) — the socket
 * errors, no close arrives, the reconnect wait below never resolves and
 * the process exits silently when the event loop drains (acceptance
 * finding, 2026-11-29 Step 5 caveat; reproduced 2026-11-30). If an
 * attempt neither closes nor authenticates within this window, the
 * attempt is force-ended so the standard backoff applies. Longer than
 * the relay's 15 s auth timeout so that close stays the normal path.
 */
const DIAL_WATCHDOG_MS = 20_000;

/**
 * Startup bound: until the agent has authenticated at least once,
 * connection failures retry on the standard backoff profile only for
 * this long; after that the agent exits with a clear status instead of
 * retrying forever (or, before the watchdog fix, exiting silently).
 * Once connected, mid-session drops keep the unbounded reconnect loop.
 */
const STARTUP_RETRY_WINDOW_MS = 600_000;

/** Bounded exponential backoff with ±25% jitter. `consecutiveFailures` is 1-based. */
function reconnectDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** exponent);
  const jitter = 1 - RECONNECT_JITTER_RATIO + Math.random() * RECONNECT_JITTER_RATIO * 2;
  return Math.max(250, Math.min(RECONNECT_MAX_MS, Math.floor(base * jitter)));
}

async function runAgent(cfg: AgentConfig): Promise<void> {
  const identity = getDeviceIdentity(cfg.keyRoot);
  const fingerprint = createHash("sha256")
    .update(`litt-local-device:${identity.publicKeyPem}`)
    .digest("hex");
  if (!cfg.enabled) {
    writeStatus(cfg.keyRoot, { state: "disabled", fingerprint, deviceName: cfg.deviceName, attempt: 0 });
    return;
  }

  const log = (msg: string) => {
    if (!cfg.quiet) console.log(msg);
  };
  const warn = (msg: string) => {
    if (!cfg.quiet) console.error(msg);
  };
  let failures = 0;
  let attempt = 0;
  let heartbeat: NodeJS.Timeout | null = null;
  const startedAt = Date.now();
  let everConnected = false;
  let dialWatchdog: NodeJS.Timeout | null = null;
  /** Ends the current attempt's wait-for-close; set per attempt below. */
  let finishAttempt: (() => void) | null = null;
  const clearDialWatchdog = () => {
    if (dialWatchdog) {
      clearTimeout(dialWatchdog);
      dialWatchdog = null;
    }
  };

  const status = (state: string) =>
    writeStatus(cfg.keyRoot, { state, fingerprint, deviceName: cfg.deviceName, attempt });

  // Graceful shutdown: on a direct signal (Ctrl+C, taskkill), close the
  // relay socket and any terminal streams, leave a terminal status, and
  // exit. Task-stop process-tree reaping is the runner's Job Object (see
  // bridge-agent/agent-runner.ps1); this covers signals that reach the
  // agent process itself.
  let activeWs: WebSocket | null = null;
  let activeStreams: Map<string, Socket> | null = null;
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (heartbeat) clearInterval(heartbeat);
    clearDialWatchdog();
    if (activeStreams) for (const s of activeStreams.values()) if (!s.destroyed) s.destroy();
    try { activeWs?.close(); } catch { /* already gone */ }
    status("stopped");
    log(`[bridge-agent] ${signal} received — shutting down`);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt += 1;
    status(attempt === 1 ? "connecting" : "reconnecting");
    const wsUrl = new URL(wsUrlForRelay(cfg.relayUrl));
    if (cfg.pairingCode) wsUrl.searchParams.set("code", cfg.pairingCode);
    if (cfg.deviceName) wsUrl.searchParams.set("name", cfg.deviceName);

    const ws = new WebSocket(wsUrl.toString());
    const streams = new Map<string, Socket>();
    activeWs = ws;
    activeStreams = streams;
    let authenticated = false;

    const send = (msg: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    const sendData = (id: string, buf: Buffer) => {
      send({ type: "stream-data", id, data: buf.toString("base64") });
    };
    const endStream = (id: string) => {
      const s = streams.get(id);
      streams.delete(id);
      if (s && !s.destroyed) s.destroy();
      send({ type: "stream-end", id });
    };

    ws.onmessage = (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      switch (msg.type) {
        case "challenge": {
          const nonce = String(msg.nonce ?? "");
          const signature = signDeviceNonce(cfg.keyRoot, nonce);
          send({
            type: "auth",
            publicKey: identity.publicKeyPem,
            name: cfg.deviceName,
            signature,
            pairingCode: cfg.pairingCode,
          });
          break;
        }
        case "ready": {
          authenticated = true;
          everConnected = true;
          clearDialWatchdog();
          failures = 0;
          status("connected");
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = setInterval(() => status("connected"), 30_000);
          heartbeat.unref?.();
          log(`[bridge-agent] connected to relay as ${msg.fingerprint}`);
          break;
        }
        case "auth-error": {
          warn(`[bridge-agent] auth rejected: ${msg.error}`);
          ws.close();
          break;
        }
        case "call": {
          const m = msg as { id: string; method: string; path: string; headers: Record<string, string>; body?: string };
          void handleCall(m, cfg.terminalBase).then(send);
          break;
        }
        case "stream-open": {
          const m = msg as { id: string; method: string; path: string; headers: Record<string, string> };
          handleStreamOpen(m, cfg.terminalBase, {
            reply: send,
            sendData,
            endStream,
            register: (id, socket) => streams.set(id, socket),
            unregister: (id) => streams.delete(id),
          });
          break;
        }
        case "stream-data": {
          const m = msg as { id: string; data: string };
          const s = streams.get(m.id);
          if (s && !s.destroyed) s.write(Buffer.from(m.data, "base64"));
          break;
        }
        case "stream-end": {
          const m = msg as { id: string };
          const s = streams.get(m.id);
          streams.delete(m.id);
          if (s && !s.destroyed) s.destroy();
          break;
        }
        case "ping": {
          send({ type: "pong" });
          break;
        }
        default:
          break;
      }
    };

    let closeCode = 0;
    ws.onclose = (ev) => {
      closeCode = ev.code;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      for (const s of streams.values()) if (!s.destroyed) s.destroy();
      streams.clear();
      status("reconnecting");
      if (!authenticated) {
        warn("[bridge-agent] disconnected before auth");
      } else {
        log("[bridge-agent] relay connection closed — reconnecting");
      }
    };
    ws.onerror = () => {
      warn("[bridge-agent] socket error");
      // A refused dial surfaces here with no following close (undici
      // swallows it) — give close a short grace, then end the attempt
      // so the backoff runs instead of the process draining silently.
      setTimeout(() => finishAttempt?.(), 2_000);
    };

    // Wait for close before reconnecting. The dial watchdog covers the
    // undici refusal case (error with no close): its ref'd timer keeps
    // the event loop alive mid-attempt, and it force-ends the attempt
    // if the socket neither closes nor authenticates in time.
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        finishAttempt = null;
        clearDialWatchdog();
        resolve();
      };
      finishAttempt = finish;
      const prevClose = ws.onclose;
      ws.onclose = (ev) => { prevClose?.call(ws, ev); finish(); };
      dialWatchdog = setTimeout(() => {
        dialWatchdog = null;
        try { ws.close(); } catch { /* already gone */ }
        // If even the forced close is swallowed, abandon the socket and
        // let the backoff below run — never hang on a dead attempt.
        setTimeout(finish, 1_000);
      }, DIAL_WATCHDOG_MS);
    });
    activeWs = null;
    activeStreams = null;

    // Relay refuses revoked devices with close code 4003 — stop retrying
    // instead of churning reconnect attempts against a dead credential.
    if (closeCode === 4003) {
      status("revoked");
      warn("[bridge-agent] device revoked by relay — stopping (re-pair in Studio to re-enable)");
      return;
    }

    // Startup bound: the relay has never accepted an auth since this
    // process started and the retry window has elapsed — stop with a
    // clear status rather than retrying forever. (The disabled gate and
    // the 4003 revoked stop above still exit immediately.)
    if (!everConnected && Date.now() - startedAt > STARTUP_RETRY_WINDOW_MS) {
      status("relay-unreachable");
      warn(`[bridge-agent] relay unreachable after ${Math.round(STARTUP_RETRY_WINDOW_MS / 1000)}s of startup retries — exiting (check the relay, then restart the task)`);
      return;
    }

    failures += 1;
    const delay = reconnectDelayMs(failures);
    log(`[bridge-agent] reconnecting in ${delay}ms (failure ${failures})`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

runAgent(parseArgs(process.argv.slice(2))).catch((err) => {
  console.error(`[bridge-agent] fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
