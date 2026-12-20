/**
 * Unified LLM client for litlabs.net.
 *
 * Architecture: OpenAI handles the default production experience when it is
 * configured. Google and OpenRouter provide free fallbacks, while Groq handles
 * speed-sensitive inference and transcription.
 *
 * Strategy: try providers in order, fail over on 429 / 5xx / network error.
 *
 *   1. OpenAI            — primary production provider.
 *   2. Gemini 2.5 Flash  — free fallback with a large context window.
 *   3. Groq              — ultra-fast inference and Whisper transcription.
 *   4. OpenRouter        — free models and fallback variety.
 *
 * Categories (user-facing model selector):
 *   - "auto"     → Best available (OpenAI → Gemini → Groq → OpenRouter)
 *   - "free"     → Gemini free → OpenRouter free → Groq free
 *   - "fast"     → Groq → Gemini Flash → OpenRouter fallback
 *   - "code"     → Qwen3 Coder (free) → Gemini → OpenRouter free
 *   - "creative" → Gemini (high temp) → OpenRouter free
 *   - "vision"   → Gemini (vision-capable) → OpenRouter vision model
 *   - "byok"     → User-supplied OpenAI or Anthropic key
 *
 * Env:
 *   GEMINI_API_KEY     — Google AI Studio key (primary free tier)
 *   GOOGLE_API_KEY     — alias for GEMINI_API_KEY
 *   OPENROUTER_API_KEY — enables the OpenRouter fallback chain
 *   GROQ_API_KEY       — enables Groq fast inference + Whisper
 *   OPENAI_API_KEY     — enables OpenAI as the primary production provider
 *   OPENAI_MODEL       — optional OpenAI model override (default: gpt-4o)
 */

import { GoogleGenerativeAI, type Part } from "@google/generative-ai";
import { geminiGenerationConfig, toGeminiContent } from "./litt-intelligence/llm-tool-calling";
import { getEligibleModels } from "./litt-intelligence/model-registry";
import { SITE_URL } from "@/lib/siteConfig";
import { logLLMCall, type LLMCallMetadata } from "@/lib/evals/braintrust";
import { recordLLMCall } from "@/lib/metrics";
import {
  emitLlmMetering,
  getMeteringContext,
  type MeteringContext,
  type MeteringStatus,
} from "@/lib/metering";
import { checkRunawayGuards, SpendGuardError } from "@/lib/spend-guards";
import { resolveOllamaEndpoint, ensureOllamaModelResident } from "@litt/models";
import { preferredLocalToolModel, ollamaKeepAliveSetting, ollamaRouteEligible, ollamaOutputTokenBudget } from "./litt-intelligence/ollama-shared";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */
export type LLMTask = "creative" | "precise" | "code" | "chat" | "json" | "vision" | "transcription";

export type LLMProvider =
  | "gemini"
  | "groq"
  | "groq-whisper"
  | "openai"
  | "openrouter-free"
  | "openrouter-qwen"
  | "openrouter-deepseek"
  | "openrouter-mistral"
  | "openrouter-llama"
  | "openrouter-trinity"
  | "openrouter-vision"
  | "ollama";

export type ModelCategory = "auto" | "free" | "fast" | "code" | "creative" | "vision" | "byok" | "litt-alias" | "local";

/**
 * Which account pays for each provider.
 *
 * "litt_paid" providers bill LiTT's OWN platform credential (OPENAI_API_KEY).
 * Everything else is a free-tier managed route or a :free OpenRouter slug, so
 * it costs LiTT nothing per call. BYOK is not represented here: a user key is
 * passed per request and billed to that user by their provider.
 *
 * This mirrors the cost policy the v2 Basic router already enforces
 * structurally in provider-registry.ts, where LITT_PAID routes are excluded
 * outright and `openai/*` resolves to the byok route.
 */
export const PROVIDER_COST_CLASS: Record<LLMProvider, "included" | "litt_paid"> = {
  gemini: "included",
  groq: "included",
  "groq-whisper": "included",
  openai: "litt_paid",
  "openrouter-free": "included",
  "openrouter-qwen": "included",
  "openrouter-deepseek": "included",
  "openrouter-mistral": "included",
  "openrouter-llama": "included",
  "openrouter-trinity": "included",
  "openrouter-vision": "included",
  /** Local inference — zero marginal cost, LiTT pays nothing. */
  ollama: "included",
};

/** True when calling this provider spends LiTT's own money. */
export function isLittPaidProvider(provider: LLMProvider): boolean {
  return PROVIDER_COST_CLASS[provider] === "litt_paid";
}

/** Free-tier chain used when every candidate would spend LiTT's money. */
// Larry 2026-12-15: free failover is Groq first (fast, direct), then
// Gemini, then OpenRouter free — never OpenRouter ahead of Groq.
const INCLUDED_FALLBACK_CHAIN: LLMProvider[] = ["groq", "gemini", "openrouter-free"];

export interface LLMOptions {
  task?: LLMTask;
  /** Force a specific provider (skips the chain).
   *
   *  SECURITY: this is frequently populated from request input (the Studio
   *  model picker posts `provider`/`model` straight through). A forced
   *  provider can therefore never promote a litt_paid route on its own —
   *  see `allowLittPaidProviders`. */
  provider?: LLMProvider;
  /** User-facing model category for routing. */
  category?: ModelCategory;
  /** Authorizes providers that spend LiTT's own money for this call.
   *
   *  Default-deny. Without it a forced `provider` cannot pin a litt_paid
   *  route and litt_paid providers are filtered out of the default chain.
   *  Derive this from the caller's plan/entitlements — NEVER from request
   *  input, or the protection is void. */
  allowLittPaidProviders?: boolean;
  /** Hint to prefer free tier even if a paid key is available. */
  preferFree?: boolean;
  maxTokens?: number;
  /** Already-uploaded image URLs for the text-only vision stream. */
  images?: string[];
  temperature?: number;
  /** Stop sequences (Gemini + OpenAI-style both support). */
  stop?: string[];
  /** Override the model on a specific provider. */
  modelOverride?: Partial<Record<LLMProvider, string>>;
  /** Per-request timeout in ms. Default 30s for non-streaming, 60s for streaming. */
  timeoutMs?: number;
  /** BYOK: user-supplied API key for OpenAI/Anthropic. */
  userApiKey?: string;
  /** BYOK: which BYOK provider to use. */
  byokProvider?: "openai" | "anthropic";
  /** Braintrust eval metadata (agent slug, mode, conversation ID, etc.). */
  evalMetadata?: LLMCallMetadata;
  /**
   * Optional caller-provided execution signal. When aborted, the in-flight
   * provider request/stream is cancelled and streamText rejects — the
   * provider failover chain is NOT used for aborts (an explicit stop is
   * not a provider failure).
   */
  signal?: AbortSignal;
  /**
   * Bounded retries against the SAME provider for transient failures
   * (429, 408, 5xx, timeouts, network errors) before failing over to the
   * next chain entry. Default 0 — historical behavior (immediate failover).
   * Capped at 3 retries (4 total attempts per provider).
   *
   * Retrying never widens the chain: cost-class filtering in defaultChain
   * is untouched, so a pinned or paid-provider-denied chain can never reach
   * a litt_paid provider through retry. Each attempt is metered/metriced
   * individually (retrySequence keeps ordering). Non-retryable errors
   * (4xx like 400/404) and caller aborts never retry.
   */
  providerRetries?: number;
  /**
   * Base delay (ms) for `providerRetries` backoff — doubled per retry,
   * ±25% jitter, capped at 4s. Default 500. Honours `signal` (an abort
   * during backoff cancels the wait and rejects the call).
   */
  providerRetryDelayMs?: number;
  /**
   * Canonical metering context for this call. When set, the user action
   * emits one usage_events row, and each provider attempt (success or
   * failure) emits one cost_events row via the metering emitter. Routes
   * set this at the request boundary: `{ userId | clerkId, projectId?,
   * feature }`. When absent, the ambient AsyncLocalStorage context (if
   * any) is used; when neither exists the attempt is still executed but
   * no metering row is emitted.
   */
  metering?: MeteringContext;
}

export interface LLMUsage {
  prompt: number;
  completion: number;
  total: number;
}

export interface LLMResult {
  text: string;
  provider: LLMProvider;
  model: string;
  usage?: LLMUsage;
  latencyMs: number;
  /** Providers that were tried before the successful one (in order). */
  failover: LLMProvider[];
  /**
   * Canonical metering linkage. requestId ties all attempt events
   * (original_request_id); billableIdempotencyKey is the idempotency key of
   * the ONE billable attempt event for this logical action. Charge paths
   * (chargeLlmUsage → recordChargeEvidence) must reuse this key instead of
   * creating a second billable usage_event — retry/failover cost is LiTT's
   * margin hit, never a second customer charge.
   */
  metering: {
    requestId: string;
    billableIdempotencyKey: string | null;
  };
}

/* ------------------------------------------------------------------ */
/*  Env + provider config                                              */
/* ------------------------------------------------------------------ */
const GEMINI_KEY =
  (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const OPENROUTER_KEY = (process.env.OPENROUTER_API_KEY || "").trim();
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const GROQ_KEY = (process.env.GROQ_API_KEY || "").trim();
const GROQ_BASE = "https://api.groq.com/openai/v1";
const OPENAI_KEY = (process.env.OPENAI_API_KEY || "").trim();
const OPENAI_BASE = "https://api.openai.com/v1";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o";

// Verified live 2026-12-20: gemini-2.5-flash answers generateContent and
// streamGenerateContent on v1beta; gemini-2.5-flash-lite is the quota
// stepdown rung. The old gemini-flash-latest alias stalled on our probe,
// so the explicit, verified model is the default (env still overrides).
const GEMINI_PRIMARY_MODEL =
  process.env.GEMINI_PRIMARY_MODEL || "gemini-2.5-flash";
const GEMINI_FALLBACK_MODEL =
  process.env.GEMINI_FALLBACK_MODEL || "gemini-2.5-flash";
/** Per-model quota stepdown rung — same env name + default the V2 agent
 *  lane's registry resolves (provider-registry GEMINI_LITE_MODEL). Gemini
 *  free tier meters quota per model, so flash-lite sits on a separate
 *  pool from gemini-2.5-flash and can serve while flash is saturated. */
const GEMINI_LITE_MODEL =
  process.env.GEMINI_LITE_MODEL || "gemini-2.5-flash-lite";

export const DEFAULT_MODELS: Record<LLMProvider, string> = {
  gemini: GEMINI_PRIMARY_MODEL,
  groq: "openai/gpt-oss-120b",
  "groq-whisper": "whisper-large-v3",
  openai: OPENAI_MODEL,
  /** Placeholder — the real model is picked live from /api/tags per call
   *  (see generateViaOllama/streamViaOllama). OLLAMA_MODEL pins it. */
  ollama: process.env.OLLAMA_MODEL || "local-auto",
  "openrouter-free": "google/gemma-4-31b-it:free",
  "openrouter-qwen": "nvidia/nemotron-3-super-120b-a12b:free",
  "openrouter-deepseek": "nvidia/nemotron-3-ultra-550b-a55b:free",
  "openrouter-mistral": "google/gemma-4-26b-a4b-it:free",
  "openrouter-llama": "google/gemma-4-31b-it:free",
  "openrouter-trinity": "nvidia/nemotron-3.5-lightning:free",
  "openrouter-vision": "google/gemma-4-31b-it:free",
};

/* Lazy singleton — don't construct until first use. */
let _genAI: GoogleGenerativeAI | null = null;
function getGenAI(): GoogleGenerativeAI | null {
  if (!GEMINI_KEY) return null;
  if (!_genAI) _genAI = new GoogleGenerativeAI(GEMINI_KEY);
  return _genAI;
}

/* ------------------------------------------------------------------ */
/*  Provider health + cooldown recovery                                */
/* ------------------------------------------------------------------ */
/**
 * Free-provider failover must be fast on the first failure and must recover
 * when the provider comes back. Each failed lane gets a bounded cooldown:
 * 429/5xx/network back off exponentially (honoring Retry-After), 413 payload
 * failures cool briefly while the request budget is enforced, and 404 model
 * misses cool only that model so the provider's other models stay usable.
 * When the cooldown expires the lane is probed again; a success clears it.
 */
interface ProviderHealthEntry {
  failures: number;
  cooldownUntil: number;
  lastStatus: number | null;
  lastFailureAt: number;
  lastSuccessAt?: number;
}

const _providerHealth = new Map<string, ProviderHealthEntry>();

function envPositiveInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function cooldownBaseMs(): number {
  return envPositiveInt("LLM_COOLDOWN_BASE_MS", 15_000);
}

function cooldownMaxMs(): number {
  return envPositiveInt("LLM_COOLDOWN_MAX_MS", 5 * 60_000);
}

function modelNotFoundCooldownMs(): number {
  return envPositiveInt("LLM_MODEL_NOT_FOUND_COOLDOWN_MS", 10 * 60_000);
}

function payloadTooLargeCooldownMs(): number {
  return envPositiveInt("LLM_PAYLOAD_TOO_LARGE_COOLDOWN_MS", 30_000);
}

function healthKey(provider: string, model?: string): string {
  return model ? `${provider}:${model}` : provider;
}

function isKeyInCooldown(key: string, now = Date.now()): boolean {
  const entry = _providerHealth.get(key);
  if (!entry) return false;
  return entry.cooldownUntil > now;
}

function isProviderInCooldown(provider: string, now = Date.now()): boolean {
  return isKeyInCooldown(provider, now);
}

function isModelInCooldown(provider: string, model: string, now = Date.now()): boolean {
  return isKeyInCooldown(healthKey(provider, model), now);
}

function markProviderFailure(
  provider: LLMProvider,
  status: number | null,
  retryAfterMs?: number | null,
  model?: string,
): void {
  const now = Date.now();
  // A 404/400 model miss is model-scoped when the model is known: the
  // provider's other models (e.g. gemini-2.5-flash-lite) stay available.
  if (model && (status === 404 || status === 400)) {
    const key = healthKey(provider, model);
    const prior = _providerHealth.get(key);
    _providerHealth.set(key, {
      failures: (prior?.failures ?? 0) + 1,
      cooldownUntil: now + modelNotFoundCooldownMs(),
      lastStatus: status,
      lastFailureAt: now,
      lastSuccessAt: prior?.lastSuccessAt,
    });
    return;
  }
  // Request-specific 4xx (bad payload shape, auth handled below) still cools
  // the provider briefly so the next request does not repeat the same wall.
  const key = healthKey(provider);
  const prior = _providerHealth.get(key);
  const failures = (prior?.failures ?? 0) + 1;
  let cooldown: number;
  if (status === 413) {
    cooldown = payloadTooLargeCooldownMs();
  } else if (status === 401 || status === 403) {
    cooldown = cooldownMaxMs();
  } else if (status === 404) {
    cooldown = modelNotFoundCooldownMs();
  } else if (status === 429 || status === 408 || status === null || (status >= 500 && status < 600)) {
    const exp = cooldownBaseMs() * 2 ** Math.min(failures - 1, 5);
    cooldown = Math.min(cooldownMaxMs(), retryAfterMs && retryAfterMs > 0 ? Math.max(retryAfterMs, exp) : exp);
  } else {
    // Other 4xx are caller/payload problems: record the miss but do not
    // block the provider for subsequent requests.
    cooldown = 0;
  }
  _providerHealth.set(key, {
    failures,
    cooldownUntil: cooldown > 0 ? now + cooldown : 0,
    lastStatus: status,
    lastFailureAt: now,
    lastSuccessAt: prior?.lastSuccessAt,
  });
}

function markProviderSuccess(provider: LLMProvider, model?: string): void {
  // Clear only the provider-level cooldown and the model that succeeded;
  // another model's 404/429 cooldown stays in force (e.g. flash stepdown
  // to lite does not repeatedly retry a missing flash model).
  _providerHealth.delete(healthKey(provider));
  _providerHealth.delete(provider);
  if (model) _providerHealth.delete(healthKey(provider, model));
}

/** Test-only reset so cooldown state cannot leak across unit tests. */
export function resetProviderHealthForTests(): void {
  _providerHealth.clear();
}

/** Snapshot of current cooldowns for diagnostics/evidence. */
export function getProviderHealthSnapshot(): Record<string, { failures: number; cooldownUntil: number; lastStatus: number | null }> {
  const now = Date.now();
  const out: Record<string, { failures: number; cooldownUntil: number; lastStatus: number | null }> = {};
  for (const [key, entry] of _providerHealth) {
    out[key] = {
      failures: entry.failures,
      cooldownUntil: entry.cooldownUntil > now ? entry.cooldownUntil : 0,
      lastStatus: entry.lastStatus,
    };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Provider-specific token budgets + context trimming                 */
/* ------------------------------------------------------------------ */
interface ProviderTokenBudget {
  /** Estimated input + reserved output tokens allowed for one request. */
  maxRequestTokens: number;
  /** Output budget used when the caller did not request one. */
  defaultMaxOutputTokens: number;
  /** Hard output cap regardless of caller request. */
  maxOutputTokens: number;
}

const TOKEN_ESTIMATE_CHARS_PER_TOKEN = 4;

function providerTokenBudget(provider: LLMProvider): ProviderTokenBudget {
  switch (provider) {
    case "groq":
    case "groq-whisper":
      // Groq free tier for openai/gpt-oss-120b is an 8K TPM pool. Keep one
      // request comfortably below it so a long builder context can never
      // trigger HTTP 413 "Request too large" again.
      return {
        maxRequestTokens: envPositiveInt("GROQ_MAX_REQUEST_TOKENS", 6000),
        defaultMaxOutputTokens: 1024,
        maxOutputTokens: 2048,
      };
    case "gemini":
      return {
        maxRequestTokens: envPositiveInt("GEMINI_MAX_REQUEST_TOKENS", 24_000),
        defaultMaxOutputTokens: 2048,
        maxOutputTokens: 4096,
      };
    case "openai":
      return {
        maxRequestTokens: envPositiveInt("OPENAI_MAX_REQUEST_TOKENS", 24_000),
        defaultMaxOutputTokens: 2048,
        maxOutputTokens: 4096,
      };
    case "ollama":
      return {
        maxRequestTokens: envPositiveInt("OLLAMA_MAX_REQUEST_TOKENS", 8000),
        defaultMaxOutputTokens: 1024,
        maxOutputTokens: 4096,
      };
    default:
      // OpenRouter free models. Kept modest so a free slug with a smaller
      // effective context still gets a complete request.
      return {
        maxRequestTokens: envPositiveInt("OPENROUTER_FREE_MAX_REQUEST_TOKENS", 12_000),
        defaultMaxOutputTokens: 1536,
        maxOutputTokens: 2048,
      };
  }
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / TOKEN_ESTIMATE_CHARS_PER_TOKEN);
}

function trimTextForBudget(text: string, maxChars: number, keep: "head" | "both", marker: string): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= marker.length + 8) return text.slice(-Math.max(0, maxChars));
  if (keep === "head") {
    return `${text.slice(0, maxChars - marker.length - 1)}\n${marker}`;
  }
  const bodyChars = maxChars - marker.length - 2;
  const tailChars = Math.max(0, Math.floor(bodyChars * 0.75));
  const headChars = Math.max(0, bodyChars - tailChars);
  return `${text.slice(0, headChars)}\n${marker}\n${text.slice(-tailChars)}`;
}

export interface FittedPrompt {
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  trimmedChars: number;
  maxRequestTokens: number;
}

/**
 * Enforce the provider's per-request token budget before the HTTP call.
 * System context keeps its leading instructions and loses trailing bulk;
 * the user prompt keeps both its start and its latest turn at the end.
 */
export function fitProviderPrompt(
  provider: LLMProvider,
  prompt: string,
  systemPrompt?: string,
  requestedMaxTokens?: number,
): FittedPrompt {
  const budget = providerTokenBudget(provider);
  const requestedOut =
    requestedMaxTokens && requestedMaxTokens > 0
      ? requestedMaxTokens
      : budget.defaultMaxOutputTokens;
  const maxTokens = Math.max(
    64,
    Math.min(requestedOut, budget.maxOutputTokens, Math.floor(budget.maxRequestTokens * 0.5)),
  );
  const inputBudgetTokens = Math.max(256, budget.maxRequestTokens - maxTokens - 8);
  const totalChars = inputBudgetTokens * TOKEN_ESTIMATE_CHARS_PER_TOKEN;
  const sys = systemPrompt ?? "";
  const originalChars = sys.length + prompt.length;
  if (originalChars <= totalChars) {
    return {
      prompt,
      systemPrompt,
      ...(requestedMaxTokens ? { maxTokens } : {}),
      trimmedChars: 0,
      maxRequestTokens: budget.maxRequestTokens,
    };
  }

  // Allocate at most 40% to system context; give unused room to the prompt.
  let sysAllow = Math.min(sys.length, Math.floor(totalChars * 0.4));
  let promptAllow = totalChars - sysAllow;
  if (prompt.length < promptAllow) {
    promptAllow = prompt.length;
    sysAllow = Math.min(sys.length, totalChars - promptAllow);
  }
  if (sys.length < sysAllow) {
    sysAllow = sys.length;
    promptAllow = totalChars - sysAllow;
  }

  const sysMarker = `[... ${provider} system context trimmed to fit ${budget.maxRequestTokens}-token request budget ...]`;
  const promptMarker = `[... earlier conversation trimmed to fit ${provider} ${budget.maxRequestTokens}-token request budget ...]`;
  const nextSys = systemPrompt === undefined ? undefined : trimTextForBudget(sys, sysAllow, "head", sysMarker);
  const nextPrompt = trimTextForBudget(prompt, promptAllow, "both", promptMarker);
  return {
    prompt: nextPrompt,
    systemPrompt: nextSys,
    maxTokens,
    trimmedChars: originalChars - ((nextSys ?? "").length + nextPrompt.length),
    maxRequestTokens: budget.maxRequestTokens,
  };
}

function parseRetryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/* ------------------------------------------------------------------ */
/*  Default chain per task                                             */
/* ------------------------------------------------------------------ */

/**
 * Cost-policy gate around the raw chain.
 *
 * A Free user must not be able to make LiTT pay. Two ways that was possible:
 *
 *   1. Forging a provider. `defaultChain` honours `opts.provider` by
 *      returning [provider] and skipping the chain entirely, and the Studio
 *      message route builds that value from `body.provider` with no plan
 *      check — so POSTing { provider: "openai", category: "fast" } pinned the
 *      run to LiTT's own OpenAI key.
 *   2. The default chain itself. Whenever OPENAI_API_KEY is set, "openai" is
 *      FIRST for auto / chat / code / creative / precise / json / litt-alias,
 *      so ordinary Basic traffic on this v1 path led with a paid provider.
 *
 * Default-deny fixes both: litt_paid providers are dropped unless the caller
 * explicitly passes `allowLittPaidProviders`, which must be derived from the
 * user's plan and never from request input. If filtering empties the chain we
 * fall back to the included free-tier chain rather than failing the request.
 *
 * The v2 agent path (planBasicRoutes) already enforces this structurally;
 * this brings the v1 chat path in line with it.
 */
/** Local Ollama route eligibility — shared rule in
 *  ./litt-intelligence/ollama-shared (same as planBasicRoutes': include
 *  when explicitly configured via env, or when running outside a deployed
 *  host; LITT_DISABLE_OLLAMA hard-disables). */
function ollamaTailEligible(): boolean {
  return ollamaRouteEligible();
}

/** Append the local OLLAMA failover tail as the LAST chain entry.
 *
 *  Rationale: with stale cloud keys (401 User not found, depleted billing)
 *  a Studio run bricked with "All LLM streaming providers failed. Tried:
 *  gemini, groq, openrouter-free" even while three healthy litt-hermes
 *  models sat loaded in local Ollama. The tail is purely additive — it
 *  never reorders or lands before a cloud provider, preserving the
 *  failoverChain() trust-order invariant (LITT_LOCAL_ONLY contract).
 *
 *  Not eligible: pinned providers (explicit user choice must not silently
 *  resolve elsewhere), byok (caller owns the chain), and tasks no local
 *  model serves (vision/transcription). */
function withOllamaTail(chain: LLMProvider[], task: LLMTask, opts: LLMOptions): LLMProvider[] {
  const pinnedExplicitProvider =
    !!opts.provider && opts.category !== "litt-alias";
  if (
    chain.length > 0 &&
    chain[chain.length - 1] !== "ollama" &&
    !pinnedExplicitProvider &&
    ollamaTailEligible() &&
    task !== "vision" &&
    task !== "transcription" &&
    opts.category !== "byok" &&
    opts.category !== "vision"
  ) {
    return [...chain, "ollama"];
  }
  return chain;
}

function defaultChain(task: LLMTask, opts: LLMOptions): LLMProvider[] {
  const chain = withOllamaTail(rawDefaultChain(task, opts), task, opts);

  // P1 launch: Gemini billing is depleted (HTTP 402). Until credits are
  // restored, explicitly skip Gemini — do not rely on health checks or
  // wait for it to fail first. Set GEMINI_DISABLED=true in production.
  const geminiDisabled = process.env.GEMINI_DISABLED === "true";
  const withoutGemini = geminiDisabled ? chain.filter((p) => p !== "gemini") : chain;

  if (opts.allowLittPaidProviders) {
    if (withoutGemini.length > 0) return withoutGemini;
    // The pinned provider was filtered out (e.g. GEMINI_DISABLED): the pin
    // cannot be honored, so drop it and route through the full entitled
    // chain (incl. LITT_PAID) instead of failing with zero attempts.
    const unpinned = withOllamaTail(rawDefaultChain(task, { ...opts, provider: undefined }), task, { ...opts, provider: undefined });
    return geminiDisabled ? unpinned.filter((p) => p !== "gemini") : unpinned;
  }

  const included = withoutGemini.filter((p) => !isLittPaidProvider(p));
  if (included.length > 0) {
    // Free-only order is Groq → Gemini → OpenRouter free (Larry
    // 2026-12-15), whatever order the raw category chain used before
    // paid filtering (auto/chat led with OpenAI, then Gemini). Other
    // included lanes keep their relative order after those three; the
    // Ollama tail stays last.
    const rank = (p: LLMProvider) => {
      const i = INCLUDED_FALLBACK_CHAIN.indexOf(p);
      return i >= 0 ? i : INCLUDED_FALLBACK_CHAIN.length;
    };
    return [...included].sort((a, b) => rank(a) - rank(b));
  }

  // Every candidate was litt_paid (e.g. a forged provider: "openai").
  return withOllamaTail(
    INCLUDED_FALLBACK_CHAIN.filter((p) => !isLittPaidProvider(p) && (!geminiDisabled || p !== "gemini")),
    task,
    opts,
  );
}

function rawDefaultChain(task: LLMTask, opts: LLMOptions): LLMProvider[] {
  // "litt-alias" models (LiTT Balanced/Reasoning/Code) should use the full
  // fallback chain — the apiProvider is a *preference*, not a hard pin.
  // Without this, a single provider failure bricks the conversation.
  if (opts.provider && opts.category !== "litt-alias") return [opts.provider];

  // For litt-alias, build a chain starting with the preferred provider
  // then falling back to the others.
  if (opts.category === "litt-alias" && opts.provider) {
    const preferred = opts.provider;
    const all: LLMProvider[] = OPENAI_KEY
      ? ["openai", "gemini", "groq", "openrouter-free"]
      : ["gemini", "groq", "openrouter-free"];
    const fallbacks = all.filter((p): p is LLMProvider => p !== preferred);
    return [preferred, ...fallbacks];
  }

  // preferFree is an explicit free-only instruction: it outranks the
  // category chain (auto/chat would otherwise lead with paid OpenAI).
  if (opts.preferFree) return [...INCLUDED_FALLBACK_CHAIN];

  // Category-based routing takes precedence if specified
  if (opts.category) {
    switch (opts.category) {
      case "auto":
      case "litt-alias":
        return OPENAI_KEY
          ? ["openai", "gemini", "groq", "openrouter-free"]
          : ["gemini", "groq", "openrouter-free"];
      case "free":
        return ["groq", "gemini", "openrouter-free"];
      case "fast":
        return ["groq", "gemini", "openrouter-free"];
      case "code":
        return OPENAI_KEY
          ? ["openai", "openrouter-qwen", "gemini", "openrouter-free"]
          : ["openrouter-qwen", "gemini", "openrouter-free"];
      case "creative":
        return OPENAI_KEY
          ? ["openai", "gemini", "openrouter-free", "groq"]
          : ["gemini", "openrouter-free", "groq"];
      case "vision":
        return ["gemini", "openrouter-vision"];
      case "byok":
        // BYOK is handled by the caller via userApiKey; chain is a fallback
        return ["gemini", "openrouter-free"];
    }
  }

  if (opts.preferFree) {
    return ["groq", "gemini", "openrouter-free"];
  }
  switch (task) {
    case "code":
      return OPENAI_KEY
        ? ["openai", "openrouter-qwen", "gemini", "openrouter-free"]
        : ["openrouter-qwen", "gemini", "openrouter-free"];
    case "precise":
    case "json":
      return OPENAI_KEY
        ? ["openai", "gemini", "openrouter-deepseek", "openrouter-free"]
        : ["gemini", "openrouter-deepseek", "openrouter-free"];
    case "vision":
      return ["gemini", "openrouter-vision"];
    case "transcription":
      return ["groq-whisper"];
    case "creative":
    case "chat":
    default:
      return OPENAI_KEY
        ? ["openai", "gemini", "groq", "openrouter-free"]
        : ["gemini", "groq", "openrouter-free"];
  }
}

/* ------------------------------------------------------------------ */
/*  Per-provider error helpers                                         */
/* ------------------------------------------------------------------ */
class ProviderError extends Error {
  public retryAfterMs: number | null;
  /** When false the outer chain must not record a provider-wide cooldown
   *  (e.g. every Gemini model already recorded its own model cooldown). */
  public recordHealth: boolean;
  constructor(
    public provider: LLMProvider,
    public status: number | null,
    message: string,
    opts?: { retryAfterMs?: number | null; recordHealth?: boolean },
  ) {
    super(message);
    this.name = "ProviderError";
    this.retryAfterMs = opts?.retryAfterMs ?? null;
    this.recordHealth = opts?.recordHealth ?? true;
  }
  get isRetryable() {
    if (this.status === null) return true; // network error
    if (this.status === 408 || this.status === 429) return true;
    if (this.status >= 500 && this.status < 600) return true;
    return false;
  }
}

/**
 * A provider request completed "successfully" but produced no usable
 * content — a well-formed empty payload is still a provider failure, not
 * a valid answer. Retryable so the chain fails over to the next provider;
 * callers classify it via `code` as EMPTY_PROVIDER_RESPONSE.
 */
export class EmptyProviderResponseError extends ProviderError {
  readonly code = "EMPTY_PROVIDER_RESPONSE" as const;
  constructor(provider: LLMProvider, model: string, detail?: string) {
    super(
      provider,
      null,
      `${provider} (${model}) returned an empty response${detail ? ` (${detail})` : ""}`,
    );
    this.name = "EmptyProviderResponseError";
  }
}

/** Every attempted provider returned an empty payload — the classified,
 *  truthful terminal failure for EMPTY_PROVIDER_RESPONSE. */
export class AllProvidersEmptyError extends Error {
  readonly code = "EMPTY_PROVIDER_RESPONSE" as const;
  constructor(readonly providers: LLMProvider[]) {
    super(`All LLM providers returned empty responses. Tried: ${providers.join(", ")}`);
    this.name = "AllProvidersEmptyError";
  }
}

/** True when an error carries the EMPTY_PROVIDER_RESPONSE classification —
 *  an instanceof-independent check so wrapped/rethrown errors still match. */
export function isEmptyProviderResponse(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "EMPTY_PROVIDER_RESPONSE"
  );
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  // An external execution abort wins over the timeout — forward it into
  // the same controller so the fetch rejects immediately.
  const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(tid);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/** Hard ceiling on same-provider retries: providerRetries ≤ 3 (4 total attempts). */
const MAX_SAME_PROVIDER_ATTEMPTS = 4;

/** One lane's failure, kept so the aggregate error names every lane. */
export interface LaneFailure {
  provider: LLMProvider;
  status: number | null;
  message: string;
}

/** Every lane failed; `failures` carries each lane, in tried order. */
export class AllProvidersFailedError extends Error {
  readonly failures: LaneFailure[];
  constructor(kind: string, failures: LaneFailure[]) {
    const named = failures
      .map((f) => `${f.provider}${f.status ? ` ${f.status}` : ""}: ${f.message.replace(/\s+/g, " ").trim().slice(0, 160)}`)
      .join("; ");
    super(`All LLM ${kind}providers failed. ${named}`);
    this.name = "AllProvidersFailedError";
    this.failures = failures;
  }
}

function laneFailure(provider: LLMProvider, err: unknown): LaneFailure {
  return {
    provider,
    status: err instanceof ProviderError ? err.status : null,
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Backoff delay for same-provider retry index `retryIndex` (0-based):
 * base × 2^retryIndex, ±25% jitter, capped at 4s.
 */
function providerRetryDelayMs(retryIndex: number, baseMsOpt?: number): number {
  const base = Math.max(50, baseMsOpt ?? 500);
  const exp = Math.min(4_000, base * 2 ** retryIndex);
  return Math.round(exp * (0.75 + Math.random() * 0.5));
}

/**
 * Sleep that honours a caller AbortSignal — an abort during backoff
 * rejects immediately rather than letting a cancelled run proceed to the
 * next provider attempt.
 */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
      );
      return;
    }
    const onAbort = () => {
      clearTimeout(tid);
      reject(
        signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const tid = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ */
/*  Provider implementations                                            */
/* ------------------------------------------------------------------ */
interface GenerateParams {
  prompt: string;
  systemPrompt?: string;
  task: LLMTask;
  opts: LLMOptions;
}

/**
 * Re-classify @google/generative-ai SDK failures as ProviderError. The SDK
 * throws plain Errors whose message embeds the HTTP status
 * ("[503 Service Unavailable]"), and AbortError-shaped failures when its
 * requestOptions.timeout fires — neither is a ProviderError, so without this
 * the retry gate treated every Gemini failure as non-retryable and a
 * transient 503 failed the request instantly. A caller-side abort is handled
 * upstream (options.signal.aborted check) before this classification
 * matters, so mapping it here is safe.
 */
function toGeminiProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const statusMatch = msg.match(/\[(\d{3})[\s\]]/);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  return new ProviderError("gemini", status, msg);
}

/** Ordered Gemini model ladder: requested → fallback → lite, deduped. */
function geminiModelCandidates(requested: string): string[] {
  if (requested === GEMINI_LITE_MODEL) return [requested];
  return [...new Set([requested, GEMINI_FALLBACK_MODEL, GEMINI_LITE_MODEL])];
}

/** Model-unavailable / quota errors that justify stepping to the next model. */
function isGeminiStepdownStatus(status: number | null): boolean {
  return status === 429 || status === 404;
}

async function generateViaGemini(
  p: GenerateParams,
  modelName: string,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  const genAI = getGenAI();
  if (!genAI) throw new ProviderError("gemini", null, "GEMINI_API_KEY not set");
  const model = genAI.getGenerativeModel({ model: modelName });

  const fitted = fitProviderPrompt("gemini", p.prompt, p.systemPrompt, p.opts.maxTokens);
  const generationConfig: Record<string, unknown> = {};
  if (p.opts.maxTokens || fitted.trimmedChars > 0) generationConfig.maxOutputTokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined)
    generationConfig.temperature = p.opts.temperature;
  else if (p.task === "creative") generationConfig.temperature = 0.9;
  else if (p.task === "precise" || p.task === "json")
    generationConfig.temperature = 0.2;
  else if (p.task === "code") generationConfig.temperature = 0.1;
  else if (p.task === "chat") generationConfig.temperature = 0.7;
  if (p.opts.stop) generationConfig.stopSequences = p.opts.stop;
  if (p.task === "json") generationConfig.responseMimeType = "application/json";

  const fullPrompt = fitted.systemPrompt
    ? `${fitted.systemPrompt}\n\n${fitted.prompt}`
    : fitted.prompt;

  // requestOptions.timeout: unlike the fetch-based providers, the Gemini SDK
  // had no bounded wait — a hung call ran forever (seen live during a Gemini
  // overload: demo requests sat >2min with no resolution). The SDK timeout
  // makes it abort into the retryable-provider-error path below.
  const result = await model
    .generateContent(
      {
        contents: [{ role: "user", parts: [{ text: fullPrompt }] }],
        generationConfig,
      },
      { timeout: timeoutMs, signal: p.opts.signal },
    )
    .catch((err) => {
      throw toGeminiProviderError(err);
    });
  const text = result.response.text();

  const usageMd = result.response.usageMetadata;
  const usage: LLMUsage | undefined = usageMd
    ? {
      prompt: usageMd.promptTokenCount ?? 0,
      completion: usageMd.candidatesTokenCount ?? 0,
      total: usageMd.totalTokenCount ?? 0,
    }
    : undefined;

  return { text, usage, model: modelName };
}

async function generateViaOpenRouter(
  p: GenerateParams,
  provider: LLMProvider,
  modelName: string,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  if (!OPENROUTER_KEY) {
    throw new ProviderError(provider, null, "OPENROUTER_API_KEY not set");
  }
  const fitted = fitProviderPrompt(provider, p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;
  else if (p.task === "creative") body.temperature = 0.9;
  else if (p.task === "precise" || p.task === "json") body.temperature = 0.2;
  else if (p.task === "code") body.temperature = 0.1;
  else if (p.task === "chat") body.temperature = 0.7;
  if (p.opts.stop) body.stop = p.opts.stop;
  if (p.task === "json") body.response_format = { type: "json_object" };

  const res = await fetchWithTimeout(
    `${OPENROUTER_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENROUTER_KEY}`,
        "HTTP-Referer": SITE_URL,
        "X-Title": "LiTT",
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      provider,
      res.status,
      `OpenRouter ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs: parseRetryAfterMs(res) },
    );
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  const text: string = choice?.message?.content ?? "";
  const usage: LLMUsage | undefined = data.usage
    ? {
      prompt: data.usage.prompt_tokens ?? 0,
      completion: data.usage.completion_tokens ?? 0,
      total: data.usage.total_tokens ?? 0,
    }
    : undefined;
  return { text, usage, model: data.model ?? modelName };
}

async function generateViaGroq(
  p: GenerateParams,
  provider: LLMProvider,
  modelName: string,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  if (!GROQ_KEY) {
    throw new ProviderError(provider, null, "GROQ_API_KEY not set");
  }
  const fitted = fitProviderPrompt(provider, p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;
  else if (p.task === "creative") body.temperature = 0.9;
  else if (p.task === "precise" || p.task === "json") body.temperature = 0.2;
  else if (p.task === "code") body.temperature = 0.1;
  else if (p.task === "chat") body.temperature = 0.7;
  if (p.opts.stop) body.stop = p.opts.stop;
  if (p.task === "json") body.response_format = { type: "json_object" };

  const res = await fetchWithTimeout(
    `${GROQ_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_KEY}`,
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      provider,
      res.status,
      `Groq ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs: parseRetryAfterMs(res) },
    );
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  const text: string = choice?.message?.content ?? "";
  const usage: LLMUsage | undefined = data.usage
    ? {
      prompt: data.usage.prompt_tokens ?? 0,
      completion: data.usage.completion_tokens ?? 0,
      total: data.usage.total_tokens ?? 0,
    }
    : undefined;
  return { text, usage, model: data.model ?? modelName };
}

async function generateViaOpenAI(
  p: GenerateParams,
  modelName: string,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  if (!OPENAI_KEY) {
    throw new ProviderError("openai", null, "OPENAI_API_KEY not set");
  }
  const fitted = fitProviderPrompt("openai", p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;
  else if (p.task === "creative") body.temperature = 0.9;
  else if (p.task === "precise" || p.task === "json") body.temperature = 0.2;
  else if (p.task === "code") body.temperature = 0.1;
  else if (p.task === "chat") body.temperature = 0.7;
  if (p.opts.stop) body.stop = p.opts.stop;
  if (p.task === "json") body.response_format = { type: "json_object" };

  const res = await fetchWithTimeout(
    `${OPENAI_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      "openai",
      res.status,
      `OpenAI ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs: parseRetryAfterMs(res) },
    );
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  const text: string = choice?.message?.content ?? "";
  const usage: LLMUsage | undefined = data.usage
    ? {
        prompt: data.usage.prompt_tokens ?? 0,
        completion: data.usage.completion_tokens ?? 0,
        total: data.usage.total_tokens ?? 0,
      }
    : undefined;
  return { text, usage, model: data.model ?? modelName };
}

/* ------------------------------------------------------------------ */
/*  Canonical metering — 1 usage_event per user action, N cost_events     */
/*  (one per provider attempt). Failed attempts emit cost_events only.   */
/* ------------------------------------------------------------------ */

/**
 * Emit a canonical metering event for one provider attempt. Best-effort:
 * never throws, never blocks the provider flow.
 *
 * Identity resolution: explicit options.metering > ambient ALS context.
 * When neither provides a user, the attempt runs unmetered (logged).
 */
function meterLlmAttempt(args: {
  options: LLMOptions;
  provider: LLMProvider;
  model: string;
  status: MeteringStatus;
  promptTokens?: number;
  completionTokens?: number;
  /** Stable request id for this generateText/streamText call. */
  requestId: string;
  /** 0-based attempt index within the failover chain. */
  attemptIndex: number;
  error?: string;
  startedAt: Date;
}): void {
  const meteringCtx = args.options.metering ?? getMeteringContext();
  if (!meteringCtx && !args.options.metering) {
    // No metering context — run unmetered (CLI, evals, background jobs
    // that haven't opted in). This is deliberate, not a gap: callers that
    // spend LiTT's money must pass metering context.
    return;
  }
  const promptTokens = args.promptTokens ?? 0;
  const completionTokens = args.completionTokens ?? 0;
  // Fire-and-forget: metering must never block or fail the LLM call.
  void emitLlmMetering({
    ...(meteringCtx ?? {}),
    provider: args.provider,
    model: args.model,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    status: args.status,
    // Failed LLM API calls are not billed by providers (4xx/5xx = $0),
    // but the attempt is still recorded for retry-waste analysis.
    billable: args.status === "success",
    error: args.error,
    isByok: !!args.options.userApiKey,
    idempotencyKey: `metering:llm:${args.requestId}`,
    retrySequence: args.attemptIndex,
    originalRequestId: args.requestId,
    startedAt: args.startedAt,
    finishedAt: new Date(),
  }).catch(() => {
    // emitLlmMetering already swallows internally; belt-and-braces.
  });
}

/** Stable per-call request id for metering idempotency. */
function newLlmRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function dispatchProvider(
  provider: LLMProvider,
  p: GenerateParams,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  const modelName =
    p.opts.modelOverride?.[provider] ?? DEFAULT_MODELS[provider];

  if (provider === "gemini") {
    // Try the configured model, then the verified fallback/lite ladder.
    // 404 (model unavailable on this key/endpoint), 400 and 429 step down
    // inside the same provider call; other failures fail over to the next
    // provider immediately (existing contract).
    const candidates = geminiModelCandidates(modelName);
    const explicitModel = p.opts.modelOverride?.gemini;
    let lastErr: ProviderError | null = null;
    for (const candidate of candidates) {
      if (isModelInCooldown("gemini", candidate)) continue;
      try {
        const result = await generateViaGemini(p, candidate, timeoutMs);
        markProviderSuccess("gemini", candidate);
        return result;
      } catch (err) {
        const providerErr = err instanceof ProviderError ? err : toGeminiProviderError(err);
        lastErr = providerErr;
        if (isGeminiStepdownStatus(providerErr.status)) {
          markProviderFailure("gemini", providerErr.status, providerErr.retryAfterMs, candidate);
          continue;
        }
        // Historical default-model fallback: a non-override Gemini call
        // steps to the next model on any provider failure (the explicit
        // model ladder above is stricter).
        if (!explicitModel && providerErr.status !== null) {
          continue;
        }
        throw providerErr;
      }
    }
    if (lastErr) {
      const modelOnly = lastErr.status === 404 || lastErr.status === 400;
      throw new ProviderError("gemini", lastErr.status, lastErr.message, {
        retryAfterMs: lastErr.retryAfterMs,
        recordHealth: !modelOnly,
      });
    }
    throw new ProviderError("gemini", 429, "All Gemini models are cooling down", {
      recordHealth: false,
    });
  }
  if (provider === "groq" || provider === "groq-whisper") {
    return generateViaGroq(p, provider, modelName, timeoutMs);
  }
  if (provider === "openai") {
    return generateViaOpenAI(p, modelName, timeoutMs);
  }
  if (provider === "ollama") {
    // The generic modelName above is just the DEFAULT_MODELS placeholder;
    // the real model is resolved against live /api/tags inside these calls.
    return generateViaOllama(p, timeoutMs);
  }
  // All others are OpenRouter
  return generateViaOpenRouter(p, provider, modelName, timeoutMs);
}

/* ------------------------------------------------------------------ */
/*  Public API: generateText                                           */
/* ------------------------------------------------------------------ */
export async function generateText(
  prompt: string,
  options: LLMOptions = {},
  systemPrompt?: string,
): Promise<LLMResult> {
  const task = options.task ?? "chat";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const chain = defaultChain(task, options);
  const failover: LLMProvider[] = [];
  const emptyProviders: LLMProvider[] = [];
  const t0 = Date.now();
  // Stable id for canonical metering: one usage_event per provider attempt.
  const meteringRequestId = newLlmRequestId();

  // Bounded same-provider retry (opt-in via providerRetries): re-attempt the
  // SAME provider a limited number of times on transient failures (503, 429,
  // timeouts, network errors) before failing over to the next chain entry.
  // The chain is already cost-class-filtered by defaultChain, so retrying
  // can never reach a litt_paid provider the caller didn't authorize —
  // e.g. a pinned free-tier demo provider retries on transient 503s without
  // ever falling back to paid providers.
  const sameProviderAttempts = Math.min(
    MAX_SAME_PROVIDER_ATTEMPTS,
    Math.max(1, (options.providerRetries ?? 0) + 1),
  );

  let lastErr: unknown = null;
  const laneFailures: LaneFailure[] = [];
  let attempted = 0; // total provider dispatches (drives metering attemptIndex)
  let providersAttempted = 0; // distinct providers dispatched (empty-response check)
  for (const provider of chain) {
    // Circuit breaker: skip providers whose cooldown has not expired.
    if (isProviderInCooldown(provider)) {
      failover.push(provider);
      laneFailures.push({ provider, status: null, message: "skipped (cooldown)" });
      continue;
    }
    providersAttempted++;
    for (let sameAttempt = 0; sameAttempt < sameProviderAttempts; sameAttempt++) {
      attempted++;
      const attemptStartedAt = new Date();
      const attemptIndex = attempted - 1;
      // Hard spend/runaway guard — per-attempt, fail-open. Kills retry storms
      // before they burn the user's allowance or LiTT's margin.
      if (options.metering) {
        const guard = await checkRunawayGuards({
          userId: options.metering.userId,
          clerkId: options.metering.clerkId,
          feature: String(options.metering.feature ?? "unknown"),
          originalRequestId: meteringRequestId,
          isByok: !!options.userApiKey,
        });
        if (!guard.allowed) {
          throw new SpendGuardError(guard);
        }
      }
      try {
        const r = await dispatchProvider(
          provider,
          { prompt, systemPrompt, task, opts: options },
          timeoutMs,
        );
        if (!r.text.trim()) {
          // A well-formed but empty completion is not a usable answer —
          // classify it as a provider failure so the chain fails over.
          if (!emptyProviders.includes(provider)) emptyProviders.push(provider);
          throw new EmptyProviderResponseError(provider, r.model);
        }
        markProviderSuccess(provider, r.model);
        const result = {
          text: r.text,
          provider,
          model: r.model,
          usage: r.usage,
          latencyMs: Date.now() - t0,
          failover,
          // The successful attempt is the ONE billable event for this logical
          // action. Charge paths must reuse its idempotency key.
          metering: {
            requestId: meteringRequestId,
            billableIdempotencyKey: `metering:llm:${meteringRequestId}`,
          },
        };
        logLLMCall({
          prompt,
          systemPrompt,
          output: result.text,
          provider: result.provider,
          model: result.model,
          latencyMs: result.latencyMs,
          failover: result.failover,
          usage: result.usage,
          metadata: options.evalMetadata ?? {},
        });
        recordLLMCall({
          provider,
          model: r.model,
          task,
          status: "success",
          latencyMs: result.latencyMs,
          promptTokens: r.usage?.prompt,
          completionTokens: r.usage?.completion,
          failoverFrom: failover.length > 0 ? failover : undefined,
        });
        // Canonical metering: one event per successful provider attempt.
        meterLlmAttempt({
          options,
          provider,
          model: r.model,
          status: "success",
          promptTokens: r.usage?.prompt,
          completionTokens: r.usage?.completion,
          requestId: meteringRequestId,
          attemptIndex,
          startedAt: attemptStartedAt,
        });
        return result;
      } catch (err) {
        // An explicit caller abort is not a provider failure — surface it
        // immediately instead of retrying or failing over (same contract
        // streamText enforces).
        if (options.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new DOMException("The operation was aborted.", "AbortError");
        }
        lastErr = err;
        const isProviderError = err instanceof ProviderError;
        const lf = laneFailure(provider, err);
        const lfIdx = laneFailures.findIndex((x) => x.provider === provider);
        if (lfIdx >= 0) laneFailures[lfIdx] = lf; else laneFailures.push(lf);
        recordLLMCall({
          provider,
          model: "unknown",
          task,
          status: "error",
          latencyMs: Date.now() - t0,
          failoverFrom: failover.length > 0 ? failover : undefined,
        });
        // Canonical metering: failed attempts are recorded too (billable=false;
        // LLM API 4xx/5xx failures are not provider-billed, but the attempt
        // is visible for retry-waste analysis).
        meterLlmAttempt({
          options,
          provider,
          model: "unknown",
          status: "failed",
          requestId: meteringRequestId,
          attemptIndex,
          error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
          startedAt: attemptStartedAt,
        });
        // Record a bounded cooldown for the failed lane so the next request
        // fails over immediately and the lane is probed again after recovery.
        if (isProviderError && err.recordHealth) {
          markProviderFailure(provider, err.status, err.retryAfterMs);
        }
        // Non-retryable errors (e.g. 400 bad request) — advance to the next
        // provider; never burn a same-provider retry on them.
        if (!isProviderError || !err.isRetryable) {
          break;
        }
        // Retryable: retry the same provider while attempts remain, then
        // fail over to the next chain entry.
        if (sameAttempt + 1 < sameProviderAttempts && !options.signal?.aborted) {
          await sleepWithAbort(
            providerRetryDelayMs(sameAttempt, options.providerRetryDelayMs),
            options.signal,
          );
          continue;
        }
        break;
      }
    }
    failover.push(provider);
  }
  if (providersAttempted > 0 && emptyProviders.length === providersAttempted) {
    throw new AllProvidersEmptyError(emptyProviders);
  }
  void lastErr;
  throw new AllProvidersFailedError("", laneFailures);
}

/* ------------------------------------------------------------------ */
/*  Public API: generateJSON                                           */
/* ------------------------------------------------------------------ */
export async function generateJSON<T = unknown>(
  prompt: string,
  options: LLMOptions = {},
  systemPrompt?: string,
): Promise<T> {
  const jsonPrompt = `${prompt}\n\nRespond with valid JSON only. No markdown, no commentary, no code fences.`;
  const r = await generateText(
    jsonPrompt,
    { ...options, task: "json" },
    systemPrompt,
  );
  const text = r.text.trim();
  // Be lenient: strip code fences if the model added them despite the instruction
  const cleaned = text
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Last-ditch: try to find the first {...} block
    const match = cleaned.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (match) {
      try {
        return JSON.parse(match[0]) as T;
      } catch {
        throw new Error(
          `LLM did not return valid JSON. Raw: ${text.slice(0, 300)}`,
        );
      }
    }
    throw new Error(
      `LLM did not return valid JSON. Raw: ${text.slice(0, 300)}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/*  Public API: streamText                                             */
/* ------------------------------------------------------------------ */
export async function streamText(
  prompt: string,
  onChunk: (text: string) => void,
  options: LLMOptions = {},
  systemPrompt?: string,
  onReasoning?: (text: string) => void,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  /** Provider-reported finish reason, when the stream carried one. */
  finishReason?: string;
  /**
   * Canonical metering linkage — same contract as LLMResult.metering:
   * requestId ties all attempt events; billableIdempotencyKey is the ONE
   * billable attempt event for this logical action.
   */
  metering: {
    requestId: string;
    billableIdempotencyKey: string | null;
  };
}> {
  const hasImages = (options.images?.length ?? 0) > 0;
  if (hasImages && (options.category === "local" || options.category === "byok" ||
    /^(1|true)$/i.test(process.env.LITT_LOCAL_ONLY ?? ""))) {
    throw new Error("Vision is not available on the selected connection. The attachment was not sent elsewhere.");
  }
  if (hasImages && !visionParts(options.images!).length) {
    throw new Error("There were no usable image attachments.");
  }
  const task = hasImages ? "vision" : options.task ?? "chat";
  // Image input may only reach the existing vision chain and its known
  // model choices, never an arbitrary paid or text-only model override.
  const providerOptions = hasImages ? { ...options, modelOverride: undefined } : options;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const chain = hasImages
    ? defaultChain("vision", { ...options, provider: undefined, category: "vision", allowLittPaidProviders: false })
      .filter((provider) => provider === "gemini" || provider === "openrouter-vision")
    : defaultChain(task, options);
  const failover: LLMProvider[] = [];
  const emptyProviders: LLMProvider[] = [];
  const t0 = Date.now();
  // Stable id for canonical metering: one usage_event per provider attempt.
  const meteringRequestId = newLlmRequestId();

  // Accumulate streamed chunks for Braintrust logging on stream completion.
  const _chunks: string[] = [];
  const wrappedOnChunk = (text: string) => {
    _chunks.push(text);
    onChunk(text);
  };

  let lastErr: unknown = null;
  const laneFailures: LaneFailure[] = [];
  let attempted = 0;
  // Same bounded same-provider retry generateText honours (429/5xx/
  // network, backoff with jitter) — streamText previously ignored
  // providerRetries, so a rate-limited free lane got no second chance.
  const sameProviderAttempts = Math.min(
    MAX_SAME_PROVIDER_ATTEMPTS,
    Math.max(1, (options.providerRetries ?? 0) + 1),
  );
  for (const provider of chain) {
    // An aborted execution signal must not start another provider call.
    if (options.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    // Circuit breaker: skip providers whose cooldown has not expired.
    if (isProviderInCooldown(provider)) {
      failover.push(provider);
      laneFailures.push({ provider, status: null, message: "skipped (cooldown)" });
      continue;
    }
    for (let sameAttempt = 0; sameAttempt < sameProviderAttempts; sameAttempt++) {
    attempted++;
    const attemptStartedAt = new Date();
    const attemptIndex = attempted - 1;
    // Hard spend/runaway guard — per-attempt, fail-open.
    if (options.metering) {
      const guard = await checkRunawayGuards({
        userId: options.metering.userId,
        clerkId: options.metering.clerkId,
        feature: String(options.metering.feature ?? "unknown"),
        originalRequestId: meteringRequestId,
        isByok: !!options.userApiKey,
      });
      if (!guard.allowed) {
        throw new SpendGuardError(guard);
      }
    }
    const chunksAtAttemptStart = _chunks.length;
    try {
      const chunksBefore = _chunks.length;
      let result: { provider: LLMProvider; model: string; latencyMs: number; failover: LLMProvider[]; finishReason?: string };
      if (provider === "gemini") {
        result = await streamViaGemini(
          { prompt, systemPrompt, task, opts: providerOptions },
          wrappedOnChunk,
          t0,
          failover,
          onReasoning,
        );
      } else if (provider === "openai") {
        result = await streamViaOpenAI(
          { prompt, systemPrompt, task, opts: options },
          wrappedOnChunk,
          t0,
          failover,
          timeoutMs,
        );
      } else if (provider === "groq" || provider === "groq-whisper") {
        result = await streamViaGroq(
          provider,
          { prompt, systemPrompt, task, opts: options },
          wrappedOnChunk,
          t0,
          failover,
          timeoutMs,
          onReasoning,
        );
      } else if (provider === "ollama") {
        result = await streamViaOllama(
          { prompt, systemPrompt, task, opts: options },
          wrappedOnChunk,
          t0,
          failover,
          timeoutMs,
        );
      } else {
        result = await streamViaOpenRouter(
          provider,
          { prompt, systemPrompt, task, opts: providerOptions },
          wrappedOnChunk,
          t0,
          failover,
          timeoutMs,
          onReasoning,
        );
      }
      // A stream that completed cleanly but produced no usable content is
      // a provider failure — fail over rather than reporting empty success.
      if (!_chunks.slice(chunksBefore).join("").trim()) {
        emptyProviders.push(provider);
        throw new EmptyProviderResponseError(
          provider,
          result.model,
          result.finishReason ? `finish_reason=${result.finishReason}` : undefined,
        );
      }
      markProviderSuccess(result.provider, result.model);
      logLLMCall({
        prompt,
        systemPrompt,
        output: _chunks.join(""),
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
        failover: result.failover,
        metadata: options.evalMetadata ?? {},
      });
      recordLLMCall({
        provider: result.provider,
        model: result.model,
        task,
        status: "success",
        latencyMs: result.latencyMs,
        failoverFrom: result.failover.length > 0 ? result.failover : undefined,
      });
      // Canonical metering: streams don't report token usage, so estimate
      // with the same chars/4 heuristic the billing path uses. Estimates are
      // labeled by the heuristic — actuals preferred when available.
      const streamedText = _chunks.join("");
      meterLlmAttempt({
        options,
        provider: result.provider,
        model: result.model,
        status: "success",
        promptTokens: Math.ceil(((systemPrompt ?? "") + prompt).length / 4),
        completionTokens: Math.ceil(streamedText.length / 4),
        requestId: meteringRequestId,
        attemptIndex,
        startedAt: attemptStartedAt,
      });
      return {
        ...result,
        // The successful attempt is the ONE billable event for this logical
        // action. Charge paths must reuse its idempotency key.
        metering: {
          requestId: meteringRequestId,
          billableIdempotencyKey: `metering:llm:${meteringRequestId}`,
        },
      };
    } catch (err) {
      // An explicit caller abort is not a provider failure — surface it
      // immediately instead of failing over to the next provider.
      if (options.signal?.aborted) {
        throw err instanceof Error
          ? err
          : new DOMException("The operation was aborted.", "AbortError");
      }
      lastErr = err;
      const isProviderError = err instanceof ProviderError;
      const lf = laneFailure(provider, err);
      const lfIdx = laneFailures.findIndex((x) => x.provider === provider);
      if (lfIdx >= 0) laneFailures[lfIdx] = lf; else laneFailures.push(lf);
      recordLLMCall({
        provider,
        model: "unknown",
        task,
        status: "error",
        latencyMs: Date.now() - t0,
        failoverFrom: failover.length > 0 ? failover : undefined,
      });
      // Canonical metering: failed stream attempts are recorded too.
      meterLlmAttempt({
        options,
        provider,
        model: "unknown",
        status: "failed",
        requestId: meteringRequestId,
        attemptIndex,
        error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
        startedAt: attemptStartedAt,
      });
      // Record a bounded cooldown for the failed lane so the next request
      // fails over immediately and the lane is probed again after recovery.
      if (isProviderError && err.recordHealth) {
        markProviderFailure(provider, err.status, err.retryAfterMs);
      }
      // Retry the SAME lane on transient failure (429 rate limit, 5xx,
      // network) with backoff — only when nothing was emitted yet, so a
      // retry can never duplicate partial output. Then fail over.
      const emittedThisAttempt = _chunks.length > chunksAtAttemptStart;
      if (
        isProviderError && err.isRetryable && !emittedThisAttempt &&
        sameAttempt + 1 < sameProviderAttempts && !options.signal?.aborted
      ) {
        await sleepWithAbort(
          providerRetryDelayMs(sameAttempt, options.providerRetryDelayMs),
          options.signal,
        );
        continue;
      }
      break;
    }
    }
    failover.push(provider);
  }
  if (attempted > 0 && emptyProviders.length === attempted) {
    throw new AllProvidersEmptyError(emptyProviders);
  }
  void lastErr;
  throw new AllProvidersFailedError("streaming ", laneFailures);
}

/**
 * V1 streaming Gemini stepdown (D3): candidate models for one streaming
 * attempt, in order. The requested model goes first; on a 429/quota
 * failure the SAME call steps down to flash-lite before streamText
 * fails over to the next provider — the V2 agent lane's per-model
 * rate-limit doctrine (provider-registry marks gemini
 * perModelRateLimits: a saturated model cools only itself, because the
 * free tier meters quota per model and the lite pool stays usable).
 * Proven gap: 2026-11-17 19:36 a plain chat turn exhausted the whole
 * V1 chain while the V2 lion run had succeeded at 19:12 via exactly
 * this stepdown. No lighter rung exists when the requested model IS
 * flash-lite, so the ladder is a single entry then.
 */
function geminiStreamCandidates(requested: string): string[] {
  return geminiModelCandidates(requested);
}

async function streamViaGemini(
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  onReasoning?: (text: string) => void,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  const requestedModel =
    p.opts.modelOverride?.["gemini"] ?? DEFAULT_MODELS["gemini"];
  const visionModels = p.opts.images?.length
    ? getEligibleModels({ vision: true, text: true }).filter((model) => model.provider === "gemini")
      .map((model) => model.providerModelId)
    : null;
  const allCandidates = visionModels
    ? [...new Set([requestedModel, ...visionModels])].filter((model) => visionModels.includes(model))
    : geminiStreamCandidates(requestedModel);
  const candidates = allCandidates.filter((model) => !isModelInCooldown("gemini", model));
  if (candidates.length === 0) {
    throw new ProviderError("gemini", 429, "All Gemini models are cooling down", {
      recordHealth: false,
    });
  }
  let lastErr: ProviderError | null = null;
  for (const modelName of candidates) {
    // A stepdown is only clean before any text reached the caller:
    // restarting on another model after chunks streamed would duplicate
    // the prefix, so a post-output failure keeps today's failover.
    let emitted = false;
    const trackingOnChunk = (text: string) => {
      emitted = true;
      onChunk(text);
    };
    try {
      const result = await streamViaGeminiModel(
        p,
        trackingOnChunk,
        t0,
        failover,
        onReasoning,
        modelName,
      );
      markProviderSuccess("gemini", modelName);
      return result;
    } catch (err) {
      // A caller abort is not a quota failure — surface it untouched.
      if (p.opts.signal?.aborted) throw err;
      const providerErr = toGeminiProviderError(err);
      lastErr = providerErr;
      if (emitted || !isGeminiStepdownStatus(providerErr.status)) {
        throw providerErr;
      }
      markProviderFailure("gemini", providerErr.status, providerErr.retryAfterMs, modelName);
      // 429 / 404 / 400 before any output: step down to the next Gemini
      // candidate within this same call instead of failing the provider.
    }
  }
  if (lastErr) {
    const modelOnly = lastErr.status === 404 || lastErr.status === 400;
    throw new ProviderError("gemini", lastErr.status, lastErr.message, {
      retryAfterMs: lastErr.retryAfterMs,
      recordHealth: !modelOnly,
    });
  }
  throw new ProviderError("gemini", null, "Gemini streaming failed");
}

type VisionInputPart = { fileData: { mimeType: string; fileUri: string } } |
  { inlineData: { mimeType: string; data: string } };

function visionParts(images: string[]): VisionInputPart[] {
  const parts: VisionInputPart[] = [];
  for (const part of toGeminiContent({
    role: "user", content: "",
    images: images.filter((url) => /^(https?:\/\/|data:image\/)/i.test(url)),
  }).parts) {
    if (part.fileData) parts.push({ fileData: part.fileData });
    if (part.inlineData) parts.push({ inlineData: part.inlineData });
  }
  return parts;
}

async function streamViaGeminiModel(
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  onReasoning: ((text: string) => void) | undefined,
  modelName: string,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  const genAI = getGenAI();
  if (!genAI) throw new ProviderError("gemini", null, "GEMINI_API_KEY not set");
  const model = genAI.getGenerativeModel({ model: modelName });
  const fitted = fitProviderPrompt("gemini", p.prompt, p.systemPrompt, p.opts.maxTokens);
  const fullPrompt = fitted.systemPrompt
    ? `${fitted.systemPrompt}\n\n${fitted.prompt}`
    : fitted.prompt;
  const input = p.opts.images?.length ? {
    contents: [{ role: "user", parts: [{ text: fullPrompt }, ...visionParts(p.opts.images)] as Part[] }],
    generationConfig: geminiGenerationConfig({ maxTokens: fitted.maxTokens ?? 2_048, temperature: p.opts.temperature }),
  } : fullPrompt;
  const result = await model.generateContentStream(input, { signal: p.opts.signal });
  let finishReason: string | undefined;
  for await (const chunk of result.stream) {
    if (p.opts.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    // Gemini 2.5 thinking models emit thought parts separately from text.
    // chunk.text() concatenates only the non-thought text parts, so we also
    // inspect parts for thoughtSignature/thought markers when present.
    const t = chunk.text();
    if (t) onChunk(t);
    try {
      const fr = (chunk as { candidates?: Array<{ finishReason?: string }> })
        .candidates?.[0]?.finishReason;
      if (fr) finishReason = fr;
    } catch {
      // finish-reason extraction is best-effort; ignore shape mismatches
    }
    if (onReasoning) {
      try {
        const parts = (chunk as { candidates?: Array<{ content?: { parts?: Array<{ thought?: boolean; text?: string }> } }> })
          .candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (part.thought && part.text) onReasoning(part.text);
        }
      } catch {
        // thought extraction is best-effort; ignore shape mismatches
      }
    }
  }
  return {
    provider: "gemini",
    model: modelName,
    latencyMs: Date.now() - t0,
    failover,
    finishReason,
  };
}

async function streamViaOpenRouter(
  provider: LLMProvider,
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  timeoutMs: number,
  onReasoning?: (text: string) => void,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  if (!OPENROUTER_KEY)
    throw new ProviderError(provider, null, "OPENROUTER_API_KEY not set");
  const modelName =
    p.opts.modelOverride?.[provider] ?? DEFAULT_MODELS[provider];
  const fitted = fitProviderPrompt(provider, p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    stream: true,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: p.opts.images?.length ? [
        { type: "text", text: fitted.prompt },
        ...visionParts(p.opts.images).map((part) => ({ type: "image_url", image_url: {
          url: "fileData" in part ? part.fileData.fileUri
            : `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
        } })),
      ] : fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;

  const res = await fetchWithTimeout(
    `${OPENROUTER_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENROUTER_KEY}`,
        "HTTP-Referer": SITE_URL,
        "X-Title": "LiTT",
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
    p.opts.signal,
  );

  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => "");
    const retryAfterMs = parseRetryAfterMs(res);
    throw new ProviderError(
      provider,
      res.status,
      `OpenRouter stream ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs },
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  // Cancel the HTTP stream promptly on a caller abort — real cancellation,
  // not just ignoring the remaining chunks. Check `aborted` first: an
  // already-aborted signal never re-fires the listener, and skipping this
  // would leave reader.read() hanging forever.
  const abortReader = () => { void reader.cancel().catch(() => {}); };
  if (p.opts.signal?.aborted) {
    abortReader();
  } else {
    p.opts.signal?.addEventListener("abort", abortReader, { once: true });
  }
  let buffer = "";
  let finishReason: string | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE lines separated by \n\n
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) onChunk(delta.content);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        // OpenRouter emits `reasoning` on reasoning models (DeepSeek-R1,
        // Qwen3 thinking, etc.). Forward it separately so the UI can show
        // a "Thinking…" trace alongside the final answer.
        if (onReasoning && delta?.reasoning) onReasoning(delta.reasoning);
      } catch {
        // ignore malformed chunk
      }
    }
  }
  p.opts.signal?.removeEventListener("abort", abortReader);
  if (p.opts.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  return { provider, model: modelName, latencyMs: Date.now() - t0, failover, finishReason };
}

/* ------------------------------------------------------------------ */
/*  Ollama (local) implementations                                      */
/* ------------------------------------------------------------------ */

/** Local model probe (5min TTL, 4s probe budget) — same policy as
 *  llm-tool-calling.ts's probeOllamaModels so both routers agree. The
 *  tool-capable family rule + preferred pick order live in
 *  ./litt-intelligence/ollama-shared. */
const OLLAMA_PROBE_TTL_MS = 5 * 60_000;
const OLLAMA_PROBE_TIMEOUT_MS = 4_000;
let _llmOllamaProbeCache: { at: number; models: string[] } | null = null;

async function probeLlmOllamaModels(
  endpoint: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  if (_llmOllamaProbeCache && Date.now() - _llmOllamaProbeCache.at < OLLAMA_PROBE_TTL_MS) {
    return _llmOllamaProbeCache.models;
  }
  const res = await fetchWithTimeout(
    `${endpoint}/api/tags`,
    { method: "GET" },
    Math.min(timeoutMs, OLLAMA_PROBE_TIMEOUT_MS),
    signal,
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError("ollama", res.status, `Ollama /api/tags ${res.status}: ${txt.slice(0, 120)}`);
  }
  const data = (await res.json()) as { models?: Array<{ name?: string }> };
  const models = (data.models ?? [])
    .map((m) => m.name)
    .filter((n): n is string => !!n);
  _llmOllamaProbeCache = { at: Date.now(), models };
  return models;
}

function pickLlmOllamaModel(available: string[], modelOverride?: string): string | null {
  // The placeholder hints (default / DEFAULT_MODELS value) are advisory —
  // resolve them against the live catalog rather than posting them as a
  // model name Ollama doesn't have. An explicit pin travels on the wire as
  // "ollama/<tag>" — strip the prefix; Ollama only knows bare tags.
  if (modelOverride && modelOverride !== "auto" && modelOverride !== DEFAULT_MODELS.ollama) {
    // Honour the pin only when /api/tags actually reports it — never
    // silently swap a requested local model onto another one (same rule
    // as the V2 router's model_unavailable path).
    const tag = modelOverride.replace(/^ollama\//, "");
    return available.includes(tag) ? tag : null;
  }
  const override = process.env.OLLAMA_MODEL;
  if (override) return override;
  // Prefer the fast local tool build: on CPU-heavy hosts a full hermes
  // variant measured >300s per call while litt-hermes-fast answered in
  // ~73s — the tail must pick a usable model, not just a nominally
  // capable one (same priority order as pickOllamaModel).
  return preferredLocalToolModel(available) ?? available[0] ?? null;
}

/** Honest distinction between "Ollama has no models" and "the pinned model
 *  isn't loaded" — the two failures need different user recovery paths. */
function ollamaNoModelMessage(available: string[], modelOverride?: string): string {
  const pin = modelOverride?.replace(/^ollama\//, "");
  if (pin && pin !== "auto" && available.length > 0 && !available.includes(pin)) {
    return `Pinned local model not loaded in Ollama: ${pin}`;
  }
  return "No local models loaded in Ollama";
}

/** Local inference legitimately needs a much wider budget than the shared
 *  60s stream default: a cold model load plus a real single-page build
 *  measured ~117s on CPU-heavy hosts, and planBasicRoutes already allows
 *  300s for this provider. Exceeding the caller's cloud timeout here is
 *  deliberate — the tail must not silently lose to a cloud attempt that
 *  would have died at timeout anyway (per-route cap only). */
function ollamaAttemptTimeoutMs(timeoutMs: number): number {
  return Math.max(timeoutMs, Number(process.env.OLLAMA_TIMEOUT_MS) || 300_000);
}

async function generateViaOllama(
  p: GenerateParams,
  timeoutMs: number,
): Promise<{ text: string; usage?: LLMUsage; model: string }> {
  const endpoint = resolveOllamaEndpoint((key) => process.env[key]);
  const available = await probeLlmOllamaModels(endpoint, timeoutMs, p.opts.signal);
  const modelName = pickLlmOllamaModel(available, p.opts.modelOverride?.ollama);
  if (!modelName) {
    throw new ProviderError("ollama", null, ollamaNoModelMessage(available, p.opts.modelOverride?.ollama));
  }

  // Serialize model loads across every LiTT process on this host (cold
  // path only — warm path is a single cheap /api/ps). See @litt/models.
  await ensureOllamaModelResident(endpoint, modelName, {
    keepAlive: ollamaKeepAliveSetting(),
    signal: p.opts.signal,
  });

  // Small-context budget: on ":Nk" models (N ≤ 8K) cap the response at a
  // quarter of the window when the caller didn't set max_tokens, so
  // prompt + tools + transcript + output share one window.
  const numPredict = p.opts.maxTokens ?? ollamaOutputTokenBudget(modelName) ?? undefined;

  const res = await fetchWithTimeout(
    `${endpoint}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelName,
        stream: false,
        // Keep the local model resident between chat turns — Ollama's
        // default ~5m unload forced a multi-GB reload on every step.
        keep_alive: ollamaKeepAliveSetting(),
        messages: [
          ...(p.systemPrompt ? [{ role: "system", content: p.systemPrompt }] : []),
          { role: "user", content: p.prompt },
        ],
        options: {
          ...(numPredict ? { num_predict: numPredict } : {}),
          ...(p.opts.temperature !== undefined ? { temperature: p.opts.temperature } : {}),
          ...(p.opts.stop?.length ? { stop: p.opts.stop } : {}),
        },
      }),
    },
    ollamaAttemptTimeoutMs(timeoutMs),
    p.opts.signal,
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      "ollama",
      res.status,
      `Ollama chat ${res.status}: ${txt.slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as {
    message?: { content?: string };
    prompt_eval_count?: number;
    eval_count?: number;
  };
  const text = data.message?.content ?? "";
  return {
    text,
    model: modelName,
    usage: text
      ? {
          prompt: data.prompt_eval_count ?? 0,
          completion: data.eval_count ?? 0,
          total: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
        }
      : undefined,
  };
}

/** Stream from local Ollama via its OpenAI-compatible /v1 endpoint so the
 *  same SSE parser as streamViaOpenRouter applies. No Authorization header:
 *  Ollama is local and unauthenticated. */
async function streamViaOllama(
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  timeoutMs: number,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  const endpoint = resolveOllamaEndpoint((key) => process.env[key]);
  const available = await probeLlmOllamaModels(endpoint, timeoutMs, p.opts.signal);
  const modelName = pickLlmOllamaModel(available, p.opts.modelOverride?.ollama);
  if (!modelName) {
    throw new ProviderError("ollama", null, ollamaNoModelMessage(available, p.opts.modelOverride?.ollama));
  }

  // Serialize model loads across LiTT processes (same gate as
  // generateViaOllama and the V2 tool-calling lane).
  await ensureOllamaModelResident(endpoint, modelName, {
    keepAlive: ollamaKeepAliveSetting(),
    signal: p.opts.signal,
  });

  const body: Record<string, unknown> = {
    model: modelName,
    stream: true,
    // Keep the local model resident between chat turns (same policy as
    // generateViaOllama / the V2 tool-calling lane).
    keep_alive: ollamaKeepAliveSetting(),
    messages: [
      ...(p.systemPrompt ? [{ role: "system", content: p.systemPrompt }] : []),
      { role: "user", content: p.prompt },
    ],
  };
  // Small-context response budget — same policy as generateViaOllama.
  const maxTokens = p.opts.maxTokens ?? ollamaOutputTokenBudget(modelName) ?? undefined;
  if (maxTokens) body.max_tokens = maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;

  const res = await fetchWithTimeout(
    `${endpoint}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    ollamaAttemptTimeoutMs(timeoutMs),
    p.opts.signal,
  );

  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      "ollama",
      res.status,
      `Ollama stream ${res.status}: ${txt.slice(0, 200)}`,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const abortReader = () => { void reader.cancel().catch(() => {}); };
  if (p.opts.signal?.aborted) {
    abortReader();
  } else {
    p.opts.signal?.addEventListener("abort", abortReader, { once: true });
  }
  let buffer = "";
  let finishReason: string | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) onChunk(delta.content);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      } catch {
        // ignore malformed chunk
      }
    }
  }
  p.opts.signal?.removeEventListener("abort", abortReader);
  if (p.opts.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  return { provider: "ollama", model: modelName, latencyMs: Date.now() - t0, failover, finishReason };
}

async function streamViaOpenAI(
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  timeoutMs: number,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  if (!OPENAI_KEY) {
    throw new ProviderError("openai", null, "OPENAI_API_KEY not set");
  }
  const modelName =
    p.opts.modelOverride?.openai ?? DEFAULT_MODELS.openai;
  const fitted = fitProviderPrompt("openai", p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    stream: true,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;

  const res = await fetchWithTimeout(
    `${OPENAI_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
    p.opts.signal,
  );

  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      "openai",
      res.status,
      `OpenAI stream ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs: parseRetryAfterMs(res) },
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const abortReader = () => { void reader.cancel().catch(() => {}); };
  if (p.opts.signal?.aborted) {
    abortReader();
  } else {
    p.opts.signal?.addEventListener("abort", abortReader, { once: true });
  }
  let buffer = "";
  let finishReason: string | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const choice = json.choices?.[0];
        const content = choice?.delta?.content;
        if (content) onChunk(content);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      } catch {
        // Ignore malformed chunks and continue consuming the stream.
      }
    }
  }
  p.opts.signal?.removeEventListener("abort", abortReader);
  if (p.opts.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  return {
    provider: "openai",
    model: modelName,
    latencyMs: Date.now() - t0,
    failover,
    finishReason,
  };
}

async function streamViaGroq(
  provider: LLMProvider,
  p: GenerateParams,
  onChunk: (text: string) => void,
  t0: number,
  failover: LLMProvider[],
  timeoutMs: number,
  onReasoning?: (text: string) => void,
): Promise<{
  provider: LLMProvider;
  model: string;
  latencyMs: number;
  failover: LLMProvider[];
  finishReason?: string;
}> {
  if (!GROQ_KEY)
    throw new ProviderError(provider, null, "GROQ_API_KEY not set");
  const modelName =
    p.opts.modelOverride?.[provider] ?? DEFAULT_MODELS[provider];
  const fitted = fitProviderPrompt(provider, p.prompt, p.systemPrompt, p.opts.maxTokens);
  const body: Record<string, unknown> = {
    model: modelName,
    stream: true,
    messages: [
      ...(fitted.systemPrompt ? [{ role: "system", content: fitted.systemPrompt }] : []),
      { role: "user", content: fitted.prompt },
    ],
  };
  if (p.opts.maxTokens || fitted.trimmedChars > 0) body.max_tokens = fitted.maxTokens;
  if (p.opts.temperature !== undefined) body.temperature = p.opts.temperature;

  const res = await fetchWithTimeout(
    `${GROQ_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_KEY}`,
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
    p.opts.signal,
  );

  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => "");
    throw new ProviderError(
      provider,
      res.status,
      `Groq stream ${res.status}: ${txt.slice(0, 200)}`,
      { retryAfterMs: parseRetryAfterMs(res) },
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const abortReader = () => { void reader.cancel().catch(() => {}); };
  if (p.opts.signal?.aborted) {
    abortReader();
  } else {
    p.opts.signal?.addEventListener("abort", abortReader, { once: true });
  }
  let buffer = "";
  let finishReason: string | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) onChunk(delta.content);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (onReasoning && delta?.reasoning) onReasoning(delta.reasoning);
      } catch {
        // ignore malformed chunk
      }
    }
  }
  p.opts.signal?.removeEventListener("abort", abortReader);
  if (p.opts.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  return { provider, model: modelName, latencyMs: Date.now() - t0, failover, finishReason };
}

/* ------------------------------------------------------------------ */
/*  Health check — useful for the /api/llm/health route                */
/* ------------------------------------------------------------------ */
export interface LLMHealth {
  gemini: { available: boolean; model: string };
  groq: { available: boolean; model: string };
  openai: { available: boolean; model: string };
  openrouter: { available: boolean; model: string };
  preferFree: boolean;
  primary: LLMProvider;
}

export function llmHealth(): LLMHealth {
  return {
    gemini: { available: !!GEMINI_KEY, model: DEFAULT_MODELS.gemini },
    groq: { available: !!GROQ_KEY, model: DEFAULT_MODELS.groq },
    openai: { available: !!OPENAI_KEY, model: DEFAULT_MODELS.openai },
    openrouter: {
      available: !!OPENROUTER_KEY,
      model: DEFAULT_MODELS["openrouter-free"],
    },
    preferFree: !OPENAI_KEY && !GEMINI_KEY,
    primary: defaultChain("chat", {})[0],
  };
}
