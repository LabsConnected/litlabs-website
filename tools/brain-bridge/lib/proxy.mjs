/**
 * LiTT Brain Bridge — local security proxy.
 *
 * Railway n8n → Cloudflare Access → Cloudflare Tunnel → this proxy → Ollama.
 *
 * The proxy is the only thing cloudflared may point at. It exposes exactly:
 *   GET  /api/tags
 *   POST /api/chat
 *   POST /api/generate
 * and nothing else. Both auth layers are mandatory, the model is allowlisted,
 * inference concurrency is one with a bounded queue, and logs never contain
 * prompts, bodies or credentials.
 */

import http from "node:http";
import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { evaluateRequest, validateInferenceBody } from "./policy.mjs";
import { AccessUnavailable, createAccessVerifier, secretMatches } from "./auth.mjs";
import {
  CircuitBreaker,
  ConcurrencyGate,
  DuplicateDetector,
  QueueFullError,
  QueueTimeoutError,
  RateLimiter,
  ReplayGuard,
} from "./gate.mjs";
import { createLogger } from "./redact.mjs";

const SECRET_HEADER = "x-litt-bridge-secret";
const ACCESS_HEADER = "cf-access-jwt-assertion";

function headerOf(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function clientIdentity(req) {
  const ip = headerOf(req, "cf-connecting-ip") || req.socket.remoteAddress || "unknown";
  const tokenId = headerOf(req, "cf-access-client-id") || "no-token";
  return `${ip}|${tokenId}`;
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    // Drain up to this hard cap so an oversized-but-plausible body still gets a
    // clean 413 instead of a reset socket. Anything beyond it is cut off.
    const drainCap = Math.max(maxBytes * 8, 16 * 1024 * 1024);
    const chunks = [];
    let total = 0;
    let overflowed = false;
    let settled = false;
    const fail = (code) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(code), { code }));
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > drainCap) {
        fail("body_too_large");
        req.destroy();
        return;
      }
      if (total > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (overflowed) {
        fail("body_too_large");
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", () => fail("body_read_error"));
    req.on("aborted", () => fail("client_cancelled"));
  });
}

function isConnectionRefused(error) {
  if (!error) return false;
  const code = error.code || error.cause?.code;
  return code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH";
}

/**
 * @param {object} config  from loadConfig()
 * @param {object} [deps]  injectable for tests (fetchImpl, now, log, verifyAccess)
 */
export function createBridgeServer(config, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? createLogger({ secrets: [config.secret] });
  const verifyAccess =
    deps.verifyAccess ??
    createAccessVerifier({
      teamDomain: config.accessTeamDomain,
      aud: config.accessAud,
      certsUrl: config.accessCertsUrl,
      fetchImpl,
      now,
    });

  const gate = new ConcurrencyGate({
    maxConcurrent: config.maxConcurrentInference ?? 1,
    maxQueue: config.maxQueue,
    queueWaitMs: config.queueWaitMs,
    now,
  });
  const limiter = new RateLimiter({
    limit: config.rateLimitPerMinute,
    windowMs: 60000,
    now,
  });
  const breaker = new CircuitBreaker({
    failureThreshold: config.circuitFailureThreshold,
    cooldownMs: config.circuitCooldownMs,
    now,
  });
  const duplicates = new DuplicateDetector({ windowMs: config.duplicateWindowMs, now });
  const replays = new ReplayGuard({ now });

  const startedAt = now();
  const counters = { requests: 0, inference: 0, errors: 0, cancelled: 0, last_request_at: null, last_error: null };
  const writeHealth = () => {
    if (!config.healthFile) return;
    const snapshot = {
      service: "brain-bridge",
      version: 1,
      pid: process.pid,
      status: breaker.status.state === "open" ? "degraded" : "operational",
      host: config.bindHost,
      port: config.bindPort,
      upstream: config.upstream,
      models: config.allowedModels,
      access_team: config.accessTeamDomain,
      started_at: new Date(startedAt).toISOString(),
      checked_at: new Date(now()).toISOString(),
      uptime_s: Math.round((now() - startedAt) / 1000),
      requests: counters.requests,
      inference_requests: counters.inference,
      errors: counters.errors,
      cancelled: counters.cancelled,
      last_request_at: counters.last_request_at,
      last_error: counters.last_error,
      active_inference: gate.stats.active,
      queued: gate.stats.queued,
      circuit: breaker.status,
      max_concurrent_inference: config.maxConcurrentInference ?? 1,
    };
    try {
      const temp = `${config.healthFile}.tmp`;
      writeFileSync(temp, JSON.stringify(snapshot, null, 2));
      renameSync(temp, config.healthFile);
    } catch {
      // A missing health directory must never take the bridge down.
    }
  };
  writeHealth();
  const heartbeat = setInterval(writeHealth, config.heartbeatMs ?? 30000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  const server = http.createServer(async (req, res) => {
    const started = now();
    const method = String(req.method || "").toUpperCase();
    const path = String(req.url || "/").split("?")[0];
    const client = clientIdentity(req);
    const base = { ts: new Date(started).toISOString(), event: "bridge_request", method, path, client };

    let finished = false;
    const finish = (status, extra = {}) => {
      if (finished) return;
      finished = true;
      counters.requests += 1;
      counters.last_request_at = new Date(now()).toISOString();
      if (method === "POST") counters.inference += 1;
      if (status >= 500) {
        counters.errors += 1;
        counters.last_error = extra.reason ?? `http_${status}`;
      }
      if (status === 499 || extra.reason === "client_cancelled") counters.cancelled += 1;
      writeHealth();
      log({ ...base, status, ms: now() - started, ...extra });
    };

    const route = evaluateRequest(method, req.url || "/");
    if (!route.ok) {
      finish(route.status, { reason: route.reason });
      return sendJson(res, route.status, { error: route.reason });
    }

    const limited = limiter.take(client);
    if (!limited.ok) {
      finish(429, { reason: "rate_limited" });
      res.setHeader("retry-after", String(limited.retryAfterSec));
      return sendJson(res, 429, { error: "rate_limited" });
    }

    // Layer 1: shared secret (constant-time). Same response for any failure.
    if (!secretMatches(headerOf(req, SECRET_HEADER), config.secret)) {
      finish(401, { reason: "secret_invalid" });
      return sendJson(res, 401, { error: "unauthorized" });
    }

    // Layer 2: Cloudflare Access assertion.
    const assertion = headerOf(req, ACCESS_HEADER);
    try {
      const access = await verifyAccess(assertion);
      if (!access.ok) {
        finish(401, { reason: access.code });
        return sendJson(res, 401, { error: "unauthorized" });
      }
      if (replays.isReplay(assertion)) {
        finish(401, { reason: "access_replayed" });
        return sendJson(res, 401, { error: "unauthorized" });
      }
    } catch (error) {
      const reason = error instanceof AccessUnavailable ? "access_verifier_unavailable" : "access_verifier_error";
      finish(503, { reason });
      return sendJson(res, 503, { error: "auth_unavailable" });
    }

    let bodyBuffer = null;
    if (method === "POST") {
      try {
        bodyBuffer = await readBody(req, config.maxBodyBytes);
      } catch (error) {
        const status = error.code === "body_too_large" ? 413 : 400;
        finish(status, { reason: error.code });
        return sendJson(res, status, { error: error.code });
      }

      let body;
      try {
        body = JSON.parse(bodyBuffer.toString("utf8"));
      } catch {
        finish(400, { reason: "invalid_json" });
        return sendJson(res, 400, { error: "invalid_json" });
      }

      const valid = validateInferenceBody(body, config.allowedModels, {
        requireMessages: route.route.messages,
      });
      if (!valid.ok) {
        const status = valid.code === "model_not_allowed" ? 403 : 400;
        finish(status, { reason: valid.code });
        return sendJson(res, status, { error: valid.code });
      }
      base.model = valid.model;

      const fingerprint = createHash("sha256")
        .update(route.path)
        .update("\n")
        .update(bodyBuffer)
        .digest("hex");
      if (duplicates.isDuplicate(fingerprint)) {
        finish(409, { reason: "duplicate_request" });
        return sendJson(res, 409, { error: "duplicate_request" });
      }
    }

    if (!breaker.allow()) {
      finish(503, { reason: "circuit_open" });
      res.setHeader("retry-after", String(Math.ceil(config.circuitCooldownMs / 1000)));
      return sendJson(res, 503, { error: "brain_unavailable" });
    }

    const isInference = route.route.kind === "inference";
    const clientAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) clientAbort.abort(new Error("client_cancelled"));
    };
    res.on("close", onClose);

    const timeoutMs = isInference ? config.inferenceTimeoutMs : config.tagsTimeoutMs;
    const signal = AbortSignal.any([clientAbort.signal, AbortSignal.timeout(timeoutMs)]);

    let release = () => {};
    if (isInference) {
      try {
        release = await gate.acquire({ signal: clientAbort.signal });
      } catch (error) {
        res.off("close", onClose);
        if (error instanceof QueueFullError) {
          finish(429, { reason: "queue_full", queued: gate.stats.queued });
          return sendJson(res, 429, { error: "busy" });
        }
        if (error instanceof QueueTimeoutError) {
          if (clientAbort.signal.aborted) {
            finish(499, { reason: "client_cancelled" });
          } else {
            finish(503, { reason: "queue_timeout" });
            sendJson(res, 503, { error: "queue_timeout" });
          }
          return;
        }
        finish(500, { reason: "gate_error" });
        return sendJson(res, 500, { error: "internal_error" });
      }
    }

    try {
      const upstreamResponse = await fetchImpl(`${config.upstream}${route.path}`, {
        method,
        headers: {
          "content-type": "application/json",
          accept: req.headers.accept || "application/json",
        },
        body: bodyBuffer ?? undefined,
        signal,
        redirect: "error",
      });

      if (upstreamResponse.status >= 500) breaker.recordFailure();
      else breaker.recordSuccess();

      res.statusCode = upstreamResponse.status;
      const contentType = upstreamResponse.headers.get("content-type");
      if (contentType) res.setHeader("content-type", contentType);
      res.setHeader("cache-control", "no-store");

      let bytes = 0;
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          callback(null, chunk);
        },
      });

      if (upstreamResponse.body) {
        await pipeline(Readable.fromWeb(upstreamResponse.body), counter, res);
      } else {
        res.end();
      }
      finish(upstreamResponse.status, { bytes });
    } catch (error) {
      const reason = signal.aborted
        ? signal.reason?.name === "TimeoutError"
          ? "inference_timeout"
          : "client_cancelled"
        : isConnectionRefused(error)
          ? "brain_offline"
          : "upstream_error";

      if (reason !== "client_cancelled") breaker.recordFailure();

      if (!res.headersSent) {
        const status = reason === "inference_timeout" ? 504 : reason === "brain_offline" ? 503 : 502;
        finish(status, { reason });
        sendJson(res, status, { error: reason });
      } else {
        finish(502, { reason });
        res.destroy();
      }
    } finally {
      res.off("close", onClose);
      release();
    }
  });

  server.headersTimeout = 20000;
  server.keepAliveTimeout = 5000;
  server.on("close", () => clearInterval(heartbeat));
  return server;
}
