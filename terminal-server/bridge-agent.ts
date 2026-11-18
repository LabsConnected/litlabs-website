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
import { getDeviceIdentity, signDeviceNonce } from "./device-identity";

const TERMINAL_PORT_DEFAULT = 4001;

interface AgentConfig {
  relayUrl: string;
  pairingCode?: string;
  deviceName: string;
  terminalBase: string;
  keyRoot: string;
}

function parseArgs(argv: string[]): AgentConfig {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const relayUrl = get("--relay") ?? process.env.BRIDGE_RELAY_URL ?? "";
  if (!relayUrl) throw new Error("--relay <ws(s)://host> is required (or BRIDGE_RELAY_URL)");
  const terminalBase = (get("--terminal") ?? process.env.BRIDGE_TERMINAL_URL ?? "http://127.0.0.1:4001").replace(/\/+$/, "");
  const keyRoot = get("--key-root") ?? process.env.BRIDGE_KEY_ROOT ?? process.cwd();
  return {
    relayUrl,
    pairingCode: get("--code") ?? process.env.BRIDGE_PAIRING_CODE,
    deviceName: get("--name") ?? process.env.BRIDGE_DEVICE_NAME ?? "local-pc",
    terminalBase,
    keyRoot,
  };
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

async function runAgent(cfg: AgentConfig): Promise<void> {
  const identity = getDeviceIdentity(cfg.keyRoot);
  let backoff = 1_000;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const wsUrl = new URL(wsUrlForRelay(cfg.relayUrl));
    if (cfg.pairingCode) wsUrl.searchParams.set("code", cfg.pairingCode);
    if (cfg.deviceName) wsUrl.searchParams.set("name", cfg.deviceName);

    const ws = new WebSocket(wsUrl.toString());
    const streams = new Map<string, Socket>();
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
          backoff = 1_000;
          console.log(`[bridge-agent] connected to relay as ${msg.fingerprint}`);
          break;
        }
        case "auth-error": {
          console.error(`[bridge-agent] auth rejected: ${msg.error}`);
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

    ws.onclose = () => {
      for (const s of streams.values()) if (!s.destroyed) s.destroy();
      streams.clear();
      if (!authenticated) {
        console.error("[bridge-agent] disconnected before auth");
      } else {
        console.log("[bridge-agent] relay connection closed — reconnecting");
      }
    };
    ws.onerror = () => {
      console.error("[bridge-agent] socket error");
    };

    // Wait for close before reconnecting.
    await new Promise<void>((resolve) => {
      const prevClose = ws.onclose;
      ws.onclose = (ev) => { prevClose?.call(ws, ev); resolve(); };
      ws.onerror = () => resolve();
    });

    console.log(`[bridge-agent] reconnecting in ${backoff}ms`);
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 30_000);
  }
}

runAgent(parseArgs(process.argv.slice(2))).catch((err) => {
  console.error(`[bridge-agent] fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
