/**
 * BYOK Stage 3 — secure Ollama device pairing, discovery and relay.
 *
 * Ollama's local API has no authentication, so it is NEVER exposed:
 * no public URL, no tunnel, no inbound port. The user's own LiTT local
 * agent dials OUT to LiTT, proves itself with a device token, reports
 * the models it discovered on localhost, heartbeats, and polls for
 * relay jobs. Studio creates a job; the paired device runs it against
 * its local Ollama and posts the result back over the same
 * authenticated channel.
 *
 * Rules (Larry, 2026-12-15):
 * - Account-scoped and revocable: a pairing code and a device token are
 *   shown once, stored only as hashes, and bound to one account.
 * - LOCAL ONLY fails plainly when the paired device is offline. It
 *   never silently switches to cloud or paid inference.
 * - OWNER stays free-only; local inference is the user's hardware.
 * - Secrets (pairing code, device token) never appear in metadata,
 *   audit rows, logs or error messages.
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { getSupabaseAdmin } from "@/lib/supabase";
import { laneEligible, type ProviderPreference } from "./provider-preferences";

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_ONLINE_WINDOW_MS = 90 * 1000;
export const RELAY_JOB_TTL_MS = 5 * 60 * 1000;
const MAX_MODELS = 64;
const MAX_PROMPT_CHARS = 32_000;
const MAX_RESULT_CHARS = 64_000;

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number | null;
  parameterSize: string | null;
  quantization: string | null;
  contextLength: number | null;
  capabilities: { tools: boolean; vision: boolean; coding: boolean };
}

export type OllamaDeviceStatus = "pending" | "active" | "revoked";

export interface OllamaDeviceRow {
  id: string;
  accountId: string;
  name: string;
  status: OllamaDeviceStatus;
  pairingCodeHash: string | null;
  pairingExpiresAt: string | null;
  tokenHash: string | null;
  models: OllamaModelInfo[];
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface OllamaDeviceMetadata {
  id: string;
  name: string;
  status: OllamaDeviceStatus;
  /** Derived live state: pending / online / offline / revoked. */
  connection: "pending" | "online" | "offline" | "revoked";
  models: OllamaModelInfo[];
  pricingLabel: string;
  lastSeenAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export type RelayJobStatus = "queued" | "claimed" | "completed" | "failed" | "expired";

export interface RelayJobRow {
  id: string;
  accountId: string;
  deviceId: string;
  model: string;
  prompt: string;
  status: RelayJobStatus;
  result: string | null;
  error: string | null;
  createdAt: string;
  claimedAt: string | null;
  completedAt: string | null;
  expiresAt: string;
}

export interface OllamaPairingStore {
  insertDevice(row: OllamaDeviceRow): Promise<void>;
  updateDevice(row: OllamaDeviceRow): Promise<void>;
  getDevice(id: string): Promise<OllamaDeviceRow | null>;
  listDevices(accountId: string): Promise<OllamaDeviceRow[]>;
  findByPairingCodeHash(hash: string): Promise<OllamaDeviceRow | null>;
  findByTokenHash(hash: string): Promise<OllamaDeviceRow | null>;
  insertJob(row: RelayJobRow): Promise<void>;
  updateJob(row: RelayJobRow): Promise<void>;
  getJob(id: string): Promise<RelayJobRow | null>;
  nextQueuedJob(deviceId: string): Promise<RelayJobRow | null>;
}

// ─── Hashing helpers (secrets are stored only as hashes) ─────────

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf-8").digest("hex");
}

function hashMatches(secret: string, expectedHash: string | null): boolean {
  if (!expectedHash) return false;
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(expectedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function newPairingCode(): string {
  // Unambiguous alphabet; 8 chars ≈ 40 bits, 10-minute expiry, one use.
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let raw = "";
  for (let i = 0; i < 8; i++) raw += alphabet[randomInt(alphabet.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function newId(): string {
  return randomBytes(16).toString("hex");
}

// ─── Input validation ────────────────────────────────────────────

const FORBIDDEN_URL_FIELDS = ["ollamaUrl", "ollama_url", "baseUrl", "url", "host", "endpoint"];

/**
 * A device report must never carry an Ollama address. Accepting one
 * would invite pointing Studio at a public/unauthenticated endpoint.
 */
export function validateDeviceReport(input: unknown): { ok: true; models: OllamaModelInfo[] } | { ok: false; error: string } {
  if (typeof input !== "object" || input === null) return { ok: false, error: "device report must be an object" };
  const raw = input as Record<string, unknown>;
  for (const field of FORBIDDEN_URL_FIELDS) {
    if (raw[field] !== undefined) {
      return { ok: false, error: "Ollama is never exposed by URL; the local agent dials out and polls for work" };
    }
  }
  const modelsRaw = raw.models ?? [];
  if (!Array.isArray(modelsRaw) || modelsRaw.length > MAX_MODELS) {
    return { ok: false, error: `models must be an array of at most ${MAX_MODELS}` };
  }
  const models: OllamaModelInfo[] = [];
  for (const entry of modelsRaw) {
    if (typeof entry !== "object" || entry === null) return { ok: false, error: "each model must be an object" };
    const m = entry as Record<string, unknown>;
    const name = typeof m.name === "string" ? m.name.trim() : "";
    if (!name || name.length > 128 || /\s/.test(name)) return { ok: false, error: "model name must be a single token" };
    const caps = (typeof m.capabilities === "object" && m.capabilities !== null ? m.capabilities : {}) as Record<string, unknown>;
    models.push({
      name,
      sizeBytes: typeof m.sizeBytes === "number" && m.sizeBytes >= 0 ? Math.floor(m.sizeBytes) : null,
      parameterSize: typeof m.parameterSize === "string" ? m.parameterSize.slice(0, 32) : null,
      quantization: typeof m.quantization === "string" ? m.quantization.slice(0, 32) : null,
      contextLength: typeof m.contextLength === "number" && m.contextLength > 0 ? Math.floor(m.contextLength) : null,
      capabilities: { tools: caps.tools === true, vision: caps.vision === true, coding: caps.coding !== false },
    });
  }
  return { ok: true, models };
}

function toMetadata(row: OllamaDeviceRow, now: Date): OllamaDeviceMetadata {
  const online =
    row.status === "active" &&
    row.lastSeenAt !== null &&
    now.getTime() - Date.parse(row.lastSeenAt) <= DEVICE_ONLINE_WINDOW_MS;
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    connection: row.status === "revoked" ? "revoked" : row.status === "pending" ? "pending" : online ? "online" : "offline",
    models: row.status === "revoked" ? [] : row.models,
    pricingLabel: "Your hardware — no inference charge",
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  };
}

// ─── Pairing lifecycle ───────────────────────────────────────────

/** Account creates a one-time pairing code to type into its local agent. */
export async function createPairingCode(
  store: OllamaPairingStore,
  accountId: string,
  deviceName: string,
  now = new Date(),
): Promise<{ ok: true; deviceId: string; pairingCode: string; expiresAt: string } | { ok: false; error: string }> {
  if (!accountId) return { ok: false, error: "accountId is required" };
  const name = deviceName.trim().slice(0, 64) || "My computer";
  const code = newPairingCode();
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS).toISOString();
  const row: OllamaDeviceRow = {
    id: newId(),
    accountId,
    name,
    status: "pending",
    pairingCodeHash: hashSecret(normalizeCode(code)),
    pairingExpiresAt: expiresAt,
    tokenHash: null,
    models: [],
    lastSeenAt: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    revokedAt: null,
  };
  await store.insertDevice(row);
  // The code is returned exactly once, to the signed-in account only.
  return { ok: true, deviceId: row.id, pairingCode: code, expiresAt };
}

/** Local agent claims the code and receives its device token (once). */
export async function claimPairing(
  store: OllamaPairingStore,
  code: string,
  report: unknown,
  now = new Date(),
): Promise<{ ok: true; deviceId: string; deviceToken: string; accountId: string } | { ok: false; error: string }> {
  const validated = validateDeviceReport(report);
  if (!validated.ok) return validated;
  const normalized = normalizeCode(typeof code === "string" ? code : "");
  if (normalized.length !== 8) return { ok: false, error: "pairing code not recognized" };
  const row = await store.findByPairingCodeHash(hashSecret(normalized));
  if (!row || row.status !== "pending" || !hashMatches(normalized, row.pairingCodeHash)) {
    return { ok: false, error: "pairing code not recognized" };
  }
  if (!row.pairingExpiresAt || Date.parse(row.pairingExpiresAt) < now.getTime()) {
    return { ok: false, error: "pairing code expired; create a new one in Studio" };
  }
  const token = randomBytes(32).toString("base64url");
  const claimed: OllamaDeviceRow = {
    ...row,
    status: "active",
    pairingCodeHash: null,
    pairingExpiresAt: null,
    tokenHash: hashSecret(token),
    models: validated.models,
    lastSeenAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  await store.updateDevice(claimed);
  return { ok: true, deviceId: row.id, deviceToken: token, accountId: row.accountId };
}

async function authenticateDevice(
  store: OllamaPairingStore,
  token: string,
): Promise<OllamaDeviceRow | null> {
  if (!token || token.length < 16) return null;
  const row = await store.findByTokenHash(hashSecret(token));
  if (!row || row.status !== "active" || !hashMatches(token, row.tokenHash)) return null;
  return row;
}

/** Heartbeat + model discovery refresh from the paired local agent. */
export async function deviceHeartbeat(
  store: OllamaPairingStore,
  token: string,
  report: unknown,
  now = new Date(),
): Promise<{ ok: true; device: OllamaDeviceMetadata } | { ok: false; error: string }> {
  const validated = validateDeviceReport(report);
  if (!validated.ok) return validated;
  const row = await authenticateDevice(store, token);
  if (!row) return { ok: false, error: "device token not recognized or device revoked" };
  const updated = { ...row, models: validated.models, lastSeenAt: now.toISOString(), updatedAt: now.toISOString() };
  await store.updateDevice(updated);
  return { ok: true, device: toMetadata(updated, now) };
}

export async function listDevices(
  store: OllamaPairingStore,
  accountId: string,
  now = new Date(),
): Promise<OllamaDeviceMetadata[]> {
  const rows = await store.listDevices(accountId);
  return rows.filter((r) => r.accountId === accountId).map((r) => toMetadata(r, now));
}

/** Revoke a paired device: token dies immediately, relay stops. */
export async function revokeDevice(
  store: OllamaPairingStore,
  accountId: string,
  deviceId: string,
  now = new Date(),
): Promise<{ revoked: boolean }> {
  const row = await store.getDevice(deviceId);
  if (!row || row.accountId !== accountId || row.status === "revoked") return { revoked: false };
  await store.updateDevice({
    ...row,
    status: "revoked",
    pairingCodeHash: null,
    pairingExpiresAt: null,
    tokenHash: null,
    models: [],
    revokedAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  return { revoked: true };
}

// ─── Authenticated relay ─────────────────────────────────────────

/**
 * Queue one local inference job for the account's paired device.
 * Fails plainly — never falls back to cloud/paid — when the mode or
 * the device state does not allow a local lane.
 */
export async function createRelayJob(
  store: OllamaPairingStore,
  request: { accountId: string; preference: ProviderPreference; model: string; prompt: string },
  now = new Date(),
): Promise<{ ok: true; job: RelayJobRow } | { ok: false; error: string }> {
  const { accountId, preference, model, prompt } = request;
  if (!accountId || preference.accountId !== accountId) {
    return { ok: false, error: "preference account does not match the signed-in account" };
  }
  if (!model || /\s/.test(model) || model.length > 128) return { ok: false, error: "model must be a single token" };
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) return { ok: false, error: "prompt is empty or too large" };
  const lane = laneEligible(
    preference,
    { provider: "ollama", cost: "local", credentialOwnerAccountId: null, estimatedCostCents: 0 },
    0,
  );
  if (!lane.eligible) return { ok: false, error: lane.reason };

  const devices = (await store.listDevices(accountId)).filter((d) => d.accountId === accountId);
  const online = devices
    .map((d) => ({ row: d, meta: toMetadata(d, now) }))
    .filter((d) => d.meta.connection === "online");
  if (online.length === 0) {
    return {
      ok: false,
      error:
        preference.mode === "LOCAL_ONLY"
          ? "LOCAL ONLY: your paired computer is offline, so nothing ran. Start LiTT on that computer or pair a device — LiTT will not switch to cloud or paid AI on its own."
          : "Your paired computer is offline, so the local model cannot run right now.",
    };
  }
  const target = online.find((d) => d.row.models.some((m) => m.name === model));
  if (!target) {
    const available = [...new Set(online.flatMap((d) => d.row.models.map((m) => m.name)))];
    return {
      ok: false,
      error: `Model ${model} is not installed on your paired computer. Available: ${available.join(", ") || "none reported"}`,
    };
  }
  const job: RelayJobRow = {
    id: newId(),
    accountId,
    deviceId: target.row.id,
    model,
    prompt,
    status: "queued",
    result: null,
    error: null,
    createdAt: now.toISOString(),
    claimedAt: null,
    completedAt: null,
    expiresAt: new Date(now.getTime() + RELAY_JOB_TTL_MS).toISOString(),
  };
  await store.insertJob(job);
  return { ok: true, job };
}

/** Device polls for its next job. Only its own account's jobs, ever. */
export async function pollRelayJob(
  store: OllamaPairingStore,
  token: string,
  now = new Date(),
): Promise<{ ok: true; job: RelayJobRow | null } | { ok: false; error: string }> {
  const device = await authenticateDevice(store, token);
  if (!device) return { ok: false, error: "device token not recognized or device revoked" };
  await store.updateDevice({ ...device, lastSeenAt: now.toISOString(), updatedAt: now.toISOString() });
  const job = await store.nextQueuedJob(device.id);
  if (!job || job.deviceId !== device.id || job.accountId !== device.accountId) return { ok: true, job: null };
  if (Date.parse(job.expiresAt) < now.getTime()) {
    await store.updateJob({ ...job, status: "expired", error: "job expired before the device picked it up" });
    return { ok: true, job: null };
  }
  const claimed = { ...job, status: "claimed" as RelayJobStatus, claimedAt: now.toISOString() };
  await store.updateJob(claimed);
  return { ok: true, job: claimed };
}

export async function submitRelayResult(
  store: OllamaPairingStore,
  token: string,
  jobId: string,
  outcome: { result?: string; error?: string },
  now = new Date(),
): Promise<{ ok: boolean; error?: string }> {
  const device = await authenticateDevice(store, token);
  if (!device) return { ok: false, error: "device token not recognized or device revoked" };
  const job = await store.getJob(jobId);
  if (!job || job.deviceId !== device.id || job.accountId !== device.accountId) {
    return { ok: false, error: "job not found for this device" };
  }
  if (job.status !== "claimed" && job.status !== "queued") return { ok: false, error: "job already finished" };
  const failed = typeof outcome.error === "string" && outcome.error.length > 0;
  await store.updateJob({
    ...job,
    status: failed ? "failed" : "completed",
    result: failed ? null : String(outcome.result ?? "").slice(0, MAX_RESULT_CHARS),
    error: failed ? String(outcome.error).slice(0, 500) : null,
    completedAt: now.toISOString(),
  });
  return { ok: true };
}

export async function getRelayJobForAccount(
  store: OllamaPairingStore,
  accountId: string,
  jobId: string,
  now = new Date(),
): Promise<RelayJobRow | null> {
  const job = await store.getJob(jobId);
  if (!job || job.accountId !== accountId) return null;
  if ((job.status === "queued" || job.status === "claimed") && Date.parse(job.expiresAt) < now.getTime()) {
    const expired = { ...job, status: "expired" as RelayJobStatus, error: "your paired computer did not finish in time" };
    await store.updateJob(expired);
    return expired;
  }
  return job;
}

// ─── Supabase store ──────────────────────────────────────────────

interface DeviceDbRow {
  id: string;
  user_id: string;
  name: string;
  status: OllamaDeviceStatus;
  pairing_code_hash: string | null;
  pairing_expires_at: string | null;
  token_hash: string | null;
  models: OllamaModelInfo[];
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

interface JobDbRow {
  id: string;
  user_id: string;
  device_id: string;
  model: string;
  prompt: string;
  status: RelayJobStatus;
  result: string | null;
  error: string | null;
  created_at: string;
  claimed_at: string | null;
  completed_at: string | null;
  expires_at: string;
}

function deviceFromDb(r: DeviceDbRow): OllamaDeviceRow {
  return {
    id: r.id, accountId: r.user_id, name: r.name, status: r.status,
    pairingCodeHash: r.pairing_code_hash, pairingExpiresAt: r.pairing_expires_at,
    tokenHash: r.token_hash, models: r.models ?? [], lastSeenAt: r.last_seen_at,
    createdAt: r.created_at, updatedAt: r.updated_at, revokedAt: r.revoked_at,
  };
}

function deviceToDb(r: OllamaDeviceRow): DeviceDbRow {
  return {
    id: r.id, user_id: r.accountId, name: r.name, status: r.status,
    pairing_code_hash: r.pairingCodeHash, pairing_expires_at: r.pairingExpiresAt,
    token_hash: r.tokenHash, models: r.models, last_seen_at: r.lastSeenAt,
    created_at: r.createdAt, updated_at: r.updatedAt, revoked_at: r.revokedAt,
  };
}

function jobFromDb(r: JobDbRow): RelayJobRow {
  return {
    id: r.id, accountId: r.user_id, deviceId: r.device_id, model: r.model,
    prompt: r.prompt, status: r.status, result: r.result, error: r.error,
    createdAt: r.created_at, claimedAt: r.claimed_at,
    completedAt: r.completed_at, expiresAt: r.expires_at,
  };
}

function jobToDb(r: RelayJobRow): JobDbRow {
  return {
    id: r.id, user_id: r.accountId, device_id: r.deviceId, model: r.model,
    prompt: r.prompt, status: r.status, result: r.result, error: r.error,
    created_at: r.createdAt, claimed_at: r.claimedAt,
    completed_at: r.completedAt, expires_at: r.expiresAt,
  };
}

/** Service-role store. Every account query is scoped to one account id. */
export function supabaseOllamaPairingStore(): OllamaPairingStore | null {
  const admin = getSupabaseAdmin();
  if (!admin) return null;
  const devices = () => admin.from("user_ollama_devices");
  const jobs = () => admin.from("user_ollama_relay_jobs");
  return {
    async insertDevice(row) {
      const { error } = await devices().insert(deviceToDb(row));
      if (error) throw new Error("Failed to create pairing");
    },
    async updateDevice(row) {
      const { error } = await devices().update(deviceToDb(row)).eq("id", row.id).eq("user_id", row.accountId);
      if (error) throw new Error("Failed to update paired device");
    },
    async getDevice(id) {
      const { data, error } = await devices().select("*").eq("id", id).maybeSingle();
      if (error) throw new Error("Failed to load paired device");
      return data ? deviceFromDb(data as DeviceDbRow) : null;
    },
    async listDevices(accountId) {
      const { data, error } = await devices().select("*").eq("user_id", accountId);
      if (error) throw new Error("Failed to list paired devices");
      return ((data as DeviceDbRow[]) ?? []).map(deviceFromDb);
    },
    async findByPairingCodeHash(hash) {
      const { data, error } = await devices().select("*").eq("pairing_code_hash", hash).maybeSingle();
      if (error) throw new Error("Failed to look up pairing code");
      return data ? deviceFromDb(data as DeviceDbRow) : null;
    },
    async findByTokenHash(hash) {
      const { data, error } = await devices().select("*").eq("token_hash", hash).maybeSingle();
      if (error) throw new Error("Failed to look up device");
      return data ? deviceFromDb(data as DeviceDbRow) : null;
    },
    async insertJob(row) {
      const { error } = await jobs().insert(jobToDb(row));
      if (error) throw new Error("Failed to queue local job");
    },
    async updateJob(row) {
      const { error } = await jobs().update(jobToDb(row)).eq("id", row.id).eq("user_id", row.accountId);
      if (error) throw new Error("Failed to update local job");
    },
    async getJob(id) {
      const { data, error } = await jobs().select("*").eq("id", id).maybeSingle();
      if (error) throw new Error("Failed to load local job");
      return data ? jobFromDb(data as JobDbRow) : null;
    },
    async nextQueuedJob(deviceId) {
      const { data, error } = await jobs()
        .select("*")
        .eq("device_id", deviceId)
        .eq("status", "queued")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error("Failed to poll local jobs");
      return data ? jobFromDb(data as JobDbRow) : null;
    },
  };
}
