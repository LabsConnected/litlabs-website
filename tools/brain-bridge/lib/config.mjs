/**
 * Configuration for the LiTT Brain Bridge local security proxy.
 *
 * Fails closed: if the shared secret or either Cloudflare Access value is
 * missing, `loadConfig()` throws and the process exits non-zero. There is no
 * development bypass flag — the proxy never runs unauthenticated.
 *
 * Secrets are supplied through the environment or a secret file outside the
 * repository (`BRIDGE_SECRET_FILE`). Nothing is written to disk by this module.
 */

import { readFileSync } from "node:fs";
import { enabledModels } from "./lanes.mjs";

export class ConfigError extends Error {
  constructor(problems) {
    super(`brain-bridge configuration invalid: ${problems.join("; ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const LOOPBACK_HOST = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]|::1)$/i;

export function isLoopbackHost(host) {
  return typeof host === "string" && LOOPBACK_HOST.test(host.trim());
}

function readSecret(env) {
  const direct = (env.BRIDGE_SECRET || "").trim();
  if (direct) return direct;
  const file = (env.BRIDGE_SECRET_FILE || "").trim();
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function readInt(env, name, fallback, min, max, problems) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

function normalizeTeamDomain(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

export function loadConfig(env = process.env) {
  const problems = [];

  const secret = readSecret(env);
  if (secret.length < 32) {
    problems.push("BRIDGE_SECRET (or BRIDGE_SECRET_FILE) must provide at least 32 characters");
  }

  const accessTeamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  if (!accessTeamDomain) problems.push("ACCESS_TEAM_DOMAIN is required (fail closed)");
  const accessAud = (env.ACCESS_AUD || "").trim();
  if (!accessAud) problems.push("ACCESS_AUD is required (fail closed)");

  let upstream;
  try {
    upstream = new URL(env.UPSTREAM_URL || "http://127.0.0.1:11434");
  } catch {
    problems.push("UPSTREAM_URL is not a valid URL");
  }
  if (upstream) {
    if (!isLoopbackHost(upstream.hostname)) {
      problems.push("UPSTREAM_URL must point at a loopback host (Ollama stays localhost-only)");
    }
    if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
      problems.push("UPSTREAM_URL must be http or https");
    }
  }

  const bindHost = (env.BRIDGE_BIND_HOST || "127.0.0.1").trim();
  if (!isLoopbackHost(bindHost)) {
    problems.push("BRIDGE_BIND_HOST must be a loopback address");
  }

  // Default allowlist is derived from lanes.json (bridge_enabled lanes only).
  let defaultModels = ["litt-builder:8k"];
  try {
    const derived = enabledModels();
    if (derived.length > 0) defaultModels = derived;
  } catch {
    // lanes.json missing/corrupt: keep the builder-only fail-closed default.
  }
  const allowedModels = (env.BRIDGE_ALLOWED_MODELS || defaultModels.join(","))
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (allowedModels.length === 0) problems.push("BRIDGE_ALLOWED_MODELS must list at least one model");
  if (allowedModels.includes("*")) problems.push("wildcard model allowlists are not permitted");

  const config = {
    secret,
    accessTeamDomain,
    accessAud,
    accessCertsUrl:
      (env.ACCESS_CERTS_URL || "").trim() ||
      `https://${accessTeamDomain}/cdn-cgi/access/certs`,
    upstream: upstream ? upstream.origin : "",
    allowedModels,
    bindHost,
    bindPort: readInt(env, "BRIDGE_BIND_PORT", 11435, 1, 65535, problems),
    maxBodyBytes: readInt(env, "BRIDGE_MAX_BODY_BYTES", 262144, 1024, 8 * 1024 * 1024, problems),
    maxQueue: readInt(env, "BRIDGE_MAX_QUEUE", 2, 0, 32, problems),
    queueWaitMs: readInt(env, "BRIDGE_QUEUE_WAIT_MS", 60000, 1000, 600000, problems),
    inferenceTimeoutMs: readInt(env, "BRIDGE_INFERENCE_TIMEOUT_MS", 300000, 5000, 900000, problems),
    tagsTimeoutMs: readInt(env, "BRIDGE_TAGS_TIMEOUT_MS", 15000, 1000, 60000, problems),
    rateLimitPerMinute: readInt(env, "BRIDGE_RATE_LIMIT_PER_MIN", 30, 1, 600, problems),
    circuitFailureThreshold: readInt(env, "BRIDGE_CIRCUIT_FAILURES", 3, 1, 20, problems),
    circuitCooldownMs: readInt(env, "BRIDGE_CIRCUIT_COOLDOWN_MS", 30000, 1000, 300000, problems),
    duplicateWindowMs: readInt(env, "BRIDGE_DUPLICATE_WINDOW_MS", 10000, 0, 120000, problems),
    healthFile: (env.BRIDGE_HEALTH_FILE || "").trim(),
    heartbeatMs: readInt(env, "BRIDGE_HEARTBEAT_MS", 30000, 5000, 300000, problems),
    maxConcurrentInference: 1,
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
