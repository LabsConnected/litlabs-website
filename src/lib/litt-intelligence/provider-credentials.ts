/**
 * BYOK PR B — encrypted provider credential vault.
 *
 * Account-scoped API keys for Gemini, Groq, OpenAI, Claude, DeepSeek and
 * OpenRouter. Ollama has no key (secure device pairing is PR C).
 *
 * Rules (Larry, 2026-12-15):
 * - Encrypted at rest: AES-256-GCM, key from BYOK_CREDENTIAL_ENCRYPTION_KEY
 *   (server env only). Ciphertext is bound to account+provider via AAD, so
 *   a row transplanted to another account cannot decrypt.
 * - Secrets are never returned to clients and never logged. Callers get
 *   metadata only: fingerprint, masked label, verification status.
 * - Account isolation on every operation. A payload or resolve request
 *   naming another account is denied and audited, never remapped.
 * - OWNER stays free-only: premium provider keys cannot be saved on the
 *   owner account, and paid lanes never run under FREE_ONLY/LOCAL_ONLY.
 * - Never silent paid, never charge Larry's accounts for customers: a
 *   credential resolves only for its owning account, and only when the
 *   account's own preference (PR A) makes that lane eligible.
 * - Premium integrations are mocked/unverified until a real credential
 *   test proves them; a mocked test never marks a key verified.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  BYOK_PROVIDERS,
  PROVIDER_LABELS,
  defaultProviderStatuses,
  laneEligible,
  type ByokProvider,
  type ProviderPreference,
} from "./provider-preferences";

/** Providers that take an API key. Ollama pairing is PR C. */
export const CREDENTIAL_PROVIDERS = BYOK_PROVIDERS.filter(
  (p): p is Exclude<ByokProvider, "ollama"> => p !== "ollama",
);
export type CredentialProvider = (typeof CREDENTIAL_PROVIDERS)[number];

/** Providers whose lanes are user-funded paid (matches PR A). */
export const PREMIUM_CREDENTIAL_PROVIDERS: ReadonlySet<CredentialProvider> = new Set([
  "openai",
  "claude",
  "deepseek",
  // OpenRouter keys can spend real money; fail closed and treat as paid.
  "openrouter",
]);

export type CredentialVerification = "unverified" | "verified" | "failed" | "revoked";
/** How the last validation ran. Mocked never proves a live integration. */
export type CredentialValidationMode = "live" | "mocked" | "none";

export interface CredentialRow {
  accountId: string;
  provider: CredentialProvider;
  ciphertext: string;
  iv: string;
  tag: string;
  /** SHA-256 fingerprint prefix. Identifies a key without revealing it. */
  fingerprint: string;
  verification: CredentialVerification;
  lastValidationMode: CredentialValidationMode;
  revokedAt: string | null;
  lastTestedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialMetadata {
  provider: CredentialProvider;
  label: string;
  configured: boolean;
  fingerprint: string | null;
  maskedLabel: string | null;
  verification: CredentialVerification | null;
  /** Plain connection status for Studio display (Stage 4 consumes this). */
  connectionStatus: "not_configured" | "configured_unverified" | "verified" | "failed" | "revoked";
  lastValidationMode: CredentialValidationMode;
  revokedAt: string | null;
  /** True while a premium integration has not been proven by a real test. */
  unverified: boolean;
  pricingLabel: string;
  lastTestedAt: string | null;
  updatedAt: string | null;
}

export type CredentialAuditAction =
  | "credential_saved"
  | "credential_rotated"
  | "credential_tested"
  | "credential_deleted"
  | "credential_revoked"
  | "credential_resolved"
  | "credential_access_denied";

export interface CredentialAuditEvent {
  accountId: string;
  provider: CredentialProvider;
  action: CredentialAuditAction;
  outcome: "success" | "failed" | "denied";
  /** Fingerprint only — audit rows never carry secret material. */
  fingerprint: string | null;
  createdAt: string;
}

export interface CredentialStore {
  get(accountId: string, provider: CredentialProvider): Promise<CredentialRow | null>;
  list(accountId: string): Promise<CredentialRow[]>;
  upsert(row: CredentialRow): Promise<void>;
  delete(accountId: string, provider: CredentialProvider): Promise<boolean>;
  audit(event: CredentialAuditEvent): Promise<void>;
}

// ─── Encryption ──────────────────────────────────────────────────

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

function deriveKey(material: string): Buffer {
  const trimmed = material.trim();
  // Accept a base64 or hex 32-byte key verbatim; otherwise derive from a
  // passphrase of at least 32 characters. Never log the material.
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 32 && b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return b64;
  }
  if (trimmed.length < 32) {
    throw new Error("BYOK_CREDENTIAL_ENCRYPTION_KEY must be a 32-byte key or 32+ character passphrase");
  }
  return createHash("sha256").update(trimmed, "utf-8").digest();
}

function encryptionKey(override?: string): Buffer {
  const material = override ?? process.env.BYOK_CREDENTIAL_ENCRYPTION_KEY;
  if (!material) {
    throw new Error("BYOK_CREDENTIAL_ENCRYPTION_KEY is not configured");
  }
  return deriveKey(material);
}

function aad(accountId: string, provider: CredentialProvider): Buffer {
  return Buffer.from(`byok-credential:v1:${accountId}:${provider}`, "utf-8");
}

export function credentialFingerprint(secret: string): string {
  return createHash("sha256").update(secret, "utf-8").digest("hex").slice(0, 16);
}

export function encryptCredential(
  accountId: string,
  provider: CredentialProvider,
  secret: string,
  keyMaterial?: string,
): { ciphertext: string; iv: string; tag: string } {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, encryptionKey(keyMaterial), iv);
  cipher.setAAD(aad(accountId, provider));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf-8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function decryptCredential(row: CredentialRow, keyMaterial?: string): string {
  const decipher = createDecipheriv(
    ALGORITHM,
    encryptionKey(keyMaterial),
    Buffer.from(row.iv, "base64"),
  );
  decipher.setAAD(aad(row.accountId, row.provider));
  decipher.setAuthTag(Buffer.from(row.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(row.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf-8");
}

/** Strip any occurrence of a secret from text headed for logs/errors. */
export function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

// ─── Validation ──────────────────────────────────────────────────

export function validateCredentialInput(
  input: unknown,
  accountId: string,
  isOwner: boolean,
): { ok: true; provider: CredentialProvider; secret: string } | { ok: false; error: string } {
  if (!accountId) return { ok: false, error: "accountId is required" };
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: "credential must be an object" };
  }
  const raw = input as Record<string, unknown>;
  if (raw.accountId !== undefined && raw.accountId !== accountId) {
    return { ok: false, error: "credential account does not match the signed-in account" };
  }
  const provider = raw.provider;
  if (provider === "ollama") {
    return { ok: false, error: "Ollama uses secure device pairing, not an API key" };
  }
  if (!CREDENTIAL_PROVIDERS.includes(provider as CredentialProvider)) {
    return { ok: false, error: `provider must be one of ${CREDENTIAL_PROVIDERS.join(", ")}` };
  }
  const secret = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (secret.length < 8 || secret.length > 512 || /\s/.test(secret)) {
    return { ok: false, error: "apiKey must be a single token between 8 and 512 characters" };
  }
  if (isOwner && PREMIUM_CREDENTIAL_PROVIDERS.has(provider as CredentialProvider)) {
    return { ok: false, error: "OWNER account stays free-only; premium keys are not saved here" };
  }
  return { ok: true, provider: provider as CredentialProvider, secret };
}

function toMetadata(row: CredentialRow | null, provider: CredentialProvider): CredentialMetadata {
  const status = defaultProviderStatuses().find((s) => s.provider === provider);
  const verification = row?.verification ?? null;
  return {
    provider,
    label: PROVIDER_LABELS[provider],
    configured: row !== null && verification !== "revoked",
    connectionStatus:
      row === null ? "not_configured" : verification === "revoked" ? "revoked" : verification === "verified" ? "verified" : verification === "failed" ? "failed" : "configured_unverified",
    lastValidationMode: row?.lastValidationMode ?? "none",
    revokedAt: row?.revokedAt ?? null,
    fingerprint: verification === "revoked" ? null : (row?.fingerprint ?? null),
    maskedLabel: row && verification !== "revoked" ? `Key •••• ${row.fingerprint.slice(0, 4)}` : null,
    verification,
    unverified: PREMIUM_CREDENTIAL_PROVIDERS.has(provider) && verification !== "verified",
    pricingLabel: status?.pricingLabel ?? "Your API account pays",
    lastTestedAt: row?.lastTestedAt ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

async function audit(
  store: CredentialStore,
  accountId: string,
  provider: CredentialProvider,
  action: CredentialAuditAction,
  outcome: CredentialAuditEvent["outcome"],
  fingerprint: string | null,
): Promise<void> {
  await store.audit({
    accountId,
    provider,
    action,
    outcome,
    fingerprint,
    createdAt: new Date().toISOString(),
  });
}

// ─── Vault operations ────────────────────────────────────────────

export async function saveCredential(
  store: CredentialStore,
  input: unknown,
  accountId: string,
  isOwner: boolean,
  keyMaterial?: string,
): Promise<{ ok: true; metadata: CredentialMetadata } | { ok: false; error: string }> {
  const validated = validateCredentialInput(input, accountId, isOwner);
  if (!validated.ok) return validated;
  const { provider, secret } = validated;
  const existing = await store.get(accountId, provider);
  const now = new Date().toISOString();
  const encrypted = encryptCredential(accountId, provider, secret, keyMaterial);
  const row: CredentialRow = {
    accountId,
    provider,
    ...encrypted,
    fingerprint: credentialFingerprint(secret),
    // A new or rotated key is unproven until a real test passes.
    verification: "unverified",
    lastValidationMode: "none",
    revokedAt: null,
    lastTestedAt: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await store.upsert(row);
  await audit(
    store,
    accountId,
    provider,
    existing ? "credential_rotated" : "credential_saved",
    "success",
    row.fingerprint,
  );
  return { ok: true, metadata: toMetadata(row, provider) };
}

export async function listCredentials(
  store: CredentialStore,
  accountId: string,
): Promise<CredentialMetadata[]> {
  const rows = await store.list(accountId);
  // Defense in depth: never surface another account's row, even if a
  // store implementation returns one.
  const own = new Map(
    rows.filter((r) => r.accountId === accountId).map((r) => [r.provider, r]),
  );
  return CREDENTIAL_PROVIDERS.map((provider) => toMetadata(own.get(provider) ?? null, provider));
}

/**
 * Revoke a credential (Stage 2 semantics): the ciphertext is wiped and a
 * tombstone remains so status reads "revoked", resolve/test fail plainly,
 * and the audit trail keeps the fingerprint. Revoking is idempotent and
 * account-scoped: another account's key looks exactly like no key.
 * Saving a fresh key after revocation reactivates the provider as
 * unverified. Rotation likewise resets verification (see saveCredential).
 */
export async function revokeCredential(
  store: CredentialStore,
  accountId: string,
  provider: CredentialProvider,
): Promise<{ revoked: boolean; metadata: CredentialMetadata }> {
  const existing = await store.get(accountId, provider);
  if (!existing || existing.accountId !== accountId || existing.verification === "revoked") {
    return { revoked: false, metadata: toMetadata(existing?.accountId === accountId ? existing : null, provider) };
  }
  const now = new Date().toISOString();
  const tombstone: CredentialRow = {
    ...existing,
    ciphertext: "",
    iv: "",
    tag: "",
    verification: "revoked",
    revokedAt: now,
    updatedAt: now,
  };
  await store.upsert(tombstone);
  await audit(store, accountId, provider, "credential_revoked", "success", existing.fingerprint);
  return { revoked: true, metadata: toMetadata(tombstone, provider) };
}

/** Back-compat name: delete now means revoke (tombstone, not silent erase). */
export async function deleteCredential(
  store: CredentialStore,
  accountId: string,
  provider: CredentialProvider,
): Promise<{ deleted: boolean }> {
  const { revoked } = await revokeCredential(store, accountId, provider);
  return { deleted: revoked };
}

/**
 * Refresh connection status by re-validating every configured key.
 * Live validation hits the provider's models/auth endpoint on the user's
 * own account (no inference, no spend). A mocked tester is labeled
 * mocked in every result and never marks a key verified.
 */
export async function refreshCredentialStatuses(
  store: CredentialStore,
  accountId: string,
  tester: CredentialTester = realCredentialTester,
  keyMaterial?: string,
): Promise<{ credentials: CredentialMetadata[]; tests: CredentialTestResult[] }> {
  const before = await listCredentials(store, accountId);
  const tests: CredentialTestResult[] = [];
  for (const meta of before) {
    if (!meta.configured) continue;
    tests.push(await testCredential(store, accountId, meta.provider, tester, keyMaterial));
  }
  return { credentials: await listCredentials(store, accountId), tests };
}

// ─── Credential testing ──────────────────────────────────────────

export interface CredentialTestResult {
  provider: CredentialProvider;
  ok: boolean;
  /** True when the test was mocked; the integration stays unverified. */
  mocked: boolean;
  /** "live" = real provider response; "mocked" = labeled test double. */
  validationMode: CredentialValidationMode;
  unverified: boolean;
  message: string;
  httpStatus: number | null;
}

export type CredentialTester = (
  provider: CredentialProvider,
  secret: string,
) => Promise<{ ok: boolean; mocked: boolean; httpStatus: number | null; message: string }>;

const TEST_ENDPOINTS: Record<CredentialProvider, { url: string; headers: (key: string) => Record<string, string> }> = {
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    headers: (key) => ({ "x-goog-api-key": key }),
  },
  groq: {
    url: "https://api.groq.com/openai/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  claude: {
    url: "https://api.anthropic.com/v1/models",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  deepseek: {
    url: "https://api.deepseek.com/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/auth/key",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
};

/**
 * Real tester: a models/auth listing call on the user's own account.
 * No inference runs, so testing never spends the user's money.
 * Response bodies are never read into messages (they could echo input).
 */
export const realCredentialTester: CredentialTester = async (provider, secret) => {
  const endpoint = TEST_ENDPOINTS[provider];
  try {
    const response = await fetch(endpoint.url, {
      method: "GET",
      headers: endpoint.headers(secret),
      signal: AbortSignal.timeout(10_000),
    });
    return {
      ok: response.ok,
      mocked: false,
      httpStatus: response.status,
      message: response.ok
        ? `${PROVIDER_LABELS[provider]} accepted your key`
        : `${PROVIDER_LABELS[provider]} rejected your key (HTTP ${response.status})`,
    };
  } catch {
    return {
      ok: false,
      mocked: false,
      httpStatus: null,
      message: `Could not reach ${PROVIDER_LABELS[provider]} to test your key`,
    };
  }
};

/** Mocked tester for premium integrations without real credentials. */
export function mockCredentialTester(ok = true): CredentialTester {
  return async (provider) => ({
    ok,
    mocked: true,
    httpStatus: null,
    message: ok
      ? `${PROVIDER_LABELS[provider]} test mocked — integration unverified until a real key proves it`
      : `${PROVIDER_LABELS[provider]} mocked test failed — integration unverified`,
  });
}

export async function testCredential(
  store: CredentialStore,
  accountId: string,
  provider: CredentialProvider,
  tester: CredentialTester = realCredentialTester,
  keyMaterial?: string,
): Promise<CredentialTestResult> {
  const row = await store.get(accountId, provider);
  if (!row || row.accountId !== accountId || row.verification === "revoked") {
    return {
      provider,
      ok: false,
      mocked: false,
      validationMode: "none",
      unverified: PREMIUM_CREDENTIAL_PROVIDERS.has(provider),
      message: row?.verification === "revoked"
        ? `${PROVIDER_LABELS[provider]} key was revoked for this account; save a new key to reconnect`
        : `No ${PROVIDER_LABELS[provider]} key saved for this account`,
      httpStatus: null,
    };
  }
  let secret: string;
  try {
    secret = decryptCredential(row, keyMaterial);
  } catch {
    await audit(store, accountId, provider, "credential_tested", "failed", row.fingerprint);
    return {
      provider,
      ok: false,
      mocked: false,
      validationMode: "none",
      unverified: PREMIUM_CREDENTIAL_PROVIDERS.has(provider),
      message: "Saved key could not be decrypted; save it again",
      httpStatus: null,
    };
  }
  const result = await tester(provider, secret);
  const now = new Date().toISOString();
  // A mocked pass never verifies. Only a real provider response does.
  const verification: CredentialVerification = result.mocked
    ? row.verification === "verified"
      ? "verified"
      : "unverified"
    : result.ok
      ? "verified"
      : "failed";
  await store.upsert({
    ...row,
    verification,
    lastValidationMode: result.mocked ? "mocked" : "live",
    lastTestedAt: now,
    updatedAt: now,
  });
  await audit(
    store,
    accountId,
    provider,
    "credential_tested",
    result.ok ? "success" : "failed",
    row.fingerprint,
  );
  return {
    provider,
    ok: result.ok,
    mocked: result.mocked,
    validationMode: result.mocked ? "mocked" : "live",
    unverified: PREMIUM_CREDENTIAL_PROVIDERS.has(provider) && verification !== "verified",
    message: redactSecret(result.message, secret),
    httpStatus: result.httpStatus,
  };
}

// ─── Resolve for use (server-side only) ──────────────────────────

/**
 * Decrypt a credential for an in-process provider call. The secret must
 * never be returned to a client or logged by the caller.
 *
 * Fails closed: cross-account requests, ineligible lanes (PR A rules),
 * and decrypt failures all return null with a plain reason and an
 * audit event. This is what stops customer usage from ever running on
 * Larry's keys, and paid lanes from ever running silently.
 */
export async function resolveCredentialForUse(
  store: CredentialStore,
  request: {
    requestingAccountId: string;
    credentialAccountId: string;
    provider: CredentialProvider;
    preference?: ProviderPreference;
    spentThisMonthCents?: number;
    estimatedCostCents?: number;
  },
  keyMaterial?: string,
): Promise<{ ok: true; secret: string } | { ok: false; reason: string }> {
  const { requestingAccountId, credentialAccountId, provider } = request;
  if (!requestingAccountId || requestingAccountId !== credentialAccountId) {
    if (requestingAccountId) {
      await audit(store, requestingAccountId, provider, "credential_access_denied", "denied", null);
    }
    return { ok: false, reason: "paid lane needs your own connected key" };
  }
  if (request.preference) {
    if (request.preference.accountId !== requestingAccountId) {
      await audit(store, requestingAccountId, provider, "credential_access_denied", "denied", null);
      return { ok: false, reason: "preference account does not match the signed-in account" };
    }
    const paid = PREMIUM_CREDENTIAL_PROVIDERS.has(provider);
    const lane = laneEligible(
      request.preference,
      {
        provider,
        cost: paid ? "user_funded_paid" : "free",
        credentialOwnerAccountId: paid ? credentialAccountId : null,
        estimatedCostCents: request.estimatedCostCents ?? 0,
      },
      request.spentThisMonthCents ?? 0,
    );
    if (!lane.eligible) {
      await audit(store, requestingAccountId, provider, "credential_access_denied", "denied", null);
      return { ok: false, reason: lane.reason };
    }
  }
  const row = await store.get(credentialAccountId, provider);
  if (!row || row.accountId !== credentialAccountId) {
    return { ok: false, reason: `No ${PROVIDER_LABELS[provider]} key saved for this account` };
  }
  if (row.verification === "revoked") {
    await audit(store, requestingAccountId, provider, "credential_access_denied", "denied", row.fingerprint);
    return { ok: false, reason: `${PROVIDER_LABELS[provider]} key was revoked; save a new key to reconnect` };
  }
  if (row.verification === "failed") {
    await audit(store, requestingAccountId, provider, "credential_access_denied", "denied", row.fingerprint);
    return { ok: false, reason: `${PROVIDER_LABELS[provider]} key failed its last live test; test or replace it first` };
  }
  try {
    const secret = decryptCredential(row, keyMaterial);
    await audit(store, requestingAccountId, provider, "credential_resolved", "success", row.fingerprint);
    return { ok: true, secret };
  } catch {
    await audit(store, requestingAccountId, provider, "credential_access_denied", "failed", row.fingerprint);
    return { ok: false, reason: "Saved key could not be decrypted; save it again" };
  }
}

// ─── Supabase store ──────────────────────────────────────────────

interface CredentialDbRow {
  user_id: string;
  provider: CredentialProvider;
  ciphertext: string;
  encryption_iv: string;
  encryption_tag: string;
  fingerprint: string;
  verification: CredentialVerification;
  last_validation_mode: CredentialValidationMode | null;
  revoked_at: string | null;
  last_tested_at: string | null;
  created_at: string;
  updated_at: string;
}

function fromDb(row: CredentialDbRow): CredentialRow {
  return {
    accountId: row.user_id,
    provider: row.provider,
    ciphertext: row.ciphertext,
    iv: row.encryption_iv,
    tag: row.encryption_tag,
    fingerprint: row.fingerprint,
    verification: row.verification,
    lastValidationMode: row.last_validation_mode ?? "none",
    revokedAt: row.revoked_at ?? null,
    lastTestedAt: row.last_tested_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Service-role store. Every query is scoped to one account id. */
export function supabaseCredentialStore(): CredentialStore | null {
  const admin = getSupabaseAdmin();
  if (!admin) return null;
  return {
    async get(accountId, provider) {
      const { data, error } = await admin
        .from("user_provider_credentials")
        .select("*")
        .eq("user_id", accountId)
        .eq("provider", provider)
        .maybeSingle();
      if (error) throw new Error("Failed to load provider credential");
      return data ? fromDb(data as CredentialDbRow) : null;
    },
    async list(accountId) {
      const { data, error } = await admin
        .from("user_provider_credentials")
        .select("*")
        .eq("user_id", accountId);
      if (error) throw new Error("Failed to load provider credentials");
      return ((data as CredentialDbRow[]) ?? []).map(fromDb);
    },
    async upsert(row) {
      const { error } = await admin.from("user_provider_credentials").upsert(
        {
          user_id: row.accountId,
          provider: row.provider,
          ciphertext: row.ciphertext,
          encryption_iv: row.iv,
          encryption_tag: row.tag,
          fingerprint: row.fingerprint,
          verification: row.verification,
          last_validation_mode: row.lastValidationMode,
          revoked_at: row.revokedAt,
          last_tested_at: row.lastTestedAt,
          created_at: row.createdAt,
          updated_at: row.updatedAt,
        },
        { onConflict: "user_id,provider" },
      );
      if (error) throw new Error("Failed to save provider credential");
    },
    async delete(accountId, provider) {
      const { data, error } = await admin
        .from("user_provider_credentials")
        .delete()
        .eq("user_id", accountId)
        .eq("provider", provider)
        .select("provider");
      if (error) throw new Error("Failed to delete provider credential");
      return (data?.length ?? 0) > 0;
    },
    async audit(event) {
      const { error } = await admin.from("user_provider_credential_audit").insert({
        user_id: event.accountId,
        provider: event.provider,
        action: event.action,
        outcome: event.outcome,
        fingerprint: event.fingerprint,
        created_at: event.createdAt,
      });
      if (error) throw new Error("Failed to record credential audit event");
    },
  };
}
