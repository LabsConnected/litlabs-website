/**
 * LiTT Cloud Bridge — authenticated reverse relay.
 *
 * Hosted Studio never touches a user's PC directly. The PC-side bridge
 * agent dials OUT to this relay over WSS; Studio reaches the device
 * through relay-routed calls. The relay is a dumb authenticated pipe:
 * it verifies device identity (Ed25519 proof of key possession) and
 * routes bytes — all workspace/file/exec authorization stays inside the
 * terminal-server, unchanged.
 *
 * Surfaces:
 *   WS   /agent                     device agent channel (auth + call/stream mux)
 *   POST /pairing-codes             issue short-lived pairing code (service auth)
 *   GET  /claims/:code              poll pairing claim (service auth)
 *   POST /device-authz              revoke/un-revoke a device fingerprint (service auth)
 *   GET  /devices/:fp/status        online/lastSeen (service auth)
 *   POST /call/:fp                  JSON request envelope → device → terminal-server (service auth)
 *   ANY  /d/:fp/*                    transparent HTTP+WS reverse proxy (end-to-end terminal JWT auth)
 *   GET  /health
 *
 * Env:
 *   BRIDGE_RELAY_PORT           listen port (default 4300)
 *   BRIDGE_RELAY_HOST           bind host (default 127.0.0.1; 0.0.0.0 behind TLS proxy in prod)
 *   BRIDGE_RELAY_SERVICE_KEY    shared secret for service-authenticated endpoints (min 32 chars)
 *   BRIDGE_RELAY_PUBLIC_URL     externally reachable base URL advertised to browsers, e.g. https://bridge.example.com
 *   BRIDGE_RELAY_DATABASE_URL   Postgres DSN for durable shared revocation state
 *                               (multi-instance safe). Falls back to
 *                               BRIDGE_RELAY_STATE_FILE (JSON), then memory.
 */

import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createRelayStore } from "./store";
import {
  AGENT_WS_PATH,
  CALL_BODY_LIMIT_BYTES,
  DEVICE_HTTP_PREFIX,
  PROTOCOL_VERSION,
  STREAM_BUFFER_LIMIT_BYTES,
  generatePairingCode,
  verifyAgentAuth,
  type AgentAuthMessage,
  type CallRequestMessage,
  type CallResponseMessage,
  type StreamControlMessage,
  type StreamDataMessage,
  type StreamOpenMessage,
} from "./protocol";

const PORT = Number(process.env.BRIDGE_RELAY_PORT ?? 4300);
const HOST = process.env.BRIDGE_RELAY_HOST ?? "127.0.0.1";
const SERVICE_KEY = process.env.BRIDGE_RELAY_SERVICE_KEY ?? "";
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const AUTH_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MAX_MS = 360_000;
const HEARTBEAT_INTERVAL_MS = 20_000;

interface DeviceConn {
  ws: WebSocket;
  fingerprint: string;
  name: string;
  publicKey: string;
  connectedAt: number;
  lastSeen: number;
  isAlive: boolean;
}

interface PendingAuth {
  nonce: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

interface PairingCode {
  codeHash: string;
  expiresAt: number;
}

interface Claim {
  fingerprint: string;
  publicKey: string;
  name: string;
  claimedAt: number;
}

interface PendingCall {
  fingerprint: string;
  resolve: (msg: CallResponseMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingStream {
  ws: WebSocket; // browser-facing socket
  device: DeviceConn;
}

const devices = new Map<string, DeviceConn>();
const pendingAuth = new Map<WebSocket, PendingAuth>();
const pairingCodes = new Map<string, PairingCode>(); // key: sha256(code)
const claims = new Map<string, Claim>(); // key: sha256(code)

/* Revocations are the one piece of relay state that must survive
   restarts AND multi-instance failover — a revoked device reconnecting
   to a fresh relay instance must still be rejected. Durable shared
   storage: Postgres when BRIDGE_RELAY_DATABASE_URL is set, otherwise a
   JSON state file (BRIDGE_RELAY_STATE_FILE), otherwise in-memory only. */
const stateStore = createRelayStore();

/* Revocation checks fail CLOSED: if the durable store is unreachable we
   cannot prove a device is un-revoked, so treat it as revoked rather
   than risk readmitting a killed device. */
async function isRevokedSafe(fingerprint: string): Promise<boolean> {
  try {
    return await stateStore.isRevoked(fingerprint);
  } catch {
    return true;
  }
}
const pendingCalls = new Map<string, PendingCall>();
const pendingStreams = new Map<string, PendingStream>();
const streamBuffers = new Map<string, number>();

function hashCode(code: string): string {
  // Codes are high-entropy random; a plain SHA-256 is sufficient — no
  // password KDF needed. Keeps codes out of logs/memory dumps readable.
  return createHash("sha256").update(`litt-pair:${code}`).digest("hex");
}

function serviceAuthorized(req: http.IncomingMessage): boolean {
  if (SERVICE_KEY.length < 32) return false; // fail closed when unconfigured
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(SERVICE_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req: http.IncomingMessage, limit = CALL_BODY_LIMIT_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sweepExpired(): void {
  const now = Date.now();
  for (const [ws, p] of pendingAuth) {
    if (p.expiresAt <= now) {
      clearTimeout(p.timer);
      pendingAuth.delete(ws);
      try { ws.close(4001, "auth timeout"); } catch { /* noop */ }
    }
  }
  for (const [hash, c] of pairingCodes) {
    if (c.expiresAt <= now) pairingCodes.delete(hash);
  }
}
setInterval(sweepExpired, 30_000).unref();

/* ---------------- device agent channel ---------------- */

const wss = new WebSocketServer({ noServer: true, maxPayload: CALL_BODY_LIMIT_BYTES + 1024 * 1024 });

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function handleAgentConnection(ws: WebSocket, req: http.IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://relay.local");
  const requestedName = (url.searchParams.get("name") ?? "").slice(0, 120);
  const pairingCode = (url.searchParams.get("code") ?? "").slice(0, 64) || undefined;

  const nonce = randomBytes(24).toString("base64url");
  const pending: PendingAuth = {
    nonce,
    expiresAt: Date.now() + AUTH_TIMEOUT_MS,
    timer: setTimeout(() => {
      pendingAuth.delete(ws);
      try { ws.close(4001, "auth timeout"); } catch { /* noop */ }
    }, AUTH_TIMEOUT_MS),
  };
  pendingAuth.set(ws, pending);
  send(ws, { type: "challenge", nonce, expiresInMs: AUTH_TIMEOUT_MS, protocol: PROTOCOL_VERSION });

  ws.on("message", async (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }

    const state = pendingAuth.get(ws);
    if (state) {
      // Still authenticating — only "auth" messages are accepted.
      if (msg.type !== "auth") return;
      const authMsg = msg as unknown as AgentAuthMessage;
      const result = verifyAgentAuth(authMsg, state.nonce);
      clearTimeout(state.timer);
      pendingAuth.delete(ws);
      if (!result.ok) {
        send(ws, { type: "auth-error", error: result.error });
        try { ws.close(4003, "auth failed"); } catch { /* noop */ }
        return;
      }
      const fingerprint = result.fingerprint;
      const name = (authMsg.name || requestedName || "local-pc").slice(0, 120);

      // Pairing code → claim record for Studio to pick up. Codes are
      // single-use and expire; an invalid code does NOT block auth —
      // the device is still cryptographically proven, it just won't be
      // claimable (Studio pairing flow requires the code path anyway).
      let claimRecorded = false;
      const codeParam = authMsg.pairingCode ?? pairingCode;
      if (codeParam) {
        const hash = hashCode(codeParam);
        const pc = pairingCodes.get(hash);
        if (pc && pc.expiresAt > Date.now()) {
          pairingCodes.delete(hash);
          claims.set(hash, {
            fingerprint,
            publicKey: authMsg.publicKey,
            name,
            claimedAt: Date.now(),
          });
          claimRecorded = true;
        }
      }
      void claimRecorded;

      if (await isRevokedSafe(fingerprint)) {
        send(ws, { type: "auth-error", error: "DEVICE_REVOKED" });
        try { ws.close(4003, "device revoked"); } catch { /* noop */ }
        return;
      }

      // One live connection per fingerprint — a reconnect replaces the
      // stale socket (laptop sleep, network flap, agent restart).
      const prev = devices.get(fingerprint);
      if (prev && prev.ws !== ws) {
        try { prev.ws.close(4000, "replaced by new connection"); } catch { /* noop */ }
      }
      const conn: DeviceConn = {
        ws,
        fingerprint,
        name,
        publicKey: authMsg.publicKey,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        isAlive: true,
      };
      devices.set(fingerprint, conn);
      send(ws, { type: "ready", fingerprint, name });
      return;
    }

    // Authenticated device channel.
    const device = [...devices.values()].find((d) => d.ws === ws);
    if (!device) return;
    device.lastSeen = Date.now();

    switch (msg.type) {
      case "call-res": {
        const res = msg as unknown as CallResponseMessage;
        const pending = pendingCalls.get(res.id);
        if (pending) {
          pendingCalls.delete(res.id);
          clearTimeout(pending.timer);
          pending.resolve(res);
        }
        break;
      }
      case "stream-opened":
      case "stream-error":
      case "stream-end": {
        const ctrl = msg as unknown as StreamControlMessage;
        const stream = pendingStreams.get(ctrl.id);
        if (!stream) break;
        if (ctrl.type === "stream-error" || ctrl.type === "stream-end") {
          pendingStreams.delete(ctrl.id);
          streamBuffers.delete(ctrl.id);
          try { stream.ws.close(ctrl.type === "stream-error" ? 1011 : 1000, ctrl.error ?? ""); } catch { /* noop */ }
        }
        break;
      }
      case "stream-data": {
        const data = msg as unknown as StreamDataMessage;
        const stream = pendingStreams.get(data.id);
        if (!stream) break;
        const buf = streamBuffers.get(data.id) ?? 0;
        const size = Buffer.from(data.data, "base64").length;
        if (buf + size > STREAM_BUFFER_LIMIT_BYTES) {
          pendingStreams.delete(data.id);
          streamBuffers.delete(data.id);
          try { stream.ws.close(1009, "stream buffer limit"); } catch { /* noop */ }
          break;
        }
        streamBuffers.set(data.id, buf + size);
        if (stream.ws.readyState === WebSocket.OPEN) {
          stream.ws.send(Buffer.from(data.data, "base64"));
        }
        break;
      }
      case "pong":
        device.isAlive = true;
        break;
      default:
        break;
    }
  });

  ws.on("close", () => {
    pendingAuth.delete(ws);
    let closedFingerprint: string | null = null;
    for (const [fp, d] of devices) {
      if (d.ws === ws) {
        devices.delete(fp);
        closedFingerprint = fp;
      }
    }
    if (closedFingerprint) {
      // Fail calls and streams bound to the dropped device so callers
      // get DEVICE_OFFLINE instead of hanging until timeout.
      const offline = Object.assign(new Error("DEVICE_OFFLINE"), { code: "DEVICE_OFFLINE" });
      for (const [id, call] of pendingCalls) {
        if (call.fingerprint === closedFingerprint) {
          pendingCalls.delete(id);
          clearTimeout(call.timer);
          call.reject(offline);
        }
      }
      for (const [id, stream] of pendingStreams) {
        if (stream.device.fingerprint === closedFingerprint) {
          pendingStreams.delete(id);
          streamBuffers.delete(id);
          try { stream.ws.close(1011, "device disconnected"); } catch { /* noop */ }
        }
      }
    }
  });

  ws.on("pong", () => {
    const device = [...devices.values()].find((d) => d.ws === ws);
    if (device) device.isAlive = true;
  });
}

/* ---------------- call routing ---------------- */

function callDevice(
  fingerprint: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const device = devices.get(fingerprint);
    if (!device || device.ws.readyState !== WebSocket.OPEN) {
      reject(Object.assign(new Error("DEVICE_OFFLINE"), { code: "DEVICE_OFFLINE" }));
      return;
    }
    const id = randomBytes(12).toString("hex");
    const msg: CallRequestMessage = {
      type: "call",
      id,
      method,
      path,
      headers,
      body: body ? body.toString("base64") : undefined,
    };
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      reject(Object.assign(new Error("DEVICE_CALL_TIMEOUT"), { code: "DEVICE_CALL_TIMEOUT" }));
    }, Math.min(timeoutMs, CALL_TIMEOUT_MAX_MS));
    pendingCalls.set(id, {
      fingerprint,
      timer,
      resolve: (res) => {
        resolve({
          status: res.status,
          headers: res.headers ?? {},
          body: Buffer.from(res.body ?? "", "base64"),
        });
      },
      reject,
    });
    send(device.ws, msg);
  });
}

function deviceOnline(fingerprint: string): boolean {
  const d = devices.get(fingerprint);
  return !!d && d.ws.readyState === WebSocket.OPEN;
}

/* ---------------- HTTP server ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://relay.local");
  const path = url.pathname;

  try {
    if (req.method === "GET" && path === "/health") {
      return json(res, 200, { ok: true, devices: devices.size, protocol: PROTOCOL_VERSION });
    }

    // Device HTTP reverse proxy: /d/<fp>/<terminal path>
    if (path.startsWith(DEVICE_HTTP_PREFIX)) {
      const rest = path.slice(DEVICE_HTTP_PREFIX.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) return json(res, 404, { error: "missing fingerprint" });
      const fingerprint = rest.slice(0, slash);
      const termPath = `/${rest.slice(slash + 1)}${url.search}`;
      if (await isRevokedSafe(fingerprint)) {
        return json(res, 403, { error: "DEVICE_REVOKED", code: "DEVICE_REVOKED" });
      }
      if (!deviceOnline(fingerprint)) {
        return json(res, 503, { error: "DEVICE_OFFLINE", code: "DEVICE_OFFLINE" });
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      const body = ["GET", "HEAD"].includes(req.method ?? "") ? undefined : await readBody(req);
      const out = await callDevice(fingerprint, req.method ?? "GET", termPath, headers, body);
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(out.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase()) && k.toLowerCase() !== "content-length") {
          outHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      }
      res.writeHead(out.status, outHeaders);
      res.end(out.body);
      return;
    }

    // Service-authenticated endpoints.
    if (!serviceAuthorized(req)) {
      return json(res, 401, { error: "unauthorized" });
    }

    if (req.method === "POST" && path === "/pairing-codes") {
      const code = generatePairingCode();
      const hash = hashCode(code);
      const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
      pairingCodes.set(hash, { codeHash: hash, expiresAt });
      return json(res, 200, { code, expiresAt: new Date(expiresAt).toISOString() });
    }

    const claimMatch = path.match(/^\/claims\/([A-Za-z0-9]+)$/);
    if (req.method === "GET" && claimMatch) {
      const hash = hashCode(claimMatch[1]);
      const claim = claims.get(hash);
      if (!claim) {
        // Still pending or expired/consumed — indistinguishable to the
        // caller; Studio polls until claimed or gives up.
        return json(res, 404, { error: "no claim" });
      }
      // Single-read: the first successful poll consumes the claim so a
      // second Studio session can never re-register the same device.
      claims.delete(hash);
      return json(res, 200, {
        status: "claimed",
        fingerprint: claim.fingerprint,
        publicKey: claim.publicKey,
        name: claim.name,
        claimedAt: new Date(claim.claimedAt).toISOString(),
      });
    }

    if (req.method === "POST" && path === "/device-authz") {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf-8") || "{}") as {
        fingerprint?: string;
        revoked?: boolean;
      };
      if (!body.fingerprint || typeof body.revoked !== "boolean") {
        return json(res, 400, { error: "fingerprint and revoked required" });
      }
      if (!/^[0-9a-f]{64}$/.test(body.fingerprint)) {
        return json(res, 400, { error: "invalid fingerprint" });
      }
      // Durable shared store first — if the write fails we cannot prove
      // the revocation persisted, so report failure and keep the device
      // connected rather than silently dropping enforcement.
      try {
        await stateStore.setRevoked(body.fingerprint, body.revoked);
      } catch {
        return json(res, 503, { error: "revocation store unavailable", code: "STORE_UNAVAILABLE" });
      }
      if (body.revoked) {
        const d = devices.get(body.fingerprint);
        if (d) {
          try { d.ws.close(4003, "device revoked"); } catch { /* noop */ }
          devices.delete(body.fingerprint);
        }
      }
      return json(res, 200, { ok: true, revoked: body.revoked });
    }

    const statusMatch = path.match(/^\/devices\/([0-9a-f]{64})\/status$/);
    if (req.method === "GET" && statusMatch) {
      const fp = statusMatch[1];
      const d = devices.get(fp);
      return json(res, 200, {
        fingerprint: fp,
        online: deviceOnline(fp),
        revoked: await isRevokedSafe(fp),
        name: d?.name ?? null,
        lastSeen: d ? new Date(d.lastSeen).toISOString() : null,
        connectedAt: d ? new Date(d.connectedAt).toISOString() : null,
      });
    }

    const callMatch = path.match(/^\/call\/([0-9a-f]{64})$/);
    if (req.method === "POST" && callMatch) {
      const fingerprint = callMatch[1];
      const body = JSON.parse((await readBody(req)).toString("utf-8") || "{}") as {
        method?: string;
        path?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
      };
      if (!body.path || !body.method) return json(res, 400, { error: "method and path required" });
      if (!body.path.startsWith("/")) return json(res, 400, { error: "path must start with /" });
      if (await isRevokedSafe(fingerprint)) {
        return json(res, 403, { error: "DEVICE_REVOKED", code: "DEVICE_REVOKED" });
      }
      try {
        const out = await callDevice(
          fingerprint,
          body.method,
          body.path,
          body.headers ?? {},
          body.body ? Buffer.from(body.body, "base64") : undefined,
          body.timeoutMs ?? CALL_TIMEOUT_MS,
        );
        return json(res, 200, {
          status: out.status,
          headers: out.headers,
          body: out.body.toString("base64"),
        });
      } catch (err) {
        const code = (err as { code?: string }).code ?? "RELAY_ERROR";
        const status = code === "DEVICE_OFFLINE" ? 503 : code === "DEVICE_CALL_TIMEOUT" ? 504 : 502;
        return json(res, status, { error: code, code });
      }
    }

    return json(res, 404, { error: "not found" });
  } catch (err) {
    return json(res, 500, { error: err instanceof Error ? err.message : "relay error" });
  }
});

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
]);

/* ---------------- WS bridging for /d/ streams ---------------- */

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://relay.local");
  if (url.pathname === AGENT_WS_PATH) {
    wss.handleUpgrade(req, socket, head, (ws) => handleAgentConnection(ws, req));
    return;
  }
  if (url.pathname.startsWith(DEVICE_HTTP_PREFIX)) {
    const rest = url.pathname.slice(DEVICE_HTTP_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) { socket.destroy(); return; }
    const fingerprint = rest.slice(0, slash);
    // Revocation is checked against the durable store on every upgrade —
    // a device revoked on another relay instance is still refused here.
    void isRevokedSafe(fingerprint).then((revoked) => {
      if (revoked) {
        socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"error\":\"DEVICE_REVOKED\"}");
        socket.destroy();
        return;
      }
      const device = devices.get(fingerprint);
      if (!device || device.ws.readyState !== WebSocket.OPEN) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n\r\n{\"error\":\"DEVICE_OFFLINE\"}");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
      const streamId = randomBytes(12).toString("hex");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      const termPath = `/${rest.slice(slash + 1)}${url.search}`;
      pendingStreams.set(streamId, { ws, device });
      streamBuffers.set(streamId, 0);
      send(device.ws, { type: "stream-open", id: streamId, method: "GET", path: termPath, headers } satisfies StreamOpenMessage);

      ws.on("message", (data, isBinary) => {
        const buf = isBinary ? (data as Buffer) : Buffer.from(String(data), "utf-8");
        const cur = streamBuffers.get(streamId) ?? 0;
        if (cur + buf.length > STREAM_BUFFER_LIMIT_BYTES) {
          ws.close(1009, "stream buffer limit");
          return;
        }
        streamBuffers.set(streamId, cur + buf.length);
        send(device.ws, { type: "stream-data", id: streamId, data: buf.toString("base64") } satisfies StreamDataMessage);
      });
      ws.on("close", () => {
        pendingStreams.delete(streamId);
        streamBuffers.delete(streamId);
        send(device.ws, { type: "stream-end", id: streamId } satisfies StreamControlMessage);
      });
      ws.on("error", () => ws.close());
      });
    });
    return;
  }
  socket.destroy();
});

// Heartbeat: ping devices, terminate silent sockets.
setInterval(() => {
  for (const d of devices.values()) {
    if (!d.isAlive) {
      try { d.ws.terminate(); } catch { /* noop */ }
      devices.delete(d.fingerprint);
      continue;
    }
    d.isAlive = false;
    try { d.ws.ping(); } catch { /* noop */ }
  }
}, HEARTBEAT_INTERVAL_MS).unref();

server.listen(PORT, HOST, () => {
  console.log(`[bridge-relay] listening on http://${HOST}:${PORT} (public: ${process.env.BRIDGE_RELAY_PUBLIC_URL ?? "unset"})`);
  if (SERVICE_KEY.length < 32) {
    console.warn("[bridge-relay] WARNING: BRIDGE_RELAY_SERVICE_KEY missing/short — service endpoints fail closed");
  }
});

export { server, devices, pairingCodes, claims, stateStore, callDevice, deviceOnline };
