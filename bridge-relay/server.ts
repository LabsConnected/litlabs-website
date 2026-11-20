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
 *   BRIDGE_RELAY_DATABASE_URL   Postgres DSN for durable shared state
 *                               (revocations, pairing, presence).
 *                               REQUIRED for multi-instance deploys;
 *                               falls back to BRIDGE_RELAY_STATE_FILE
 *                               (JSON, single instance), then memory.
 *   BRIDGE_RELAY_INSTANCE_ID    stable id for this instance (default host:port)
 *   BRIDGE_RELAY_INSTANCE_URL   base URL siblings use to reach this
 *                               instance for forwarded calls (default
 *                               http://HOST:PORT — set explicitly when
 *                               instances are reachable under another
 *                               address, e.g. http://relay-a:4300)
 *
 * Multi-instance routing: live agent sockets are instance-affine, but
 * revocation/pairing/presence live in the shared store. When a request
 * arrives for a device connected to a sibling instance, the relay
 * forwards it over the authenticated service channel (hop-limited) —
 * no device-aware LB stickiness required.
 */

import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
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
const INSTANCE_ID = process.env.BRIDGE_RELAY_INSTANCE_ID ?? `${HOST}:${PORT}`;
const INSTANCE_URL = (
  process.env.BRIDGE_RELAY_INSTANCE_URL ?? `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`
).replace(/\/+$/, "");
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const AUTH_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MAX_MS = 360_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const PRESENCE_TTL_MS = 45_000;
const FORWARD_HOP_HEADER = "x-bridge-relay-hop";
const FORWARD_MAX_HOPS = 2;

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
      // The consume is atomic in the shared store, so the same code
      // cannot be claimed twice even across instances.
      const codeParam = authMsg.pairingCode ?? pairingCode;
      if (codeParam) {
        try {
          await stateStore.consumePairingCode(
            hashCode(codeParam),
            { fingerprint, publicKey: authMsg.publicKey, name },
            Date.now(),
          );
        } catch {
          // Store hiccup must not block a proven device — it simply
          // won't be claimable via Studio.
        }
      }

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
      // Publish ownership so sibling instances can forward calls for
      // this device. Best-effort: presence loss degrades to
      // DEVICE_OFFLINE on other instances, never to misrouting.
      void stateStore
        .registerPresence(fingerprint, INSTANCE_ID, INSTANCE_URL, Date.now())
        .catch(() => {});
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
      // Scoped to THIS instance — if the device reconnected elsewhere,
      // its new owner's presence row must survive our cleanup.
      void stateStore.clearPresence(closedFingerprint, INSTANCE_ID).catch(() => {});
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

/* ---------------- inter-instance forwarding ----------------
   Live agent sockets are instance-affine, but the presence directory
   in the shared store tells every instance which sibling owns a
   device. Requests for a remote device are forwarded over the
   service-authenticated channel — the receiving instance re-checks
   revocation and routes to its local socket. Hop-limited so stale
   presence can never loop. */

function requestHops(req: http.IncomingMessage): number {
  const raw = req.headers[FORWARD_HOP_HEADER];
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function resolveForwardTarget(
  fingerprint: string,
  hops: number,
): Promise<{ instanceUrl: string } | null> {
  if (!stateStore.clustered || hops >= FORWARD_MAX_HOPS) return null;
  if (deviceOnline(fingerprint)) return null; // local socket wins
  try {
    const owner = await stateStore.findOwner(fingerprint, PRESENCE_TTL_MS, Date.now());
    if (!owner || owner.instanceId === INSTANCE_ID) return null;
    return { instanceUrl: owner.instanceUrl };
  } catch {
    return null; // presence lookup failure → DEVICE_OFFLINE, fail safe
  }
}

/** Forward a service-authenticated /call envelope to the owning instance. */
async function forwardCall(
  target: { instanceUrl: string },
  fingerprint: string,
  hops: number,
  rawBody: Buffer,
): Promise<{ status: number; body: Buffer } | null> {
  try {
    const res = await fetch(`${target.instanceUrl}/call/${fingerprint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SERVICE_KEY}`,
        "content-type": "application/json",
        [FORWARD_HOP_HEADER]: String(hops + 1),
      },
      body: new Uint8Array(rawBody),
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  } catch {
    return null;
  }
}

/** Forward a raw /d/ HTTP request to the owning instance (end-to-end
 *  terminal JWT auth is preserved — headers pass through untouched). */
function forwardDeviceHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: { instanceUrl: string },
  hops: number,
  fingerprint: string,
  termPath: string,
): void {
  const up = http.request(
    `${target.instanceUrl}/d/${fingerprint}${termPath}`,
    {
      method: req.method,
      headers: {
        ...req.headers,
        host: new URL(target.instanceUrl).host,
        [FORWARD_HOP_HEADER]: String(hops + 1),
      },
    },
    (upRes) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (typeof v === "string" && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      res.writeHead(upRes.statusCode ?? 502, headers);
      upRes.pipe(res);
    },
  );
  up.on("error", () => {
    if (!res.headersSent) json(res, 503, { error: "DEVICE_OFFLINE", code: "DEVICE_OFFLINE" });
    else res.destroy();
  });
  req.pipe(up);
}

/** Forward a /d/ WebSocket stream to the owning instance. The client
 *  socket is upgraded locally first (proper WS framing), then bridged
 *  message-for-message to an upstream WS on the owner instance. */
function bridgeDeviceWs(
  client: WebSocket,
  target: { instanceUrl: string },
  hops: number,
  fingerprint: string,
  termPath: string,
  reqHeaders: http.IncomingHttpHeaders,
): void {
  const u = new URL(target.instanceUrl);
  const wsScheme = u.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsScheme}//${u.host}/d/${fingerprint}${termPath}`;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(reqHeaders)) {
    const lk = k.toLowerCase();
    // The upstream WS client generates its own handshake headers —
    // forwarding the client's sec-websocket-* values corrupts it.
    if (lk.startsWith("sec-websocket-") || HOP_BY_HOP.has(lk)) continue;
    if (typeof v === "string") headers[k] = v;
  }
  headers[FORWARD_HOP_HEADER] = String(hops + 1);
  const up = new WebSocket(wsUrl, { headers });

  // Client frames may arrive while the upstream handshake is still in
  // flight — buffer them and flush on open so nothing is lost.
  const pending: { data: RawData; isBinary: boolean }[] = [];
  let upstreamOpen = false;
  client.on("message", (data, isBinary) => {
    if (upstreamOpen && up.readyState === WebSocket.OPEN) {
      up.send(data, { binary: isBinary });
    } else {
      pending.push({ data, isBinary });
    }
  });

  const closeBoth = () => {
    try { client.close(); } catch { /* noop */ }
    try { up.close(); } catch { /* noop */ }
  };
  up.on("open", () => {
    upstreamOpen = true;
    for (const m of pending.splice(0)) up.send(m.data, { binary: m.isBinary });
    up.on("message", (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    client.on("close", () => up.close());
    client.on("error", () => up.close());
    up.on("close", () => client.close());
    up.on("error", () => client.close());
  });
  up.on("unexpected-response", (_req, res) => {
    res.resume();
    try { client.close(1011, "DEVICE_OFFLINE"); } catch { /* noop */ }
  });
  up.on("error", () => {
    try { client.close(1011, "relay forwarding failed"); } catch { /* noop */ }
  });
  client.on("close", closeBoth);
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
      const hops = requestHops(req);
      if (!deviceOnline(fingerprint)) {
        const target = await resolveForwardTarget(fingerprint, hops);
        if (target) {
          return forwardDeviceHttp(req, res, target, hops, fingerprint, termPath);
        }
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
      const expiresAtMs = Date.now() + PAIRING_CODE_TTL_MS;
      try {
        await stateStore.createPairingCode(hash, expiresAtMs);
      } catch {
        return json(res, 503, { error: "pairing store unavailable", code: "STORE_UNAVAILABLE" });
      }
      return json(res, 200, { code, expiresAt: new Date(expiresAtMs).toISOString() });
    }

    const claimMatch = path.match(/^\/claims\/([A-Za-z0-9]+)$/);
    if (req.method === "GET" && claimMatch) {
      const hash = hashCode(claimMatch[1]);
      let claim;
      try {
        claim = await stateStore.takeClaim(hash);
      } catch {
        return json(res, 503, { error: "claim store unavailable", code: "STORE_UNAVAILABLE" });
      }
      if (!claim) {
        // Still pending or expired/consumed — indistinguishable to the
        // caller; Studio polls until claimed or gives up.
        return json(res, 404, { error: "no claim" });
      }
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
        // Drop presence on EVERY instance so status reports offline
        // cluster-wide. The owning instance also kills the socket on
        // its next heartbeat revocation check (~20s).
        await stateStore.clearPresence(body.fingerprint).catch(() => {});
      }
      return json(res, 200, { ok: true, revoked: body.revoked });
    }

    const statusMatch = path.match(/^\/devices\/([0-9a-f]{64})\/status$/);
    if (req.method === "GET" && statusMatch) {
      const fp = statusMatch[1];
      const d = devices.get(fp);
      // Online = local socket OR a fresh presence registration on a
      // sibling instance (the device is reachable via forwarding).
      let online = deviceOnline(fp);
      let remoteOwner = false;
      if (!online && stateStore.clustered) {
        try {
          const owner = await stateStore.findOwner(fp, PRESENCE_TTL_MS, Date.now());
          remoteOwner = !!owner && owner.instanceId !== INSTANCE_ID;
          online = remoteOwner;
        } catch {
          online = false;
        }
      }
      return json(res, 200, {
        fingerprint: fp,
        online,
        revoked: await isRevokedSafe(fp),
        name: d?.name ?? null,
        lastSeen: d ? new Date(d.lastSeen).toISOString() : null,
        connectedAt: d ? new Date(d.connectedAt).toISOString() : null,
        instance: d ? INSTANCE_ID : remoteOwner ? "remote" : null,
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
      const hops = requestHops(req);
      // Local socket first; otherwise forward to the instance that owns
      // the device (presence directory). The owner re-validates the
      // service key and re-checks revocation.
      if (!deviceOnline(fingerprint)) {
        const target = await resolveForwardTarget(fingerprint, hops);
        if (target) {
          const forwarded = await forwardCall(
            target, fingerprint, hops, Buffer.from(JSON.stringify(body)),
          );
          if (forwarded) {
            return json(res, forwarded.status, JSON.parse(forwarded.body.toString("utf-8") || "{}"));
          }
          return json(res, 503, { error: "DEVICE_OFFLINE", code: "DEVICE_OFFLINE" });
        }
        return json(res, 503, { error: "DEVICE_OFFLINE", code: "DEVICE_OFFLINE" });
      }
      try {
        const out = await callDevice(
          fingerprint,
          body.method ?? "",
          body.path ?? "",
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
    void isRevokedSafe(fingerprint).then(async (revoked) => {
      if (revoked) {
        socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"error\":\"DEVICE_REVOKED\"}");
        socket.destroy();
        return;
      }
      const hops = requestHops(req);
      const device = devices.get(fingerprint);
      if (!device || device.ws.readyState !== WebSocket.OPEN) {
        // Device may live on a sibling instance — upgrade locally, then
        // bridge to the owner over the service channel.
        const target = await resolveForwardTarget(fingerprint, hops);
        if (target) {
          const termPath = `/${rest.slice(slash + 1)}${url.search}`;
          wss.handleUpgrade(req, socket, head, (clientWs) =>
            bridgeDeviceWs(clientWs, target, hops, fingerprint, termPath, req.headers),
          );
          return;
        }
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

// Heartbeat: ping devices, terminate silent sockets, refresh shared
// presence, and enforce revocations written by ANY instance — a device
// revoked via a sibling is killed here within one interval.
setInterval(() => {
  const now = Date.now();
  for (const d of devices.values()) {
    void (async () => {
      if (await isRevokedSafe(d.fingerprint)) {
        devices.delete(d.fingerprint);
        void stateStore.clearPresence(d.fingerprint).catch(() => {});
        try { d.ws.close(4003, "device revoked"); } catch { /* noop */ }
        return;
      }
      void stateStore.heartbeatPresence(d.fingerprint, INSTANCE_ID, now).catch(() => {});
    })();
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

export { server, devices, stateStore, callDevice, deviceOnline };
