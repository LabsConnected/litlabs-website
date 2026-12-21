/**
 * Provider Registry + Basic Route Planner
 *
 * Provider-neutral routing for tool-calling LLM requests. OpenRouter is one
 * branch, not the backbone. The planner selects eligible routes for a request
 * based on:
 *   - cost policy        (Basic = FREE_MANAGED + LOCAL; USER_FUNDED only when
 *                         the user explicitly supplies a key; never LITT_PAID)
 *   - capabilities       (tools / vision / structured output / coding)
 *   - credential state   (env-resolved; secrets are never stored on routes)
 *   - provider health    (process-local circuit breaker: healthy / degraded /
 *                         cooldown / disabled)
 *   - quota state        (429 → limited, 402 → exhausted)
 *   - model hint         (user-selected model is a preference, not a pin)
 *
 * Ordering is a preference, not a fixed sequence: health and eligibility
 * filter first, then the base preference order applies. Degraded providers
 * are still eligible but rank after healthy ones.
 *
 * Failure classification is provider-neutral. The two scopes matter:
 *   - "provider" scope (401, 402, provider-403, 408/timeout, 429, 5xx,
 *     network) stops the WHOLE provider for this call and updates the
 *     circuit breaker — no more models are tried behind the same account.
 *   - "model" scope (400, 404, model-403) skips only that model inside the
 *     provider's own candidate list.
 *
 * This module contains NO secret values — only env-var names and presence
 * checks. Diagnostics report PRESENT/ABSENT, never key material.
 */

import "server-only";

import { resolveOllamaEndpoint } from "@litt/models";
import { ollamaRouteEligible } from "./ollama-shared";
import {
  findModelRecord,
  getEligibleModels,
  resolveRegistryModel,
  validateEnvOverride,
} from "./model-registry";

// ─── Types ────────────────────────────────────────────────────────

export type CostClass = "FREE_MANAGED" | "LOCAL" | "USER_FUNDED" | "LITT_PAID";

export type ProviderHealthState = "healthy" | "degraded" | "cooldown" | "disabled";

export type CredentialState = "available" | "missing" | "invalid" | "not_required";

export type QuotaState = "available" | "limited" | "exhausted" | "unknown";

export interface ProviderCapabilities {
  tools: boolean;
  /** Explicit names for the capability contract used by agent routing. */
  supportsTools?: boolean;
  supportsNativeToolCalls?: boolean;
  vision: boolean;
  supportsVision?: boolean;
  structuredOutput: boolean;
  supportsStructuredOutput?: boolean;
  supportsStreaming?: boolean;
  coding: boolean;
}

export interface ProviderHealth {
  state: ProviderHealthState;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  cooldownUntil?: number;
  consecutiveFailures: number;
  /** Sanitized failure class that produced the current state (no secrets). */
  reason?: string;
}

export type FailureClass =
  | "auth_invalid" // 401 — credential revoked/invalid
  | "billing" // 402 — account credits/quota exhausted
  | "forbidden" // 403 — provider- or model-level rejection
  | "model_unavailable" // 400/404 — request/model rejected
  | "rate_limited" // 429 — honour Retry-After when present
  | "timeout" // 408 or local per-attempt timeout
  | "server_error" // 5xx
  | "bad_response" // malformed/empty provider payload
  | "tool_call_parse_failed" // model emitted text-format tool markup, not a structured call
  | "network" // fetch threw before a response
  | "aborted" // upstream/client abort — not a provider failure
  | "budget_exhausted"; // agent deadline — not a provider failure

export interface ProviderFailure {
  class: FailureClass;
  /** "provider" stops the provider for this call; "model" skips only the model. */
  scope: "provider" | "model";
  httpStatus?: number;
  retryAfterMs?: number;
  /** Sanitized — never contains request bodies, headers, or secrets. */
  message: string;
}

/** One eligible provider in the route plan. Secret-free by construction. */
export interface PlannedProvider {
  provider: string;
  adapter: "gemini" | "openai-compatible" | "ollama";
  costClass: CostClass;
  capabilities: ProviderCapabilities;
  /** Ordered candidate models within the provider (model-scope failures advance). */
  models: string[];
  /** Hard cap on a single provider attempt. */
  timeoutMs: number;
  /** See ProviderDef.perModelRateLimits. */
  perModelRateLimits?: boolean;
  /** See ProviderDef.requestTokenCeiling. */
  requestTokenCeiling?: number;
  /** See ProviderDef.contextWindows. */
  contextWindows?: Record<string, number>;
  /** See ProviderDef.strictToolCallIds. */
  strictToolCallIds?: boolean;
  health: ProviderHealthState;
  credentialState: CredentialState;
}

export interface RouteRequirements {
  tools: boolean;
  vision?: boolean;
  structuredOutput?: boolean;
  coding?: boolean;
  minContext?: number;
  /**
   * BUILD runs only: the initial model selection must start on a proven
   * file writer (registry reliableFileWriting). Chat-only or unproven
   * writers (e.g. cohere/north-mini-code:free) are excluded from the
   * attempt list up front, so a BUILD never starts on them and waits for
   * the 3-step demotion guard to rule them out. The demotion guard stays
   * as the safety net for mid-run degradation of the proven models.
   */
  reliableFileWriting?: boolean;
  /**
   * First step of a BUILD run (approval latency, Larry 2026-12-13):
   * the local route gets a short attempt cap so a slow local model
   * cannot stack 150s ahead of the cloud fallback before the user
   * even sees an approval card. Local still goes first; it just has
   * 30s to prove it on step one.
   */
  fastFirstStep?: boolean;
}

export interface RoutePlanOptions {
  /** User-facing model hint (e.g. the Studio model picker value). A preference,
   *  never a pin — paid or credential-less targets are ignored for Basic. */
  model?: string;
  /** BYOK: user-supplied key. Its presence opts the request into USER_FUNDED. */
  userApiKey?: string;
  /** BYOK: which provider the user's key belongs to. */
  byokProvider?: "openai" | "openai-compatible";
  /** BYOK: model override on the user's own account. */
  byokModel?: string;
  /** BYOK: base URL for openai-compatible endpoints. */
  byokBaseUrl?: string;
  /**
   * P1: Server-derived entitlement for managed paid providers.
   * NEVER accepted from client request input — must be derived from
   * the authenticated user's plan/owner status server-side.
   * When true, LITT_PAID providers (managed OpenAI) are eligible.
   * Default: false (deny).
   */
  allowLittPaidProviders?: boolean;
}

export interface RoutePlan {
  providers: PlannedProvider[];
  /** Providers that exist but were excluded, with a safe reason. */
  excluded: Array<{ provider: string; reason: string }>;
  /** Non-null when the requested model hint could not be honoured under the
   *  Basic cost policy (e.g. a paid OpenRouter slug). */
  droppedModelHint?: string;
}

// ─── Error carrying a classified provider failure ─────────────────

/** Thrown by adapters for HTTP/transport failures, pre-classified. */
export class ProviderAttemptError extends Error {
  constructor(
    public readonly provider: string,
    public readonly model: string,
    public readonly failure: ProviderFailure,
  ) {
    super(`${provider}/${model}: ${failure.message}`);
    this.name = "ProviderAttemptError";
  }
}

// ─── Provider definitions ─────────────────────────────────────────

const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;

/** Tool-capable OpenRouter :free models. The canonical model registry owns
 *  ordering and eligibility (capability-verified, health-aware); the legacy
 *  candidates below stay as tail fallbacks for routes the registry does not
 *  manage yet. "qwen/qwen3-coder:free" is deliberately NOT listed — it 404s
 *  in prod (Sep 2026). */
const OPENROUTER_LEGACY_TAIL_MODELS = [
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  // gemma-4-26b-a4b-it replaces nex-agi/nex-n2.5-pro:free — delisted
  // upstream (404s on every attempt, verified against the live OpenRouter
  // catalog Oct 2026).
  "google/gemma-4-26b-a4b-it:free",
  "openrouter/free",
];

const TOOL_CAPABLE: ProviderCapabilities = {
  tools: true,
  supportsTools: true,
  supportsNativeToolCalls: true,
  vision: false,
  supportsVision: false,
  structuredOutput: true,
  supportsStructuredOutput: true,
  supportsStreaming: true,
  coding: true,
};

interface ProviderDef {
  provider: string;
  adapter: PlannedProvider["adapter"];
  costClass: CostClass;
  capabilities: ProviderCapabilities;
  timeoutMs: number;
  credentialState(): CredentialState;
  models(): string[];
  /**
   * True when the provider meters rate limits per MODEL (Gemini free tier:
   * per-model RPM/RPD; OpenRouter :free: per-model daily/RPM caps; Groq:
   * per-model TPM). A 429 on one model then cools only that model — the
   * provider's sibling quotas remain usable within this call and the next.
   * Providers that meter per-account (OpenAI, Cloudflare, BYOK) keep the
   * provider-scope default.
   */
  perModelRateLimits?: boolean;
  /**
   * Per-request token ceiling for this provider's tier (Groq free tier:
   * 8,000 TPM — and Groq bills the REQUESTED max_tokens against it, so a
   * prompt + declared completion that exceeds the ceiling is rejected as
   * HTTP 413 no matter how long you wait). When set, requests whose
   * estimated size exceeds the ceiling skip this provider's models instead
   * of burning a guaranteed-failed attempt.
   */
  requestTokenCeiling?: number;
  /**
   * Total context window (input + output tokens) per model id, for
   * providers whose models have meaningfully different or small windows.
   * Requests whose adjusted estimate exceeds a model's window are skipped
   * before the attempt — a guaranteed provider 400 that would also poison
   * the model's cooldown. Models absent from the map get no pre-check.
   */
  contextWindows?: Record<string, number>;
  /**
   * True when the provider rejects tool_call ids outside a strict format
   * (Cloudflare Workers AI: [A-Za-z0-9], length 9 — prod-verified 400
   * "Tool call id was 44-mcs4r1 but must be a-z, A-Z, 0-9, with a length
   * of 9"). The serializer normalizes ids per request when set.
   */
  strictToolCallIds?: boolean;
}

function envPresent(...names: string[]): boolean {
  return names.some((n) => !!process.env[n]);
}

function openRouterModels(requirements?: RouteRequirements): string[] {
  // Registry-first ordering: capability-verified, health-aware models by
  // priority (qwen3.8-27b:free, gemma-4-31b-it:free, ...). Legacy free
  // candidates the registry does not manage stay as tail fallbacks; the
  // auto-router (openrouter/free) stays last — it picks small random models
  // that fail to emit tool calls (and is filtered out entirely when the
  // caller requires tools).
  //
  // BUILD initial selection (requirements.reliableFileWriting): only proven
  // file writers are listed — chat-only/unproven registry models and the
  // unknown legacy tail are excluded so a BUILD never starts on a model
  // that can read but never writes.
  const requireWriters = requirements?.reliableFileWriting === true;
  const registryIds = getEligibleModels({ tools: true, reliableFileWriting: requireWriters })
    .filter((r) => r.provider === "openrouter")
    .map((r) => r.providerModelId);
  const list = [...registryIds];
  if (!requireWriters) {
    for (const m of OPENROUTER_LEGACY_TAIL_MODELS) {
      if (!list.includes(m)) list.push(m);
    }
  }

  // OPENROUTER_MODEL override: validated against the registry, never used
  // as a raw string. Unknown or non-free values are rejected with an
  // explicit structured warning and the registry defaults are used.
  const override = (process.env.OPENROUTER_MODEL ?? "").trim();
  if (override) {
    if (override === "openrouter/free") {
      const idx = list.indexOf(override);
      if (idx >= 0) list.splice(idx, 1);
      list.unshift(override);
    } else if (override.endsWith(":free")) {
      // BUILD runs additionally require a proven file writer — a chat-only
      // override (e.g. north-mini-code) is rejected for BUILD routing with
      // an explicit warning instead of silently starting a doomed build.
      const check = validateEnvOverride("OPENROUTER_MODEL", override, {
        tools: true,
        reliableFileWriting: requireWriters,
      });
      if (check.valid) {
        const idx = list.indexOf(override);
        if (idx >= 0) list.splice(idx, 1);
        list.unshift(override);
      } else {
        logRegistryWarn("env_override_rejected", {
          envVar: "OPENROUTER_MODEL",
          value: override,
          reason: check.error,
        });
      }
    } else {
      // A paid OPENROUTER_MODEL would violate the Basic cost policy.
      logRegistryWarn("env_override_rejected", {
        envVar: "OPENROUTER_MODEL",
        value: override,
        reason: "not a :free route — paid slugs are refused under the Basic cost policy",
      });
    }
  }
  return list;
}

function geminiAttemptTimeoutMs(): number {
  const configured = Number(process.env.GEMINI_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

function cloudflareAttemptTimeoutMs(): number {
  const configured = Number(process.env.CLOUDFLARE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 120_000;
}

function providerDefs(requirements?: RouteRequirements): ProviderDef[] {
  return [
    {
      provider: "gemini",
      adapter: "gemini",
      costClass: "FREE_MANAGED",
      capabilities: { ...TOOL_CAPABLE, vision: true },
      // Same fix as OpenRouter below: the big file-writing step of a build
      // (~15k-token prompt) legitimately exceeds the shared 30s cap on the
      // free tier — observed timing out mid-build and handing the write to
      // a non-tool-calling fallback. Per-route cap; the agent's absolute
      // deadline still bounds every attempt.
      timeoutMs: geminiAttemptTimeoutMs(),
      credentialState: () =>
        envPresent("GEMINI_API_KEY", "GOOGLE_API_KEY") ? "available" : "missing",
      // Gemini free tier meters RPM/RPD per model — a saturated flash must
      // cool only itself so the lite/pro quota pools stay usable.
      perModelRateLimits: true,
      // Model IDs come from the canonical registry: env overrides are
      // validated (unknown strings rejected with a warning), otherwise the
      // registry defaults. The defaults are the "-latest" aliases plus
      // gemini-3.5-flash-lite (changed 2026-12-20): the pinned 2.5 IDs
      // (gemini-2.5-flash / gemini-2.5-flash-lite) return 404 "no longer
      // available to new users" on the production key — Google limits
      // the 2.5 models to projects that actively used them in the past
      // (prod probe 2026-12-01 recorded on the gemini-flash-lite
      // registry record; re-proven in production logs 2026-12-20).
      // The aliases and 3.5-flash-lite served on that same probe.
      models: () => [
        resolveRegistryModel("GEMINI_PRIMARY_MODEL", "gemini-flash", {
          tools: true,
          reliableFileWriting: true,
        }).providerModelId,
        resolveRegistryModel("GEMINI_LITE_MODEL", "gemini-flash-lite", {
          tools: true,
          reliableFileWriting: true,
        }).providerModelId,
        resolveRegistryModel("GEMINI_FALLBACK_MODEL", "gemini-3.5-flash-lite", {
          tools: true,
          reliableFileWriting: true,
        }).providerModelId,
      ],
    },
    {
      provider: "openrouter",
      adapter: "openai-compatible",
      costClass: "FREE_MANAGED",
      capabilities: TOOL_CAPABLE,
      // Free-tier OpenRouter models legitimately take 40s+ under load — the
      // shared 30s cap timed them out every attempt and churned the
      // provider into cooldown. Per-route cap only; the agent's absolute
      // deadline still bounds every attempt via computeAttemptTimeout.
      timeoutMs: Number(process.env.OPENROUTER_TIMEOUT_MS) || 60_000,
      credentialState: () => (envPresent("OPENROUTER_API_KEY") ? "available" : "missing"),
      // OpenRouter :free models meter daily/RPM caps per model.
      perModelRateLimits: true,
      models: () => openRouterModels(requirements),
    },
    {
      provider: "groq",
      adapter: "openai-compatible",
      costClass: "FREE_MANAGED",
      capabilities: TOOL_CAPABLE,
      timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
      credentialState: () => (envPresent("GROQ_API_KEY") ? "available" : "missing"),
      // Groq meters TPM per model.
      perModelRateLimits: true,
      // Free-tier cap: 8,000 TPM per model — and the DECLARED max_tokens is
      // billed against it, so prompt+max_tokens over the ceiling is a
      // guaranteed HTTP 413 (prod-verified 2026-11-05, golden 41933246698:
      // both gpt-oss models rejected in ~100ms). Requests that cannot fit
      // are skipped before the fetch; raise via env on a paid tier.
      requestTokenCeiling:
        Number(process.env.GROQ_REQUEST_TOKEN_CEILING) || 8_000,
      models: () => [
        process.env.GROQ_MODEL || "openai/gpt-oss-120b",
        // gpt-oss-20b is the live lighter Groq fallback. The llama entries
        // this replaced (3.1-8b-instant, 3.3-70b-versatile) are retired —
        // Groq's live catalog has neither, so the old fallbacks 404'd on
        // every attempt (verified against the live Groq catalog Oct 2026).
        "openai/gpt-oss-20b",
      ],
    },
    {
      provider: "mistral",
      adapter: "openai-compatible",
      costClass: "FREE_MANAGED",
      capabilities: TOOL_CAPABLE,
      timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
      credentialState: () => (envPresent("MISTRAL_API_KEY") ? "available" : "missing"),
      // Mistral free tier meters requests/tokens per model.
      perModelRateLimits: true,
      models: () => [
        process.env.MISTRAL_MODEL || "mistral-small-latest",
        "open-mistral-nemo",
      ],
    },
    {
      provider: "cloudflare",
      adapter: "openai-compatible",
      costClass: "FREE_MANAGED",
      capabilities: TOOL_CAPABLE,
      // Workers AI file-write generations legitimately exceed the shared
      // 30s cap: mistral-small-3.1 produced a 1,695-token files_write call
      // in 31.6s on a TINY prompt (probe 2026-11-18) — with a real ~30k-token
      // build transcript the same step runs past 60s. At 30s the cap killed
      // the ONLY long-context route left after Gemini billing + OpenRouter
      // cooldowns, twice per call, and failed the run (Nov 18 staging).
      // Per-route cap only; the agent's absolute deadline still bounds
      // every attempt via computeAttemptTimeout.
      timeoutMs: cloudflareAttemptTimeoutMs(),
      credentialState: () =>
        envPresent("CLOUDFLARE_ACCOUNT_ID") && envPresent("CLOUDFLARE_AI_API_TOKEN")
          ? "available"
          : "missing",
      // Workers AI context windows (developers.cloudflare.com/workers-ai
      // model pages): llama-3.3-70b-fp8-fast is only 24K total — a ~21K
      // estimate that chars/4 undercounts became a guaranteed 400 at
      // 24,001 actual tokens (staging iter-3, run 42751987160). The
      // mistral-small sibling has a 128K window and becomes the
      // long-context lane once tool-call ids are normalized.
      contextWindows: {
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast": 24_000,
        "@cf/mistralai/mistral-small-3.1-24b-instruct": 128_000,
      },
      strictToolCallIds: true,
      models: () => [
        process.env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        "@cf/mistralai/mistral-small-3.1-24b-instruct",
      ],
    },
    {
      provider: "ollama",
      adapter: "ollama",
      costClass: "LOCAL",
      // Model is resolved at attempt time from /api/tags — the registry
      // advertises tool support only for known tool-capable families.
      capabilities: { tools: true, vision: false, structuredOutput: false, coding: true },
      // Local models need a much wider cap than the shared 30s: a cold
      // load (multi-GB GGUF) plus a real single-page generation measured
      // ~117s on this dev host (CPU-heavy inference). Per-route cap only;
      // the agent deadline still bounds the attempt.
      // Local-first cap 150s: measured first steps sat silent 215-618s
      // (Larry, 2026-12-13) because a 300s Ollama attempt stacked ahead
      // of cloud fallbacks. 150s still covers the ~117s cold generation.
      timeoutMs:
        Number(process.env.OLLAMA_TIMEOUT_MS) ||
        (requirements?.fastFirstStep
          ? 30_000
          : process.env.LITT_LOCAL_FIRST === "1"
            ? 150_000
            : 300_000),
      credentialState: () => "not_required",
      // FR-090: on BUILD runs the reliable-file-writer filter below drops
      // the "auto" sentinel (no registry record), which silently emptied
      // the local route so it was never attempted. Offer the
      // registry-proven local writers instead; a not-installed tag fails
      // model-scoped and the next candidate is tried.
      models: () =>
        process.env.OLLAMA_MODEL
          ? [process.env.OLLAMA_MODEL]
          : requirements?.reliableFileWriting
            ? ["litt-hermes:64k", "litt-coder:32k", "litt-coder:16k"]
            : ["auto"],
    },
    {
      provider: "byok",
      adapter: "openai-compatible",
      costClass: "USER_FUNDED",
      capabilities: TOOL_CAPABLE,
      timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
      // Resolved against RoutePlanOptions.userApiKey in the planner.
      credentialState: () => "missing",
      models: () => [],
    },
    {
      // P1: Managed OpenAI fallback — LAST in route order.
      // Platform-managed credential (OPENAI_API_KEY), NOT user BYOK.
      // Only eligible when allowLittPaidProviders=true (server-derived
      // entitlement: owner or premiumModels). Default: denied.
      provider: "openai",
      adapter: "openai-compatible",
      costClass: "LITT_PAID",
      capabilities: TOOL_CAPABLE,
      timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
      credentialState: () =>
        envPresent("OPENAI_API_KEY") ? "available" : "missing",
      models: () => [
        process.env.OPENAI_MODEL || "gpt-4o",
      ],
    },
  ];
}

// ─── Ollama inclusion rule ────────────────────────────────────────
// Local Ollama is a legitimate zero-cost route when connected, but probing
// localhost on every request of a deployed web server is pointless. Include it
// when explicitly configured, or when running outside a deployed environment.
// The rule itself lives in ./ollama-shared (ollamaRouteEligible) — shared
// with the V1 chain and the health endpoint.

function ollamaIncluded(): boolean {
  return ollamaRouteEligible();
}

// ─── Health store (process-local circuit breaker) ─────────────────

/** Auth/billing/provider-forbidden: long disable with safe re-probe window. */
const DISABLE_COOLDOWN_MS = 30 * 60_000;
/** 429 without a Retry-After hint. */
const RATE_LIMIT_DEFAULT_MS = 60_000;
const RATE_LIMIT_MAX_MS = 10 * 60_000;
/** Provider-stated retry delays are authoritative (Google daily-quota 429s
 *  carry "retry in 9h48m…" hints). Honour them up to one day so an exhausted
 *  quota isn't re-probed every few minutes — a longer silence would just
 *  make the provider look dead with no recovery probe at all. */
const RATE_LIMIT_STATED_MAX_MS = 24 * 60 * 60_000;
/** Repeated transient failures (timeout/network/5xx). */
const TRANSIENT_COOLDOWN_MS = 60_000;
/** A single transient failure degrades; a second consecutive one cools down. */
const DEGRADE_THRESHOLD = 2;
/** Model-scope failures skip that model for a while, provider unaffected. */
const MODEL_COOLDOWN_MS = 10 * 60_000;
/**
 * A model_unavailable verdict (HTTP 404/400 — "model not found", "no
 * longer available to new users") is not a transient state: the provider
 * has stated the model does not exist for this credential, and retrying
 * it minutes later cannot succeed. The proportionate bench below let
 * exactly that recur in run 10 (2026-12-21): gemini-2.5-flash 404'd,
 * served a 60s bench, and led the next builder attempt with the same
 * 404 while the turn burned two 45s timeouts behind it. The bench is
 * therefore effectively the remainder of the process — a restart
 * (deploy) re-probes exactly once, and the fresh verdict re-benches.
 */
const MODEL_UNAVAILABLE_BENCH_MS = 365 * 24 * 60 * 60_000;

const providerHealth = new Map<string, ProviderHealth>();
// "provider:model" → bench state. `failures` counts CONSECUTIVE failures
// with no provider-stated wait (a success, or a gap longer than the full
// cooldown, resets it) so the bench can be proportionate — see
// recordModelFailure.
const modelCooldowns = new Map<
  string,
  { until: number; failures: number; lastFailureAt: number }
>();

function defaultHealth(): ProviderHealth {
  return { state: "healthy", consecutiveFailures: 0 };
}

export function getProviderHealth(provider: string): ProviderHealth {
  const h = providerHealth.get(provider) ?? defaultHealth();
  // Cooldowns and disables are never global-forever: an expired window
  // re-admits the provider for a fresh probe.
  if ((h.state === "cooldown" || h.state === "disabled") && h.cooldownUntil && Date.now() >= h.cooldownUntil) {
    const recovered: ProviderHealth = {
      ...h,
      state: "healthy",
      cooldownUntil: undefined,
      consecutiveFailures: 0,
    };
    providerHealth.set(provider, recovered);
    return recovered;
  }
  return h;
}

export function isModelCoolingDown(provider: string, model: string): boolean {
  const entry = modelCooldowns.get(`${provider}:${model}`);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    modelCooldowns.delete(`${provider}:${model}`);
    return false;
  }
  return true;
}

export function recordProviderSuccess(provider: string): void {
  providerHealth.set(provider, {
    state: "healthy",
    lastSuccessAt: Date.now(),
    consecutiveFailures: 0,
  });
}

export function recordProviderFailure(provider: string, failure: ProviderFailure): void {
  const prev = providerHealth.get(provider) ?? defaultHealth();
  const now = Date.now();
  const consecutive = prev.consecutiveFailures + 1;

  const next: ProviderHealth = {
    ...prev,
    lastFailureAt: now,
    consecutiveFailures: consecutive,
    reason: failure.class,
  };

  switch (failure.class) {
    case "auth_invalid":
    case "billing":
      next.state = "disabled";
      next.cooldownUntil = now + DISABLE_COOLDOWN_MS;
      break;
    case "forbidden":
      if (failure.scope === "provider") {
        next.state = "disabled";
        next.cooldownUntil = now + DISABLE_COOLDOWN_MS;
      }
      break;
    case "rate_limited": {
      const wait = failure.retryAfterMs !== undefined
        ? Math.min(failure.retryAfterMs, RATE_LIMIT_STATED_MAX_MS)
        : Math.min(RATE_LIMIT_DEFAULT_MS, RATE_LIMIT_MAX_MS);
      next.state = "cooldown";
      next.cooldownUntil = now + wait;
      break;
    }
    case "timeout":
    case "network":
    case "server_error":
    case "bad_response":
    case "tool_call_parse_failed":
      next.state = consecutive >= DEGRADE_THRESHOLD ? "cooldown" : "degraded";
      if (next.state === "cooldown") next.cooldownUntil = now + TRANSIENT_COOLDOWN_MS;
      break;
    default:
      break;
  }

  providerHealth.set(provider, next);
}

export function recordModelFailure(
  provider: string,
  model: string,
  retryAfterMs?: number,
  failureClass?: FailureClass,
): void {
  const key = `${provider}:${model}`;
  const now = Date.now();
  const prior = modelCooldowns.get(key);
  // Definitive verdict, definitive bench: a model_unavailable failure
  // (the provider states this model does not exist for the credential)
  // benches the model for the remainder of the process — see
  // MODEL_UNAVAILABLE_BENCH_MS. This check precedes the Retry-After
  // branch: no stated wait can make a nonexistent model exist.
  if (failureClass === "model_unavailable") {
    modelCooldowns.set(key, {
      until: now + MODEL_UNAVAILABLE_BENCH_MS,
      failures: (prior?.failures ?? 0) + 1,
      lastFailureAt: now,
    });
    return;
  }
  // A provider-stated retry delay is authoritative (Google daily-quota 429s
  // carry "retry in 9h48m…" hints): honour it up to the same cap the
  // provider path uses so a saturated model isn't re-probed every 10 min —
  // and so a 20s wait doesn't over-penalise a briefly-limited model.
  if (retryAfterMs !== undefined) {
    modelCooldowns.set(key, {
      until: now + Math.min(retryAfterMs, RATE_LIMIT_STATED_MAX_MS),
      failures: (prior?.failures ?? 0) + 1,
      lastFailureAt: now,
    });
    return;
  }
  // No stated wait: the bench is proportionate, mirroring the provider
  // health doctrine above (a single transient failure degrades; a second
  // consecutive one cools down). The previous flat 10-minute bench for
  // ANY unstated failure let one bad_response from each Gemini model
  // during a single build darken the whole primary family for the next
  // ten minutes — the following journeys inherited the outage and died
  // on free-tier fallbacks (staging acceptance J2, 2026-11-28: no 429,
  // no stated retry-after anywhere in the record; the bench was ours).
  // First consecutive failure: TRANSIENT_COOLDOWN_MS. Second within the
  // full-cooldown window: MODEL_COOLDOWN_MS. A success clears the entry
  // outright (recordModelSuccess), and a failure after the window has
  // fully passed counts as a first failure again.
  const consecutive =
    prior && now - prior.lastFailureAt <= MODEL_COOLDOWN_MS
      ? prior.failures + 1
      : 1;
  const wait =
    consecutive >= DEGRADE_THRESHOLD ? MODEL_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS;
  modelCooldowns.set(key, { until: now + wait, failures: consecutive, lastFailureAt: now });
}

/** A model that just completed a call has proven itself: clear its bench. */
export function recordModelSuccess(provider: string, model: string): void {
  modelCooldowns.delete(`${provider}:${model}`);
}

/** Test seam: clear all circuit-breaker state. */
export function _resetProviderHealthForTests(): void {
  providerHealth.clear();
  modelCooldowns.clear();
}

export interface ProviderDiagnostic {
  state: ProviderHealthState;
  credential: CredentialState;
  costClass: CostClass;
  cooldownUntil?: number;
  consecutiveFailures: number;
  reason?: string;
}

/** Safe diagnostics snapshot — presence/state only, never secrets. */
export function providerDiagnostics(): Record<string, ProviderDiagnostic> {
  const out: Record<string, ProviderDiagnostic> = {};
  for (const def of providerDefs()) {
    const h = getProviderHealth(def.provider);
    out[def.provider] = {
      state: h.state,
      credential: def.credentialState(),
      costClass: def.costClass,
      cooldownUntil: h.cooldownUntil,
      consecutiveFailures: h.consecutiveFailures,
      reason: h.reason,
    };
  }
  return out;
}

// ─── Failure classification ───────────────────────────────────────

function sanitizeBody(text: string): string {
  // Keep a bounded, secret-free snippet for diagnostics. Auth headers and
  // request bodies are never part of provider error payloads we read here,
  // but strip anything that looks like a token just in case.
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-<redacted>")
    .replace(/key-[A-Za-z0-9_-]+/g, "key-<redacted>")
    .replace(/(token|secret|password)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, "$1=<redacted>")
    .slice(0, 300);
}

/** Structured warning line for registry rejections (var name, value, reason). */
function logRegistryWarn(event: string, fields: Record<string, unknown>): void {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.warn(`[model-registry] ${event} ${parts}`);
}

export function parseRetryAfterMs(headers: Headers | null | undefined, bodyText: string): number | undefined {
  const raw = headers?.get("retry-after");
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(raw);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  // OpenRouter/Gemini embed "retryDelay": "17s" or Retry-After inside JSON.
  const m = bodyText.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i) ?? bodyText.match(/retry[-_ ]?after\D{0,12}([\d.]+)\s*s/i);
  if (m) {
    const secs = Number(m[1]);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  }
  return parseRetryInDurationMs(bodyText);
}

/** Google quota bodies say "Please retry in 9h48m52.106458201s" — a compound
 *  h/m/s duration that the Retry-After patterns above don't match. Also used
 *  for thrown-error messages that embed the same text. */
function parseRetryInDurationMs(text: string): number | undefined {
  const m = text.match(/retry\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*([\d.]+)s/i);
  if (!m) return undefined;
  const h = m[1] ? Number(m[1]) : 0;
  const min = m[2] ? Number(m[2]) : 0;
  const s = Number(m[3]);
  if (![h, min, s].every(Number.isFinite)) return undefined;
  return Math.max(0, (h * 3600 + min * 60 + s) * 1000);
}

export function classifyHttpFailure(
  status: number,
  bodyText: string,
  retryAfterMs?: number,
): ProviderFailure {
  const message = sanitizeBody(bodyText) || `HTTP ${status}`;
  switch (status) {
    case 400: {
      // Evidence-based split (Sep 2026 P0): Google returns HTTP 400 — NOT
      // 401 — for dead API keys, with "API key not valid" in the body.
      // Treating every 400 as model_unavailable burned the model cooldown
      // while the dead credential kept failing. Key-shaped 400s disable
      // the provider; everything else stays model-scoped.
      if (/api[_\s-]?key not valid|invalid api[_\s-]?key|api[_\s-]?key.{0,40}invalid/i.test(bodyText)) {
        return { class: "auth_invalid", scope: "provider", httpStatus: status, message };
      }
      return { class: "model_unavailable", scope: "model", httpStatus: status, message };
    }
    case 404:
      return { class: "model_unavailable", scope: "model", httpStatus: status, message };
    case 401:
      return { class: "auth_invalid", scope: "provider", httpStatus: status, message };
    case 402:
      return { class: "billing", scope: "provider", httpStatus: status, message };
    case 403: {
      // Dead/revoked keys sometimes surface as 403 with auth-shaped bodies
      // ("API key not valid", "invalid credential", "unauthenticated").
      // Classify those as auth_invalid so the dead CREDENTIAL is disabled,
      // not the model. A body that names the model stays model-scoped.
      const authShaped =
        /api[_\s-]?key.{0,40}(not valid|invalid|revoked|expired)|invalid[_\s-]?credential|unauthenticated|unauthorized/i.test(
          bodyText,
        );
      const modelShaped = /\bmodel\b|deployment|not.?supported|does not exist/i.test(bodyText);
      if (authShaped && !modelShaped) {
        return { class: "auth_invalid", scope: "provider", httpStatus: status, message };
      }
      // Narrowest proven scope: a body that names the model is a model-level
      // rejection; anything about keys/accounts/permissions is provider-level.
      const modelScoped =
        modelShaped && !/key|credential|account|permission|auth|forbidden to access/i.test(bodyText);
      return {
        class: "forbidden",
        scope: modelScoped ? "model" : "provider",
        httpStatus: status,
        message,
      };
    }
    case 408:
      return { class: "timeout", scope: "provider", httpStatus: status, message };
    case 429:
      return {
        class: "rate_limited",
        scope: "provider",
        httpStatus: status,
        retryAfterMs,
        message,
      };
    default:
      if (status >= 500) {
        return { class: "server_error", scope: "provider", httpStatus: status, message };
      }
      // Unknown non-2xx: treat as model-scoped so we don't disable a provider
      // over an unrecognised rejection.
      return { class: "model_unavailable", scope: "model", httpStatus: status, message };
  }
}

const STATUS_IN_MESSAGE = /\b([1-5]\d\d)\b/;

/** Classify an adapter throw that is NOT a ProviderAttemptError — network
 *  errors, SDK/seam throws that embed a status in the message, timeouts. */
export function classifyThrownFailure(err: unknown): ProviderFailure {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (/timed out after/i.test(msg) || name === "TimeoutError") {
    return { class: "timeout", scope: "provider", message: sanitizeBody(msg) };
  }
  if (/aborted by upstream/i.test(msg)) {
    return { class: "aborted", scope: "provider", message: "aborted by upstream" };
  }
  if (name === "AbortError" || /AbortError|The operation was aborted/i.test(msg)) {
    // AbortError without the upstream marker = per-attempt timeout fired.
    return { class: "timeout", scope: "provider", message: sanitizeBody(msg) };
  }
  if (/429|too many requests|rate.?limit/i.test(msg)) {
    const hinted = parseRetryAfterMs(null, msg);
    const m = msg.match(/(\d+)\s*s(?:econds?)?/i);
    return {
      class: "rate_limited",
      scope: "provider",
      retryAfterMs: hinted ?? (m ? Number(m[1]) * 1000 : undefined),
      message: sanitizeBody(msg),
    };
  }
  const statusMatch = msg.match(STATUS_IN_MESSAGE);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    if (status >= 400 && status < 600) return classifyHttpFailure(status, msg);
  }
  return { class: "network", scope: "provider", message: sanitizeBody(msg) };
}

// ─── Model-hint resolution ────────────────────────────────────────

type ModelHint =
  | { kind: "route"; provider: string; model: string }
  | { kind: "paid"; model: string }
  | { kind: "unsupported-byok"; model: string }
  | null;

function resolveModelHint(model: string | undefined): ModelHint {
  if (!model) return null;
  const m = model.trim();
  if (!m || m === "auto" || m.startsWith("litt-")) return null; // LiTT aliases → auto
  // Explicit local pin: "ollama/<tag>" (the Studio picker's Local section).
  // The tag is passed verbatim — attemptOllama validates it against the
  // live /api/tags probe and fails model-scoped when it isn't loaded.
  if (m.startsWith("ollama/")) {
    const tag = m.slice("ollama/".length).trim();
    return tag ? { kind: "route", provider: "ollama", model: tag } : null;
  }
  if (m === "openrouter/free" || m.endsWith(":free")) return { kind: "route", provider: "openrouter", model: m };
  if (m.startsWith("@cf/")) return { kind: "route", provider: "cloudflare", model: m };
  if (m.startsWith("gemini") && !m.includes("/")) return { kind: "route", provider: "gemini", model: m };
  if (m.startsWith("google/gemini")) return { kind: "route", provider: "gemini", model: m.replace(/^google\//, "") };
  if (/^(llama|mixtral|gemma|whisper|deepseek-r1-distill|qwen|openai\/gpt-oss)/i.test(m) && !m.includes("/")) {
    return { kind: "route", provider: "groq", model: m };
  }
  if (/^(mistral|codestral|pixtral|ministral|open-mistral|open-codestral)/i.test(m) && !m.includes("/")) {
    return { kind: "route", provider: "mistral", model: m };
  }
  if (/^(gpt-|o\d|chatgpt-|openai$)/i.test(m) || m.startsWith("openai/")) {
    return { kind: "route", provider: "byok", model: m.replace(/^openai\//, "") };
  }
  if (/^claude|^anthropic\//i.test(m)) return { kind: "unsupported-byok", model: m };
  if (m.includes("/")) return { kind: "paid", model: m }; // vendor/model slug → OpenRouter paid
  return null; // unknown → auto
}

// ─── Route planning ───────────────────────────────────────────────

export function planBasicRoutes(
  requirements: RouteRequirements,
  opts: RoutePlanOptions = {},
): RoutePlan {
  const excluded: RoutePlan["excluded"] = [];
  const providers: PlannedProvider[] = [];
  const hint = resolveModelHint(opts.model);
  let droppedModelHint: string | undefined;

  for (const def of providerDefs(requirements)) {
    // Cost policy — LITT_PAID routes require explicit server-derived
    // entitlement (allowLittPaidProviders). Default: deny.
    // USER_FUNDED routes require the user to supply a key this request.
    if (def.costClass === "LITT_PAID" && !opts.allowLittPaidProviders) {
      excluded.push({ provider: def.provider, reason: "litt_paid_not_allowed_for_basic" });
      continue;
    }
    if (def.costClass === "USER_FUNDED" && !opts.userApiKey) {
      excluded.push({ provider: def.provider, reason: "user_funded_requires_user_key" });
      continue;
    }
    if (def.provider === "byok") {
      if (opts.byokProvider && opts.byokProvider !== "openai" && opts.byokProvider !== "openai-compatible") {
        excluded.push({ provider: def.provider, reason: "byok_provider_not_supported_for_tools" });
        continue;
      }
    }
    if (def.provider === "ollama" && !ollamaIncluded()) {
      excluded.push({ provider: def.provider, reason: "ollama_not_configured_or_deployed" });
      continue;
    }
    // P1 launch: Gemini billing depleted (HTTP 402). Explicitly skip Gemini
    // via GEMINI_DISABLED=true — do not rely on health checks.
    if (def.provider === "gemini" && process.env.GEMINI_DISABLED === "true") {
      excluded.push({ provider: def.provider, reason: "gemini_disabled_by_config" });
      continue;
    }

    const cred = def.provider === "byok" ? ("available" as CredentialState) : def.credentialState();
    if (cred === "missing" || cred === "invalid") {
      excluded.push({ provider: def.provider, reason: `credential_${cred}` });
      continue;
    }

    const caps = def.capabilities;
    if (requirements.tools && !(caps.supportsTools ?? caps.tools)) {
      excluded.push({ provider: def.provider, reason: "missing_capability_tools" });
      continue;
    }
    if (requirements.tools && !(caps.supportsNativeToolCalls ?? caps.tools)) {
      excluded.push({ provider: def.provider, reason: "missing_capability_native_tool_calls" });
      continue;
    }
    if (requirements.vision && !caps.vision) {
      excluded.push({ provider: def.provider, reason: "missing_capability_vision" });
      continue;
    }
    if (requirements.structuredOutput && !caps.structuredOutput) {
      excluded.push({ provider: def.provider, reason: "missing_capability_structured_output" });
      continue;
    }

    const health = getProviderHealth(def.provider);
    if (health.state === "disabled" || health.state === "cooldown") {
      excluded.push({
        provider: def.provider,
        reason: `health_${health.state}${health.reason ? `:${health.reason}` : ""}`,
      });
      continue;
    }

    let models = def.models();
    if (def.provider === "byok") {
      models = [opts.byokModel || process.env.OPENAI_MODEL || "gpt-4o"];
    }
    // The OpenRouter auto-router ("openrouter/free") delegates to a random
    // small model that consistently fails to emit structured tool calls.
    // When the caller requires tool execution, remove it from the candidate
    // list so only the explicitly-named free models (nvidia/nemotron, etc.)
    // are attempted. If those also fail to call tools, the launch-flow
    // re-prompt produces a clear error rather than silently returning prose.
    if (def.provider === "openrouter" && requirements.tools) {
      models = models.filter((m) => m !== "openrouter/free");
    }
    if (hint?.kind === "route" && hint.provider === def.provider) {
      // Honour the requested model first inside its provider when it is
      // eligible under the cost policy (free OR models, direct providers).
      const idx = models.indexOf(hint.model);
      if (idx >= 0) models.splice(idx, 1);
      if (isModelCoolingDown(def.provider, hint.model)) {
        // A benched model must not be resurrected by a hint. The bench
        // includes the process-lifetime model_unavailable bench, and a
        // hint that leads with a dead model costs the lane its first
        // attempt on every call until the bench expires (run 10,
        // 2026-12-21: the conversation hint "gemini-2.5-flash" led two
        // builder attempts even though that model 404s on this key —
        // the registry priority demotion never governed this path,
        // because within a provider the def ladder plus this unshift
        // are the only ordering there is). Drop the hint like the
        // other ineligible-hint paths below; the provider's own ladder
        // order stands. (The executor would skip the benched model
        // anyway — dropping it here keeps the plan itself truthful.)
        droppedModelHint = opts.model;
      } else if (def.provider === "openrouter" && requirements.tools && hint.model === "openrouter/free") {
        // An explicit hint must not resurrect the auto-router the tools
        // filter just removed — it cannot emit tool calls. Surface the
        // drop so the caller can report it instead of silently swapping.
        droppedModelHint = opts.model;
      } else if (
        requirements.reliableFileWriting === true &&
        findModelRecord(def.provider, hint.model)?.capabilities.reliableFileWriting !== true
      ) {
        // A BUILD run must not start on a hinted model that is not a proven
        // file writer (chat-only or unknown) — drop the hint so routing
        // starts on a proven writer, and surface the drop instead of
        // silently swapping.
        droppedModelHint = opts.model;
      } else {
        models.unshift(hint.model);
      }
    }

    if (requirements.reliableFileWriting === true) {
      // BUILD runs: the writer requirement applies to EVERY provider's
      // candidate list — not only the hint (above) and OpenRouter's list
      // construction. The groq / mistral / cloudflare defs carry
      // hardcoded/env model strings; without this filter a build step
      // could be served by a model the registry does not prove is a
      // file writer — in the worst case a model with no registry record
      // at all: unmapped by construction, invisible to the
      // build-capability guard's attribution and to health learning
      // (Journey 3, 2026-11-27: the guard switched hints four times
      // while in-call failover kept serving unmapped routes, and zero
      // files were written). Only registry-proven file writers may
      // serve a build step. Non-build runs never reach this filter —
      // their routing is unchanged.
      models = models.filter(
        // BYOK serves OpenAI models on the user's key: its registry
        // record lives under "openai", not "byok" (2026-12-12: the
        // filter silently emptied the BYOK route on build runs).
        (m) => findModelRecord(def.provider === "byok" ? "openai" : def.provider, m)?.capabilities.reliableFileWriting === true,
      );
    }

    if (models.length === 0) {
      // FR-090: never push an empty route — it produces misleading
      // "fallback to=X" logs while X is never attempted.
      excluded.push({
        provider: def.provider,
        reason: requirements.reliableFileWriting === true
          ? "no_reliable_file_writer_models"
          : "no_models",
      });
      continue;
    }

    providers.push({
      provider: def.provider,
      adapter: def.adapter,
      costClass: def.costClass,
      capabilities: caps,
      models,
      timeoutMs: def.timeoutMs,
      perModelRateLimits: def.perModelRateLimits,
      requestTokenCeiling: def.requestTokenCeiling,
      contextWindows: def.contextWindows,
      strictToolCallIds: def.strictToolCallIds,
      health: health.state,
      credentialState: cred,
    });
  }

  if (hint?.kind === "paid" || hint?.kind === "unsupported-byok") {
    droppedModelHint = hint.model;
  } else if (
    hint?.kind === "route" &&
    !providers.some((p) => p.provider === hint.provider)
  ) {
    // The hinted route exists but isn't eligible this call (e.g. a byok
    // model without a user key, or a provider whose credential is missing).
    droppedModelHint = opts.model;
  }

  // Preferred route first: the provider carrying the honoured model hint
  // moves to the front, then healthy before degraded, preserving base order.
  const hintedProvider = hint?.kind === "route" ? hint.provider : undefined;
  // FR-090 local-first: when LITT_LOCAL_FIRST=1 (set only in the local
  // stack's .env.local, never in production), the LOCAL route is the
  // working route and cloud free routes are the fallback. An explicit
  // A non-local model hint does NOT outrank local-first (the Studio
  // default picker value is a cloud hint; honouring it first silently
  // defeated local-first in the 2026-12-11 golden re-proof).
  const localFirst = process.env.LITT_LOCAL_FIRST === "1";
  providers.sort((a, b) => {
    if (localFirst) {
      const aLocal = a.costClass === "LOCAL" ? 0 : 1;
      const bLocal = b.costClass === "LOCAL" ? 0 : 1;
      if (aLocal !== bLocal) return aLocal - bLocal;
    }
    const aHint = a.provider === hintedProvider ? 0 : 1;
    const bHint = b.provider === hintedProvider ? 0 : 1;
    if (aHint !== bHint) return aHint - bHint;
    // Free-only order (Larry 2026-12-15): Groq → Gemini → OpenRouter
    // free. Applies whenever LiTT-paid routes are not authorized
    // (OWNER included); a hint/local-first above still wins, and
    // premium/BYOK routing keeps its existing order.
    if (!opts.allowLittPaidProviders) {
      const laneRank = (p: string) =>
        p === "groq" ? 0 : p === "gemini" ? 1 : p === "openrouter" ? 2 : 3;
      const aLane = laneRank(a.provider); const bLane = laneRank(b.provider);
      if (aLane !== bLane) return aLane - bLane;
    }
    const aDeg = a.health === "degraded" ? 1 : 0;
    const bDeg = b.health === "degraded" ? 1 : 0;
    return aDeg - bDeg;
  });

  return { providers, excluded, droppedModelHint };
}

/** Resolve the Ollama endpoint for adapters (kept here so the executor never
 *  re-implements env precedence). */
export function resolveBasicOllamaEndpoint(): string {
  return resolveOllamaEndpoint((key) => process.env[key]);
}
