/**
 * OpenRouterModelProvider — a ModelProvider implementation that calls
 * OpenRouter's chat completions API.
 *
 * This is the bridge between the agent loop and the LLM. The agent loop
 * calls model.stream() with the conversation, and this provider streams
 * the response back via the emit callback.
 *
 * MODEL TRUTH — the same philosophy as the VerificationGate:
 *   configured ≠ active ≠ proven
 *
 *   provider        — which API router is available (e.g. "openrouter")
 *   configuredModel — what the user/project/profile resolved to
 *   activeModel     — what the runtime actually executed (set on stream())
 *   profile         — fast / smart / long / auto
 *   source          — where the model resolution came from
 *
 * OPENROUTER_API_KEY means OpenRouter is AVAILABLE as a provider.
 * It does NOT mean any specific model (Claude, GPT, etc.) is active.
 * The activeModel is only known after the first stream() call returns
 * a meta event with the model the API actually used.
 *
 * Environment:
 *   OPENROUTER_API_KEY  — required for API calls (provider availability)
 *   LITT_MODEL          — explicit model override (highest priority)
 *   OPENROUTER_MODEL    — explicit model override (second priority)
 *
 * If no API key is set, the provider throws on construction.
 * Callers should check hasProviderKey() before constructing.
 */

import type {
  ChatMessage,
  ModelProvider,
  ModelResult,
  ModelStreamEvent,
  ModelProfile,
  ToolDefinition,
} from "@litt/agent-core";
import { getProvider, ensureOllamaModelResident, resolveOllamaRouteCandidates, type ProviderId } from "@litt/models";
import { readOllamaOptions } from "./config.js";
import { resolveLocalLaneEndpoint } from "./local-lane.js";
import type { RoutedModel } from "./model-runtime.js";
import {
  type NativeToolSchema,
  type OpenAiToolNameMap,
  toOpenAiToolSchemas,
  resolveCanonicalToolId,
} from "./openai-tool-names.js";

// ─── Model Truth Types ─────────────────────────────────────────────

/**
 * The source of a model resolution — for audit and display truth.
 *   runtime — the runtime actually executed a request and observed the model
 *   user    — the user explicitly set LITT_MODEL / OPENROUTER_MODEL
 *   project — a project-level config file set the model
 *   profile — the profile (fast/smart/long) resolved to a default model
 *   default — the internal fallback default (never displayed as "active")
 */
export type ModelSource = "runtime" | "user" | "project" | "profile" | "default";

/**
 * Separated model state — provider, configured, active, profile, source.
 *
 * This is the truthful model state. The cockpit displays activeModel ONLY
 * when source === "runtime" (i.e. the runtime actually executed a request).
 * Before that, it shows configuredModel (if any) or "unresolved".
 */
export interface ModelState {
  /** Which provider/router is available (e.g. "openrouter"), or null if none. */
  provider: string | null;
  /** What the resolution chain produced — may differ from activeModel. */
  configuredModel: string | null;
  /** What the runtime actually executed. null until the first stream() completes. */
  activeModel: string | null;
  /** The profile used for resolution. */
  profile: ModelProfile | null;
  /** Where the model resolution came from. */
  source: ModelSource | null;
}

// ─── Defaults (internal policy — never displayed as runtime truth) ──

/**
 * Internal default model. This is the LAST resort in the resolution chain.
 * It is NEVER presented as activeModel — only as configuredModel with
 * source: "default". activeModel is set only after a real API call.
 */
const DEFAULT_MODEL = "anthropic/claude-sonnet-5";

/**
 * Profile → model mapping.
 *
 * `auto` is special: it does NOT map to a specific model. It means
 * "LiTT chooses based on task" — the provider routes dynamically.
 * We send the OpenRouter auto-route token so the router picks the model.
 */
const PROFILE_MODELS: Record<Exclude<ModelProfile, "auto">, string> = {
  fast: "~google/gemini-flash-latest",
  smart: "anthropic/claude-sonnet-5",
  long: "google/gemini-2.5-pro",
};

/**
 * OpenRouter's auto-routing model token. When profile is "auto", we send
 * this so OpenRouter's router picks the best model for the task — LiTT
 * does not secretly substitute Claude.
 */
const AUTO_ROUTE_MODEL = "openrouter/auto";

// ─── Model resolution ──────────────────────────────────────────────

/**
 * Resolve the configured model from the resolution chain.
 *
 * Priority:
 *   1. LITT_MODEL env var        → source: "user"
 *   2. OPENROUTER_MODEL env var  → source: "user"
 *   3. Profile mapping           → source: "profile" (or "auto" for auto)
 *   4. DEFAULT_MODEL             → source: "default"
 *
 * Returns the configured model + source. activeModel is NOT set here —
 * that only happens after a real stream() call.
 */
export function resolveConfiguredModel(profile: ModelProfile = "smart"): {
  model: string;
  source: ModelSource;
} {
  // 1. Explicit user override
  const userModel = process.env.LITT_MODEL ?? process.env.OPENROUTER_MODEL;
  if (userModel) {
    return { model: userModel, source: "user" };
  }

  // 2. Profile mapping
  if (profile === "auto") {
    // auto = routing, not a hardcoded model
    return { model: AUTO_ROUTE_MODEL, source: "profile" };
  }
  const profileModel = PROFILE_MODELS[profile];
  if (profileModel) {
    return { model: profileModel, source: "profile" };
  }

  // 3. Internal default — never displayed as "active"
  return { model: DEFAULT_MODEL, source: "default" };
}

/**
 * Build the truthful ModelState for display.
 *
 * - If the runtime has executed a request (activeModel set), source is "runtime".
 * - If a model is configured but not yet active, shows configuredModel.
 * - If no provider is available, everything is null/unresolved.
 *
 * This is what the cockpit calls to decide what to display.
 */
export function buildModelState(options?: {
  profile?: ModelProfile;
  activeModel?: string | null;
}): ModelState {
  // No provider available
  if (!hasProviderKey()) {
    return {
      provider: null,
      configuredModel: null,
      activeModel: null,
      profile: options?.profile ?? null,
      source: null,
    };
  }

  const profile = options?.profile ?? "smart";
  const { model, source } = resolveConfiguredModel(profile);
  const activeModel = options?.activeModel ?? null;

  return {
    provider: "openrouter",
    configuredModel: model,
    activeModel,
    profile,
    source: activeModel ? "runtime" : source,
  };
}

/**
 * The display label for the cockpit.
 *
 *   activeModel set    → show activeModel (runtime truth)
 *   configuredModel set, no active → show configuredModel
 *   nothing            → "unresolved"
 */
export function modelDisplayLabel(state: ModelState): string {
  if (state.activeModel) return state.activeModel;
  if (state.configuredModel) return state.configuredModel;
  return "unresolved";
}

// ─── Provider ──────────────────────────────────────────────────────

export interface OpenRouterModelOptions {
  apiKey?: string;
  model?: string;
  profile?: ModelProfile;
  /** Max response tokens. Defaults to LITT_MAX_TOKENS env or 3000. */
  maxTokens?: number;
  /**
   * Native tool definitions (OpenAI-compatible `tools` request field).
   *
   * When provided, the API request declares these as REAL function tools
   * so the model sees actual tool schemas instead of relying on a
   * prompt-only protocol. Models that only emit native `tool_calls` now
   * work; the provider translates native calls back into LiTT's internal
   * `tool_call` fence blocks so the agent loop keeps ONE parsing path.
   *
   * Without this, frontier models often conclude "I have no tools in
   * this session" and answer in prose — the observed live dogfood
   * failure ("I'm unable to access the project status tool...").
   */
  tools?: ToolDefinition[];
  /**
   * Transport stall watchdog (ms): abort the stream when NO bytes arrive
   * for this long. Prevents a silently-dropped SSE connection from
   * leaving the run stuck in "Working" forever (dogfood P0). Real work
   * keeps producing bytes — this only fires on a true stall.
   * Default 90_000ms. Tests inject a tiny value.
   */
  idleStallMs?: number;
  /**
   * Routing mode — "fixed" for user-pinned models. When pinned, the
   * request sends `provider.allow_fallbacks: false` so OpenRouter never
   * silently substitutes another model, and the configured model is
   * preserved as the active model regardless of the provider-reported
   * response model (the served model is tracked separately as
   * actualServedModel for audit). Defaults to "auto" (existing behavior).
   */
  routingMode?: "auto" | "fixed";
}

/** Default stall threshold — 90s without a single stream byte. */
export const DEFAULT_IDLE_STALL_MS = 90_000;

/**
 * Resolve the idle-stall watchdog timeout.
 *
 * Local 3B models with large tool schemas can take >90s to produce the
 * first token (TTFT). LITT_IDLE_STALL_MS lets the operator raise the
 * threshold for slow local daemons without changing code.
 */
export function resolveIdleStallMs(): number {
  const env = Number(process.env.LITT_IDLE_STALL_MS);
  return env > 0 ? env : DEFAULT_IDLE_STALL_MS;
}

/**
 * Resolve Ollama's reasoning effort for OpenAI-compatible requests.
 *
 * Phone-sized Qwen models can spend the entire output budget in hidden
 * `reasoning` deltas, producing the observed ~120s apparent stall with no
 * visible answer. LiTT's tool contract does not need hidden reasoning, so
 * the safe local default is "none". Set LITT_OLLAMA_REASONING_EFFORT=auto
 * to omit the field and restore daemon/model defaults.
 */
function resolveOllamaReasoningEffort(): string | undefined {
  const configured = process.env.LITT_OLLAMA_REASONING_EFFORT?.trim().toLowerCase();
  if (!configured || configured === "none") return "none";
  if (configured === "auto" || configured === "default") return undefined;
  return configured;
}

/**
 * keep_alive for local-daemon requests, when the operator configured one
 * (OLLAMA_KEEP_ALIVE — same var the web lane and the daemon itself read).
 * Returns undefined when unset so the request omits the field entirely
 * and the daemon's own default applies — preserving prior behavior where
 * the CLI sent no keep_alive at all.
 */
function resolveOllamaKeepAlive(): string | undefined {
  const v = process.env.OLLAMA_KEEP_ALIVE?.trim();
  return v || undefined;
}

/**
 * Per-request Ollama runtime options (num_gpu, num_ctx, num_thread, ...).
 *
 * Measured 2026-12-08 on the target PC (i5-9300H / 32 GB / GTX 1050 3 GB):
 * litt-builder:8k decodes 11.5 tok/s when the daemon is left to place the
 * 2.73 GB model itself and 17.2 tok/s with num_gpu 32 (~50 % offload), which is
 * also 29 % less wall time for the same 96 tokens. Full offload (num_gpu 99)
 * spills and lands back at 11 tok/s.
 *
 * The split is machine-specific — on a GPU-less device it would be wrong — so
 * it is never hardcoded: the operator sets LITT_OLLAMA_OPTIONS (JSON) and the
 * value is passed through only when it parses to a flat numeric/string map.
 * Unset or invalid means the request body is byte-identical to before.
 */
const OLLAMA_OPTION_KEYS = new Set([
  "num_ctx",
  "num_batch",
  "num_gpu",
  "num_thread",
  "num_predict",
  "num_keep",
  "temperature",
  "top_k",
  "top_p",
  "repeat_penalty",
  "seed",
]);

function resolveOllamaOptions(): Record<string, number | string> | undefined {
  const fromEnv = resolveOllamaOptionsFromEnv();
  if (fromEnv) return fromEnv;
  // Per-machine persistence: ~/.litt/config.json { "ollamaOptions": {...} },
  // written from measured benchmarks on this device.
  const fromConfig = readOllamaOptions();
  if (!fromConfig) return undefined;
  const filtered: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(fromConfig)) {
    if (OLLAMA_OPTION_KEYS.has(key)) filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function resolveOllamaOptionsFromEnv(): Record<string, number | string> | undefined {
  const raw = process.env.LITT_OLLAMA_OPTIONS?.trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const out: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!OLLAMA_OPTION_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ─── Max tokens policy ──────────────────────────────────────────────
//
// Configurable max response tokens. Previously hardcoded to 4096, which
// OpenRouter rejects when the remaining credit balance can't cover that
// many output tokens — the request dies BEFORE the model answers with an
// ugly "Model error" reaching the user.
//
//   LITT_MAX_TOKENS env var → explicit override (highest priority)
//   explicit option.maxTokens → caller override (tests, profiles)
//   DEFAULT_MAX_TOKENS        → 3000 (conservative production default)
//
// The configurable limit is the clean fix. The insufficient-credits
// retry ladder (below) is the graceful-degradation backstop on top of it.

/**
 * Default max response tokens.
 *
 * 4096 is enough for Qwen 3.8 27B's thinking mode (which consumes visible
 * token budget) while remaining safe for OpenRouter credit limits. Groq's
 * Qwen 3.8 supports up to 16,384 output tokens; OpenAI supports up to 128K.
 * The insufficient-credits retry ladder handles edge cases where 4096
 * exceeds a provider's balance.
 *
 * Override with LITT_MAX_TOKENS env or per-call maxTokens option.
 */
export const DEFAULT_MAX_TOKENS = 4096;

/**
 * Resolve the max_tokens for a request.
 *
 * Priority: explicit numeric override > LITT_MAX_TOKENS env > DEFAULT_MAX_TOKENS.
 * A non-positive override is ignored (falls through to env/default) so a
 * misconfigured profile can't zero out the request.
 */
export function resolveMaxTokens(override?: number): number {
  if (typeof override === "number" && override > 0) return Math.floor(override);
  const env = Number(process.env.LITT_MAX_TOKENS);
  if (Number.isFinite(env) && env > 0) return Math.floor(env);
  return DEFAULT_MAX_TOKENS;
}

// ─── Insufficient-credits retry ─────────────────────────────────────
//
// OpenRouter rejects a request when the remaining credit balance can't
// cover the requested max_tokens. The error surfaces either as HTTP 402
// or as an SSE error chunk mentioning credits/balance. This is a
// SPECIFIC, identifiable condition — not a generic failure — so a
// graceful stepped retry is safe and never silently degrades other
// failure modes (rate limits, auth, network, model unavailable all
// still surface as hard errors).
//
// This is the ONLY place max_tokens is lowered, and ONLY on a confirmed
// insufficient-credits error. The resolver (resolveProviderAdapter)
// never lowers max_tokens — the existing "no silent max_tokens lowering"
// contract holds at the routing layer.

/**
 * Error thrown when the provider rejects a request because the remaining
 * credit/balance can't cover the requested max_tokens. Carries the
 * affordable token count when OpenRouter surfaces it.
 */
export class InsufficientCreditsError extends Error {
  /** Tokens the provider said the balance could cover, if reported. */
  readonly affordableTokens?: number;
  constructor(message: string, affordableTokens?: number) {
    super(message);
    this.name = "InsufficientCreditsError";
    this.affordableTokens = affordableTokens;
  }
}

/** True when `err` is an InsufficientCreditsError. */
export function isInsufficientCreditsError(err: unknown): err is InsufficientCreditsError {
  return err instanceof InsufficientCreditsError;
}

// Credit-error signature: HTTP 402, or message mentions credits/balance/
// "insufficient" tokens / "payment required". Kept deliberately narrow so
// unrelated failures (auth, rate limit, model gone) are NOT retried by
// lowering max_tokens — they surface as hard errors.
const CREDIT_ERROR_RE = /\b(credit|balance|insufficient|payment required|afford)\b/i;

/**
 * Promote a generic provider Error into an InsufficientCreditsError when
 * its message matches the credit-error signature. Returns the original
 * error unchanged otherwise. Never returns null — call sites rethrow.
 */
export function classifyStreamError(err: unknown): Error {
  if (err instanceof Error) {
    if (isInsufficientCreditsError(err)) return err;
    if (CREDIT_ERROR_RE.test(err.message)) {
      // OpenRouter's message often contains the affordable token count
      // (e.g. "...only supports 3624"). Pull the largest 3-4 digit number.
      const match = err.message.match(/(\d{3,5})/g);
      const affordable = match
        ? match.map((n) => Number(n)).reduce((a, b) => (b > a ? b : a), 0)
        : undefined;
      return new InsufficientCreditsError(
        err.message,
        affordable && Number.isFinite(affordable) ? affordable : undefined,
      );
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Is the stepped max_tokens retry permitted after an insufficient-credits
 * rejection? Default: NO — 402 is a hard stop. Opt in with
 * LITT_CREDIT_RETRY=1.
 */
export function creditRetryEnabled(): boolean {
  return process.env.LITT_CREDIT_RETRY === "1";
}

/**
 * Stepped max_tokens fallback ladder for insufficient-credits retry.
 *   [initial, 75% of initial, 50% of initial] with a 256-token floor.
 * Dedups so a small initial never produces a no-op ladder. Each step is
 * only attempted when OpenRouter explicitly rejected the previous value
 * for insufficient credits — never for other failures.
 */
export function buildMaxTokensLadder(initial: number): number[] {
  const floor = 256;
  const rawSteps = [initial, Math.round(initial * 0.75), Math.round(initial * 0.5)];
  const seen = new Set<number>();
  const ladder: number[] = [];
  for (const s of rawSteps) {
    const v = Math.max(floor, Math.floor(s));
    if (!seen.has(v)) {
      seen.add(v);
      ladder.push(v);
    }
  }
  return ladder;
}

/**
 * Returns true when any model provider credential is configured.
 * Checks OPENAI_API_KEY (primary) and OPENROUTER_API_KEY (fallback).
 * Renamed from hasOpenRouterKey — the name no longer matched the behavior.
 */
export function hasProviderKey(): boolean {
  return !!process.env.OPENAI_API_KEY || !!process.env.OPENROUTER_API_KEY;
}

/**
 * Check if any provider key is configured (OpenRouter or a direct
 * native provider key). Used by the controller to decide whether
 * local BYOK is available as a fallback to the managed remote.
 */
export function hasAnyProviderKey(): boolean {
  return !!(
    process.env.OPENROUTER_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GROQ_API_KEY ||
    process.env.OPENAGENTS_API_KEY ||
    process.env.DEEPSEEK_API_KEY ||
    process.env.MISTRAL_API_KEY
  );
}

/** @deprecated Use hasProviderKey() instead. Kept for backward compat. */
export const hasOpenRouterKey = hasProviderKey;

/**
 * Is OpenRouter permitted as a FALLBACK for a model whose own provider
 * could not serve the request?
 *
 * Default: NO. A native-provider request with a missing or invalid key
 * surfaces a clear configuration error instead of silently switching
 * providers behind the user's back (policy C). Explicit OpenRouter
 * selection is a different thing entirely and is always honored.
 */
export function openRouterFallbackAllowed(): boolean {
  return process.env.LITT_ALLOW_OPENROUTER_FALLBACK === "1";
}

/**
 * Is ANY natively-servable provider key configured here? A BYOK user with
 * only OPENAI_API_KEY set must not be told "no model available" merely
 * because OPENROUTER_API_KEY is absent (policy B).
 */
export function hasAnyNativeProviderKey(): boolean {
  for (const providerId of OPENAI_COMPATIBLE_NATIVE_PROVIDERS) {
    const def = getProvider(providerId);
    if (def?.chatUrl && def.envKey && process.env[def.envKey]) return true;
  }
  return false;
}

export class OpenRouterModelProvider implements ModelProvider {
  /** This adapter always serves via OpenRouter (source truth for the controller). */
  readonly providerId = "openrouter" as const;
  private readonly _apiKey: string;
  private readonly _model: string;
  private readonly _profile: ModelProfile;
  private readonly _maxTokens: number;
  private readonly _idleStallMs: number;
  /** Routing mode — "fixed" preserves the configured model (no OpenRouter fallback substitution). */
  private readonly _routingMode: "auto" | "fixed";
  /** Native OpenAI-compatible tool schemas — null when not provided. */
  private readonly _tools: NativeToolSchema[] | null;
  private readonly _toolNameMap: OpenAiToolNameMap | null;
  /** The active model — set after the first stream() meta event. */
  private _activeModel: string | null = null;

  constructor(options: OpenRouterModelOptions = {}) {
    this._apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY ?? "";
    if (!this._apiKey) {
      throw new Error("OPENROUTER_API_KEY is required for OpenRouterModelProvider");
    }
    this._profile = options.profile ?? "smart";
    this._maxTokens = resolveMaxTokens(options.maxTokens);
    this._idleStallMs = options.idleStallMs ?? DEFAULT_IDLE_STALL_MS;
    this._routingMode = options.routingMode ?? "auto";
    // Build sanitized OpenAI-safe tool schemas. toOpenAiToolSchemas throws
    // (here, in the constructor — BEFORE any API request) on collision or
    // invalid names so we never send an OpenAI-rejected tool set.
    if (options.tools && options.tools.length > 0) {
      const { schemas, map } = toOpenAiToolSchemas(options.tools);
      this._tools = schemas;
      this._toolNameMap = map;
    } else {
      this._tools = null;
      this._toolNameMap = null;
    }

    // Resolution: explicit override > profile > default
    if (options.model) {
      this._model = options.model;
    } else {
      const { model } = resolveConfiguredModel(this._profile);
      this._model = model;
    }
  }

  /** The configured model (what was requested). May differ from activeModel. */
  get configuredModel(): string {
    return this._model;
  }

  /** The active model (what the API actually used). null until first stream(). */
  get activeModel(): string | null {
    return this._activeModel;
  }

  /** Whether the model is user-pinned (routingMode === "fixed"). */
  get isPinned(): boolean {
    return this._routingMode === "fixed";
  }

  /** The profile used for resolution. */
  get profile(): ModelProfile {
    return this._profile;
  }

  async stream(
    messages: ChatMessage[],
    emit: (event: ModelStreamEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<ModelResult> {
    // Emit meta ONCE — this is where activeModel becomes known. Retries
    // (insufficient-credits stepped fallback) re-issue the fetch with a
    // lower max_tokens but do NOT re-emit meta; the model/provider are
    // unchanged, only the token budget is stepped down.
    emit({
      type: "meta",
      provider: "openrouter",
      model: this._model,
      profile: this._profile,
    });

    // ─── Insufficient-credits graceful retry ───────────────────────
    // OpenRouter rejects a request when the remaining credit balance
    // can't cover max_tokens — usually as HTTP 402 BEFORE the model
    // answers, killing the run with an ugly "Model error". We step
    // max_tokens down the ladder (initial → 75% → 50%) and retry, but
    // ONLY when no deltas have been emitted yet on the failing attempt
    // (otherwise retrying would corrupt the transcript with duplicated
    // partial content). Non-credit failures surface as hard errors.
    const ladder = buildMaxTokensLadder(this._maxTokens);
    let lastErr: unknown;
    for (let i = 0; i < ladder.length; i++) {
      const attemptMax = ladder[i];
      const state = { emittedDelta: false };
      if (i > 0) {
        // Surfaced (not silent) — consistent with the [litt-diag] pattern.
        // Gated by LITT_DIAG=1 for production quietness; the retry itself
        // is always attempted regardless of diagnostic visibility.
        if (process.env.LITT_DIAG === "1") {
          process.stderr.write(
            `[litt-diag][OR-CREDIT-RETRY] insufficient credits for max_tokens=${ladder[i - 1]} ` +
            `→ retrying at max_tokens=${attemptMax} (step ${i + 1}/${ladder.length})\n`,
          );
        }
      }
      try {
        return await this.streamOnce(messages, emit, attemptMax, state, abortSignal);
      } catch (err) {
        // Never retry once content has started streaming to the user —
        // a partial response must not be followed by a second one.
        if (state.emittedDelta) throw err;
        const classified = classifyStreamError(err);
        // A credit/402 rejection means the ACCOUNT cannot pay, not that
        // the request was too large. Stepping down and retrying fails
        // again more slowly and hides the real cause, so it stops after
        // ONE attempt unless explicitly opted in (policy A).
        if (
          isInsufficientCreditsError(classified) &&
          creditRetryEnabled() &&
          i < ladder.length - 1
        ) {
          lastErr = classified;
          continue;
        }
        throw classified;
      }
    }
    // Unreachable when the ladder has ≥1 step, but keeps TS happy and
    // surfaces the last credit error if the ladder were ever empty.
    throw lastErr ?? new Error("OpenRouter stream exhausted credit-retry ladder with no result");
  }

  /**
   * Single streaming attempt against OpenRouter at a fixed max_tokens.
   * Throws on any error (HTTP non-ok, SSE error chunk, stall abort).
   * Sets `state.emittedDelta = true` on the first content delta so the
   * retry loop knows never to retry after partial content has streamed.
   */
  private async streamOnce(
    messages: ChatMessage[],
    emit: (event: ModelStreamEvent) => void,
    maxTokens: number,
    state: { emittedDelta: boolean },
    externalAbortSignal?: AbortSignal,
  ): Promise<ModelResult> {
    // ─── Transport stall watchdog (dogfood P0) ─────────────────────
    // A silently-dropped SSE connection (network cut, proxy hang) can
    // otherwise leave reader.read() pending forever → the run stays
    // "Working" with no way out. Real work keeps producing bytes; this
    // only aborts when NOTHING has arrived for idleStallMs. The timer
    // is re-armed on every received chunk, so the abort fires exactly
    // idleStallMs after the last byte — no poll-interval quantization.
    const abort = new AbortController();
    const abortFromExternal = () => {
      if (!abort.signal.aborted) abort.abort();
    };
    if (externalAbortSignal?.aborted) abortFromExternal();
    externalAbortSignal?.addEventListener("abort", abortFromExternal, { once: true });
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (!abort.signal.aborted) {
          abort.abort();
        }
      }, this._idleStallMs);
    };
    if (this._idleStallMs > 0) {
      armStallTimer();
    }

    try {
      // ─── DIAGNOSTIC (OpenRouter fetch) — gated by LITT_DIAG=1 ───
      if (process.env.LITT_DIAG === "1") {
        process.stderr.write(
          `[litt-diag][FETCH-OR] providerId=openrouter host=openrouter.ai ` +
          `model=${this._model} max_tokens=${maxTokens}\n`,
        );
      }
      const isPinned = this._routingMode === "fixed";
      // For PINNED routing, the configured model is the contract — never
      // overwritten by the provider-reported response model. The actual
      // served model is tracked separately as actualServedModel for audit.
      // For AUTO routing, the provider-reported model is the truth.
      let actualServedModel: string | undefined;
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this._apiKey}`,
          "HTTP-Referer": "https://litlabs.net",
          "X-Title": "LiTT CLI",
        },
        body: JSON.stringify({
          model: this._model,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          stream: true,
          max_tokens: maxTokens,
          // When the user has pinned a model (FIXED), disable OpenRouter's
          // cross-model fallback so the request always targets the exact
          // model requested — preventing silent substitution (e.g. kimi → claude).
          provider: isPinned ? { allow_fallbacks: false } : { allow_fallbacks: true },
          // Declare the project tools NATIVELY (OpenAI function calling).
          // The model sees real tool schemas — it no longer has to guess
          // from a prompt-only protocol (the "unable to access the tool"
          // dogfood failure). tool_choice defaults to "auto".
          ...(this._tools ? { tools: this._tools } : {}),
        }),
        signal: abort.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "unknown error");
        throw new Error(`OpenRouter API error ${response.status}: ${errorText}`);
      }

      if (!response.body) {
        throw new Error("OpenRouter returned no response body");
      }

      let content = "";
      let totalTokens = 0;
      let resolvedModel = this._model;
      // Native tool_calls arrive as fragmented deltas (per index): the
      // name arrives once, `arguments` may be split across many chunks.
      const nativeToolCalls: Array<{ name: string; args: string }> = [];
      const accumulateToolCalls = (calls: unknown): void => {
        if (!Array.isArray(calls)) return;
        for (const tc of calls as Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>) {
          const idx = tc.index ?? 0;
          nativeToolCalls[idx] ??= { name: "", args: "" };
          if (tc.function?.name) nativeToolCalls[idx].name = tc.function.name;
          if (tc.function?.arguments) nativeToolCalls[idx].args += tc.function.arguments;
        }
      };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        // Bytes arrived — restart the stall clock.
        armStallTimer();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;

          try {
            const parsed = JSON.parse(data);
            // Surface upstream errors embedded in SSE chunks (e.g. credit
            // limits, model unavailable). Without this the provider silently
            // returns empty content and the caller never learns why the
            // stream produced no deltas.
            if (parsed.error) {
              const errMsg = parsed.error.message ?? "OpenRouter stream error";
              throw new Error(`OpenRouter stream error: ${errMsg}`);
            }
            const delta = parsed.choices?.[0]?.delta;
            if (delta?.content) {
              if (!state.emittedDelta) state.emittedDelta = true;
              content += delta.content;
              emit({ type: "delta", text: delta.content });
            }
            // Native streaming tool_calls (OpenAI function-calling deltas).
            accumulateToolCalls(delta?.tool_calls);
            // Non-streaming shape (some proxies return it even in stream mode).
            accumulateToolCalls(parsed.choices?.[0]?.message?.tool_calls);
            // Capture the model the API actually used. For AUTO routing this
            // is the source of truth (OpenRouter may route to a specific model).
            // For FIXED/pinned routing the configured model is the contract —
            // do NOT adopt a silently-substituted provider model. The actual
            // served model is tracked separately for audit as actualServedModel.
            if (parsed.model) {
              if (isPinned) {
                actualServedModel = parsed.model as string;
              } else {
                resolvedModel = parsed.model as string;
              }
            }
            if (parsed.usage?.total_tokens) {
              totalTokens = parsed.usage.total_tokens;
            }
          } catch (e) {
            // Re-throw upstream provider errors so the agent loop can surface
            // them instead of silently retrying on empty content.
            if (e instanceof Error && e.message.startsWith("OpenRouter stream error:")) {
              throw e;
            }
            // Skip malformed/unparseable chunks
          }
        }
      }

      // ─── Native tool_calls → internal fence format ───────────────
      // The model called a tool natively (it saw the real schema). Render
      // each call as LiTT's `tool_call` fence block so the agent loop's
      // single parser executes it — the loop never learns about the
      // transport protocol, and the model output stays model-shaped.
      //
      // REVERSE MAPPING: OpenAI called the sanitized function name
      // (e.g. `project_status`). Translate it back to the canonical LiTT
      // tool ID (e.g. `project.status`) so ToolRegistry.execute() dispatches
      // to the right tool.
      const nativeBlocks = nativeToolCalls
        .filter((tc) => tc.name)
        .map((tc) => {
          let inputs: unknown = {};
          if (tc.args) {
            try {
              inputs = JSON.parse(tc.args);
            } catch {
              inputs = { __litt_invalid_arguments__: String(tc.args).slice(0, 200) };
            }
          }
          const canonicalToolId = resolveCanonicalToolId(tc.name, this._toolNameMap);
          return `\`\`\`tool_call\n${JSON.stringify({ tool: canonicalToolId, inputs }, null, 2)}\n\`\`\``;
        })
        .join("\n");
      if (nativeBlocks) {
        content = content ? `${content}\n${nativeBlocks}` : nativeBlocks;
      }

      // activeModel is now known from runtime execution. In FIXED mode this
      // is the configured (pinned) model; in AUTO mode it's whatever the
      // provider actually routed to.
      this._activeModel = resolvedModel;

      return {
        content,
        model: resolvedModel,
        actualServedModel,
        provider: "openrouter",
        usage: { total_tokens: totalTokens },
        timing: { ttftMs: 0, generationMs: 0, totalMs: 0 },
        profile: this._profile,
      };
    } catch (err) {
      // Distinguish a watchdog abort from a real API error — the run
      // must reconcile as a terminal error, not spin forever.
      if (abort.signal.aborted) {
        throw new Error(
          "OpenRouter stream stalled — no data received for a while. " +
          "The connection appears to have been dropped, so the run was stopped instead of hanging.",
        );
      }
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
  }

  async health(): Promise<number> {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/models", {
        headers: { "Authorization": `Bearer ${this._apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      return response.ok ? 1 : 0;
    } catch {
      return 0;
    }
  }
}

// ─── Native OpenAI-compatible provider adapter ─────────────────────
//
// Many LiTT providers (OpenAI, xAI, DeepSeek, Kimi/Moonshot, Mistral,
// Qwen/DashScope) expose an OpenAI-compatible /chat/completions endpoint.
// This adapter calls the provider's NATIVE API directly with the user's
// direct (BYOK) key, using the provider-native model id (providerModelId),
// NOT the OpenRouter slug.
//
// This is what makes configured OpenAI BYOK take precedence over the
// OpenRouter fallback: when the registry resolves servedBy === "openai"
// (because OPENAI_API_KEY is set), the resolver below picks this adapter
// and the request goes to api.openai.com, never openrouter.ai.
//
// Anthropic and Google/Gemini have non-OpenAI-compatible APIs and are
// NOT handled here — they fall back to OpenRouter until dedicated
// adapters are added.

/**
 * Providers served by this native OpenAI-compatible adapter.
 * Each must have a `chatUrl` in PROVIDERS (from @litt/models).
 */
/**
 * Providers that run as a local daemon and take no credential.
 * Kept separate from OPENAI_COMPATIBLE_NATIVE_PROVIDERS because that set
 * is defined by "has an envKey holding the user's own API key", which is
 * precisely what these do not have.
 */
export const LOCAL_DAEMON_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "ollama",
  "lmstudio",
]);

/**
 * The OpenAI-compatible chat endpoint for a local daemon.
 *
 * LM Studio's catalog chatUrl is already the compatible route. Ollama's
 * is its native /api/chat, whose request and stream shapes differ from
 * OpenAI's, so it is rewritten to the /v1 route the adapter speaks.
 *
 * Uses the shared canonical Ollama endpoint resolver so that
 * LITT_OLLAMA_URL / OLLAMA_HOST / OLLAMA_BASE_URL are honoured consistently
 * across the availability probe and the adapter request.
 */
export function openAiCompatibleLocalEndpoint(
  providerId: ProviderId,
  chatUrl: string | undefined,
): string {
  if (providerId !== "ollama") {
    return chatUrl ?? "http://localhost:1234/v1/chat/completions";
  }
  // Uses the shared canonical resolver — LITT_OLLAMA_URL / OLLAMA_HOST /
  // OLLAMA_BASE_URL are honoured consistently across probe and adapter.
  return `${resolveLocalLaneEndpoint()}/v1/chat/completions`;
}

export const OPENAI_COMPATIBLE_NATIVE_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "openai",
  "xai",
  "openagents",
  "deepseek",
  "kimi",
  "mistral",
  "qwen",
  "groq",
]);

export interface OpenAICompatibleModelOptions {
  /** The native provider this adapter serves (e.g. "openai", "xai"). */
  providerId: ProviderId;
  /** The provider's chat completions endpoint (from PROVIDERS.chatUrl). */
  endpoint: string;
  /**
   * Direct API key for the provider (BYOK).
   *
   * Required for every hosted provider. Omitted ONLY for a credential-less
   * local daemon (Ollama / LM Studio), which is identified by
   * `credentialless: true` rather than by an empty string, so a hosted
   * provider whose key failed to resolve still fails loudly instead of
   * quietly sending "Bearer undefined".
   */
  apiKey?: string;
  /**
   * True for a local daemon that takes no credential. When set, no
   * Authorization header is sent at all.
   */
  credentialless?: boolean;
  /** The provider-native model id (e.g. "gpt-5.6-luna"). Required. */
  model: string;
  profile?: ModelProfile;
  maxTokens?: number;
  tools?: ToolDefinition[];
  idleStallMs?: number;
  /** Routing mode — "fixed" preserves the configured model (no cross-model substitution). */
  routingMode?: "auto" | "fixed";
}

/**
 * OpenAI-compatible native provider adapter.
 *
 * Streams from the provider's own /chat/completions endpoint using the
 * user's direct key. Surfaces upstream errors (rate limits, credit
 * errors, model unavailable) by throwing — never converts a provider
 * error into an empty content response. Reports `provider: <providerId>`
 * in meta/result so the controller can display the REAL served provider.
 */
export class OpenAICompatibleModelProvider implements ModelProvider {
  readonly providerId: ProviderId;
  private readonly _endpoint: string;
  private readonly _apiKey: string;
  /** True when this adapter serves a local daemon that takes no key. */
  private readonly _credentialless: boolean;
  private readonly _model: string;
  private readonly _profile: ModelProfile;
  private readonly _maxTokens: number;
  private readonly _idleStallMs: number;
  private readonly _tools: NativeToolSchema[] | null;
  /** Routing mode — "fixed" preserves the configured model (no substitution). */
  private readonly _routingMode: "auto" | "fixed";
  /**
   * Reverse map: OpenAI-safe function name -> canonical LiTT tool ID.
   * Used to translate incoming native `tool_calls` back to the canonical ID
   * the ToolRegistry expects. Null when no tools are provided.
   */
  private readonly _toolNameMap: OpenAiToolNameMap | null;
  private _activeModel: string | null = null;

  constructor(options: OpenAICompatibleModelOptions) {
    this.providerId = options.providerId;
    this._endpoint = options.endpoint;
    this._credentialless = options.credentialless === true;
    this._apiKey = options.apiKey ?? "";
    if (!this._apiKey && !this._credentialless) {
      throw new Error(`${options.providerId} API key is required for OpenAICompatibleModelProvider`);
    }
    this._model = options.model;
    if (!this._model) {
      throw new Error(`${options.providerId} model id is required for OpenAICompatibleModelProvider`);
    }
    this._profile = options.profile ?? "smart";
    const resolvedMaxTokens = resolveMaxTokens(options.maxTokens);

    // Preserve output headroom for small Ollama runtime contexts.
    this._maxTokens = options.providerId === "ollama"
      ? Math.min(resolvedMaxTokens, 1024)
      : resolvedMaxTokens;

    this._idleStallMs = options.idleStallMs ?? DEFAULT_IDLE_STALL_MS;
    this._routingMode = options.routingMode ?? "auto";
    // Build sanitized OpenAI-safe tool schemas. toOpenAiToolSchemas throws
    // (here, in the constructor — BEFORE any API request) on collision or
    // invalid names so we never send an OpenAI-rejected tool set.
    // Keep native function tools for Ollama. The compact LiTT prompt
    // removes textual schema bloat, while native schemas remain the
    // authoritative interface for real tool_calls.
    if (options.tools && options.tools.length > 0) {
      const { schemas, map } = toOpenAiToolSchemas(options.tools);
      this._tools = schemas;
      this._toolNameMap = map;
    } else {
      this._tools = null;
      this._toolNameMap = null;
    }
  }

  get configuredModel(): string {
    return this._model;
  }

  get activeModel(): string | null {
    return this._activeModel;
  }

  get profile(): ModelProfile {
    return this._profile;
  }

  async stream(
    messages: ChatMessage[],
    emit: (event: ModelStreamEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<ModelResult> {
    // Emit meta — provider is the NATIVE provider actually serving.
    emit({
      type: "meta",
      provider: this.providerId,
      model: this._model,
      profile: this._profile,
    });

    // Transport stall watchdog (same discipline as OpenRouter adapter).
    const abort = new AbortController();
    const abortFromExternal = () => {
      if (!abort.signal.aborted) abort.abort();
    };
    if (abortSignal?.aborted) abortFromExternal();
    abortSignal?.addEventListener("abort", abortFromExternal, { once: true });
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (!abort.signal.aborted) abort.abort();
      }, this._idleStallMs);
    };
    if (this._idleStallMs > 0) armStallTimer();

    try {
      // ─── DIAGNOSTIC (native OpenAI-compatible fetch) — gated by LITT_DIAG=1 ───
      let diagHost = this._endpoint;
      try { diagHost = new URL(this._endpoint).host; } catch { /* keep endpoint */ }
      if (process.env.LITT_DIAG === "1") {
        process.stderr.write(
          `[litt-diag][FETCH-NATIVE] providerId=${this.providerId} host=${diagHost} ` +
          `model=${this._model} max_tokens=${this._maxTokens}\n`,
        );
      }

      // Ollama only: serialize model loads across every LiTT process on
      // this host (shared lockfile gate — one agent performs a cold load
      // at a time, everyone else finds it resident). Warm path costs one
      // cheap /api/ps; soft-fail states are diag-only, never fatal here.
      if (this.providerId === "ollama") {
        const endpoint = this._endpoint.replace(/\/v1\/chat\/completions\/?$/, "");
        if (
          process.env.OLLAMA_ROUTE_STRICT === "1" &&
          !resolveOllamaRouteCandidates((key) => process.env[key])
            .some((candidate) => candidate.endpoint === endpoint)
        ) {
          throw new Error(
            "Strict Ollama routing: inference endpoint is no longer verified.",
          );
        }

        await ensureOllamaModelResident(endpoint, this._model, {
          keepAlive: resolveOllamaKeepAlive(),
          signal: abort.signal,
          onNote: (state, detail) => {
            if (process.env.LITT_DIAG === "1") {
              process.stderr.write(`[litt-diag][ollama-load-gate] ${state} ${detail}\n`);
            }
          },
        });
      }

      if (process.env.OLLAMA_ROUTE_STRICT === "1") {
        const endpoint = this._endpoint.replace(/\/v1\/chat\/completions\/?$/, "");
        if (
          this.providerId !== "ollama" ||
          !resolveOllamaRouteCandidates((key) => process.env[key])
            .some((candidate) => candidate.endpoint === endpoint)
        ) {
          throw new Error("Strict Ollama routing: transport endpoint is not permitted.");
        }
      }

      const response = await fetch(this._endpoint, {
        redirect: "error",
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          model: this._model,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          stream: true,
          // Streaming token counts are opt-in on the OpenAI wire format.
          // Ollama (0.5+) and OpenAI both honour include_usage and emit a
          // final chunk with prompt/completion totals; without it the run
          // had no real usage to report. Providers that reject the field
          // are left untouched.
          ...(this.providerId === "ollama" || this.providerId === "openai"
            ? { stream_options: { include_usage: true } }
            : {}),
          // Provider-boundary parameter translation: OpenAI's newer model
          // families (gpt-5.x, o1, o3, etc.) reject the legacy `max_tokens`
          // parameter and require `max_completion_tokens`. Other
          // OpenAI-compatible providers (xai, deepseek, kimi, mistral, qwen)
          // still use `max_tokens`. Send the right one per provider.
          ...(this.providerId === "openai"
            ? { max_completion_tokens: this._maxTokens }
            : { max_tokens: this._maxTokens }),
          ...(this._tools ? { tools: this._tools, tool_choice: "auto" } : {}),
          // OpenAI reasoning models (gpt-5.x) default to a non-none
          // reasoning_effort that is incompatible with function tools on
          // /chat/completions. When tools are present, explicitly disable
          // reasoning so the model can call functions. Without this OpenAI
          // returns 400: "Function tools with reasoning_effort are not
          // supported ... set reasoning_effort to 'none'."
          ...(this.providerId === "openai" && this._tools
            ? { reasoning_effort: "none" }
            : {}),
          // Ollama's OpenAI bridge also accepts reasoning_effort. Phone-sized
          // thinking models otherwise spend the whole output budget in hidden
          // reasoning and appear to stall (~120s observed on this device).
          ...(this.providerId === "ollama"
            ? { reasoning_effort: resolveOllamaReasoningEffort() }
            : {}),
          // keep_alive only when the operator configured one — unset means
          // the daemon's own default applies (preserves prior behavior).
          ...(this.providerId === "ollama" && resolveOllamaKeepAlive()
            ? { keep_alive: resolveOllamaKeepAlive() }
            : {}),
          // Measured runtime knobs (see resolveOllamaOptions). Omitted when no
          // validated value is configured, so the body is unchanged by default.
          ...(this.providerId === "ollama" && resolveOllamaOptions()
            ? { options: resolveOllamaOptions() }
            : {}),
        }),
        signal: abort.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "unknown error");
        throw new Error(`${this.providerId} API error ${response.status}: ${errorText}`);
      }
      if (!response.body) {
        throw new Error(`${this.providerId} returned no response body`);
      }

      let content = "";
      // Hidden reasoning channel. Verified on this daemon (2026-12-08):
      // litt-tools:4k is a thinking model whose OpenAI-bridge stream puts
      // the whole answer in delta.reasoning and leaves delta.content empty
      // until reasoning finishes — a 96-token cap therefore produced ZERO
      // visible content. LiTT sends reasoning_effort:"none" by default,
      // which restores content; this buffer is the fallback for daemons and
      // models that ignore that field.
      let reasoning = "";
      let totalTokens = 0;
      const isPinned = this._routingMode === "fixed";
      let resolvedModel = this._model;
      // For PINNED routing the configured model is the contract — a
      // provider-reported response model never overwrites it. The actual
      // served model is tracked separately for audit.
      let actualServedModel: string | undefined;
      const nativeToolCalls: Array<{ name: string; args: string }> = [];
      const accumulateToolCalls = (calls: unknown): void => {
        if (!Array.isArray(calls)) return;
        for (const tc of calls as Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>) {
          const idx = tc.index ?? 0;
          nativeToolCalls[idx] ??= { name: "", args: "" };
          if (tc.function?.name) nativeToolCalls[idx].name = tc.function.name;
          if (tc.function?.arguments) nativeToolCalls[idx].args += tc.function.arguments;
        }
      };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        armStallTimer();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;

          try {
            const parsed = JSON.parse(data);
            // Surface upstream errors embedded in SSE chunks (rate limits,
            // credit errors, model unavailable). Without this the provider
            // silently returns empty content and the caller never learns
            // why the stream produced no deltas.
            if (parsed.error) {
              const errMsg = parsed.error.message ?? `${this.providerId} stream error`;
              throw new Error(`${this.providerId} stream error: ${errMsg}`);
            }
            const delta = parsed.choices?.[0]?.delta;
            if (delta?.content) {
              content += delta.content;
              emit({ type: "delta", text: delta.content });
            }
            const reasoningDelta = typeof delta?.reasoning === "string"
              ? delta.reasoning
              : typeof delta?.reasoning_content === "string"
                ? delta.reasoning_content
                : "";
            if (reasoningDelta) reasoning += reasoningDelta;
            accumulateToolCalls(delta?.tool_calls);
            accumulateToolCalls(parsed.choices?.[0]?.message?.tool_calls);
            if (parsed.model) {
              if (isPinned) {
                actualServedModel = parsed.model as string;
              } else {
                resolvedModel = parsed.model as string;
              }
            }
            if (parsed.usage?.total_tokens) totalTokens = parsed.usage.total_tokens;
          } catch (e) {
            // Re-throw upstream provider errors so the agent loop surfaces
            // them instead of silently retrying on empty content.
            if (e instanceof Error && e.message.includes("stream error:")) {
              throw e;
            }
            // Skip malformed/unparseable chunks
          }
        }
      }

      // Reasoning-only completion: the model produced an answer, just not on
      // the visible channel. Reporting empty content would look like a failure
      // and, for a tool-capable model, hide the only output it gave.
      if (!content.trim() && reasoning.trim()) {
        content = reasoning;
        emit({ type: "delta", text: reasoning });
      }

      // Native tool_calls → internal fence format (same as OpenRouter).
      //
      // REVERSE MAPPING: OpenAI called the sanitized function name
      // (e.g. `project_status`). Translate it back to the canonical LiTT
      // tool ID (e.g. `project.status`) so ToolRegistry.execute() dispatches
      // to the right tool.
      const nativeBlocks = nativeToolCalls
        .filter((tc) => tc.name)
        .map((tc) => {
          let inputs: unknown = {};
          if (tc.args) {
            try { inputs = JSON.parse(tc.args); } catch { inputs = { __litt_invalid_arguments__: String(tc.args).slice(0, 200) }; }
          }
          const canonicalToolId = resolveCanonicalToolId(tc.name, this._toolNameMap);
          return `\`\`\`tool_call\n${JSON.stringify({ tool: canonicalToolId, inputs }, null, 2)}\n\`\`\``;
        })
        .join("\n");
      if (nativeBlocks) {
        content = content ? `${content}\n${nativeBlocks}` : nativeBlocks;
      }

      this._activeModel = resolvedModel;

      // Report the provider's own count when it sent one; otherwise report
      // nothing rather than inventing an estimate (total_tokens 0 means
      // "not reported").
      if (totalTokens > 0) {
        emit({ type: "done", model: resolvedModel, usage: { total_tokens: totalTokens }, timing: { ttftMs: 0, generationMs: 0, totalMs: 0 } });
      }

      return {
        content,
        model: resolvedModel,
        actualServedModel,
        provider: this.providerId,
        usage: { total_tokens: totalTokens },
        timing: { ttftMs: 0, generationMs: 0, totalMs: 0 },
        profile: this._profile,
      };
    } catch (err) {
      if (abort.signal.aborted) {
        throw new Error(
          `${this.providerId} stream stalled — no data received for a while. ` +
          "The connection appears to have been dropped, so the run was stopped instead of hanging.",
        );
      }
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
  }

  async health(): Promise<number> {
    const def = getProvider(this.providerId);
    if (!def?.modelsUrl) return 0;
    try {
      const response = await fetch(def.modelsUrl, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      return response.ok ? 1 : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Request headers, with Authorization added only when this adapter
   * actually holds a credential. A local daemon gets none — sending an
   * empty bearer token to localhost would be noise at best and a
   * confusing 401 at worst.
   */
  private authHeaders(base: Record<string, string> = {}): Record<string, string> {
    if (this._credentialless) return base;
    return { ...base, "Authorization": `Bearer ${this._apiKey}` };
  }
}

// ─── Provider resolver — picks the adapter by servedBy ──────────────
//
// This is the bridge between the routing layer (which knows servedBy:
// the provider that SHOULD serve the call) and the adapter layer (which
// actually issues the HTTP request). The resolver honors the routing
// decision: configured direct (BYOK) keys take precedence over the
// OpenRouter fallback because the registry already encodes that
// precedence into servedBy.
//
// Routing precedence (enforced here):
//   1. Explicit OpenRouter selection (servedBy === "openrouter") → OpenRouter
//   2. Native OpenAI-compatible provider with a direct key → native adapter
//   3. OpenRouter fallback only when the native provider has no adapter
//      (Anthropic/Google) OR no direct key, and OpenRouter can service it.
//
// The adapter's `providerId` is the source of truth for which provider
// ACTUALLY handled the request — the controller reads it after streaming
// to display the real served provider, not merely the intended one.

/** A union of both adapter types the resolver can return. */
export type ResolvedModelProvider = OpenRouterModelProvider | OpenAICompatibleModelProvider;

export interface ResolveProviderAdapterOptions {
  /** Native tool definitions to declare on the transport. */
  tools?: ToolDefinition[];
  /** Override max_tokens (defaults to LITT_MAX_TOKENS env or 3000). */
  maxTokens?: number;
  /** Override the stall watchdog (tests inject a tiny value). */
  idleStallMs?: number;
  /**
   * Routing mode — "fixed" for user-pinned models. Forwarded to the local
   * OpenRouterModelProvider so it sends allow_fallbacks=false and preserves
   * the configured model instead of adopting the provider-reported one.
   */
  routingMode?: "auto" | "fixed";
}

/**
 * Resolve which adapter should serve a routed model, and construct it.
 *
 * Throws a clear error when no adapter can service the model (e.g. the
 * native provider has no direct key AND no OpenRouter fallback is
 * available) — never silently falls back to a provider that will fail.
 */
export function resolveProviderAdapter(
  routed: RoutedModel,
  options: ResolveProviderAdapterOptions = {},
): ResolvedModelProvider {
  const tools = options.tools;
  const maxTokens = options.maxTokens;
  const idleStallMs = options.idleStallMs;
  const servedBy = routed.servedBy;

  if (process.env.OLLAMA_ROUTE_STRICT === "1" && servedBy === "ollama") {
    if (!routed.localEndpoint || routed.localEndpoint !== resolveLocalLaneEndpoint()) {
      throw new Error("Strict Ollama routing: a verified execution endpoint is required.");
    }
  }

  if (process.env.OLLAMA_ROUTE_STRICT === "1" && servedBy !== "ollama") {
    throw new Error(
      "Strict Ollama routing: non-Ollama providers are blocked.",
    );
  }

  // 0. Local daemon (Ollama / LM Studio) → local adapter, no credential.
  //
  //    This branch has to come FIRST. Local providers have no envKey, so
  //    every credential-based check below rejects them, and routing that
  //    correctly selected qwen3:4b or litt-coder:3b would end at "no
  //    provider adapter can service this model: OPENROUTER_API_KEY is not
  //    configured" — an auth error for a lane that needs no auth.
  if (LOCAL_DAEMON_PROVIDERS.has(servedBy)) {
    const def = getProvider(servedBy);
    const modelId = routed.providerModelId ?? routed.openRouterModelId;
    if (!modelId) {
      throw new Error(`No provider model id for ${routed.label} (servedBy ${servedBy})`);
    }
    return new OpenAICompatibleModelProvider({
      providerId: servedBy,
      // Ollama and LM Studio both expose an OpenAI-compatible route; the
      // catalog's chatUrl is Ollama's NATIVE /api/chat, which speaks a
      // different wire format, so derive the compatible one.
      endpoint: servedBy === "ollama" && routed.localEndpoint
        ? `${routed.localEndpoint}/v1/chat/completions`
        : openAiCompatibleLocalEndpoint(servedBy, def?.chatUrl),
      credentialless: true,
      model: modelId,
      tools,
      maxTokens,
      idleStallMs,
      routingMode: options.routingMode,
    });
  }

  // 1. Native OpenAI-compatible provider with a direct key → native adapter.
  if (OPENAI_COMPATIBLE_NATIVE_PROVIDERS.has(servedBy)) {
    const def = getProvider(servedBy);
    const apiKey = def?.envKey ? process.env[def.envKey] : undefined;
    if (def?.chatUrl && apiKey) {
      const modelId = routed.providerModelId ?? routed.openRouterModelId;
      if (!modelId) {
        throw new Error(`No provider model id for ${routed.label} (servedBy ${servedBy})`);
      }
      return new OpenAICompatibleModelProvider({
        providerId: servedBy,
        endpoint: def.chatUrl,
        apiKey,
        model: modelId,
        tools,
        maxTokens,
        idleStallMs,
        routingMode: options.routingMode,
      });
    }
    // Direct key missing — fall through to OpenRouter fallback below.
  }

  // 2. OpenRouter — explicitly selected, or fallback for a model whose
  //    own provider cannot serve it here. Fallback is OPT-IN ONLY
  //    (policy C): silently rerouting a native-provider request through
  //    OpenRouter bills a different provider and masks the real fault,
  //    so it requires LITT_ALLOW_OPENROUTER_FALLBACK=1. Explicit
  //    OpenRouter selection (servedBy === "openrouter") is unaffected,
  //    as is a native provider whose key IS configured but that has no
  //    OpenAI-compatible adapter here (OpenRouter is then the only path).
  if (routed.openRouterModelId && hasProviderKey()) {
    const nativeDef = OPENAI_COMPATIBLE_NATIVE_PROVIDERS.has(servedBy)
      ? getProvider(servedBy)
      : undefined;
    const nativeKeyConfigured = !!(
      nativeDef?.envKey && process.env[nativeDef.envKey]
    );
    if (nativeDef && !nativeKeyConfigured && !openRouterFallbackAllowed()) {
      const envKeyName = nativeDef.envKey ?? servedBy.toUpperCase() + "_API_KEY";
      throw new Error(
        `Cannot serve ${routed.label}: ${envKeyName} is not configured. ` +
        `Refusing to silently reroute a ${servedBy} request through OpenRouter. ` +
        `Fix the ${servedBy} configuration, select an OpenRouter model explicitly, ` +
        `or set LITT_ALLOW_OPENROUTER_FALLBACK=1 to permit fallback.`,
      );
    }
    return new OpenRouterModelProvider({
      model: routed.openRouterModelId,
      tools,
      maxTokens,
      idleStallMs,
      routingMode: options.routingMode,
    });
  }

  // 3. Nothing can service this model — surface a clear error instead of
  //    silently constructing an adapter that will fail with a confusing
  //    credit/auth error at stream time.
  const needed = servedBy === "openrouter"
    ? "OPENROUTER_API_KEY"
    : OPENAI_COMPATIBLE_NATIVE_PROVIDERS.has(servedBy)
      ? `${getProvider(servedBy)?.envKey ?? servedBy.toUpperCase() + "_API_KEY"} (or OPENROUTER_API_KEY as fallback)`
      : `a direct ${servedBy} key or OPENROUTER_API_KEY`;
  throw new Error(
    `No provider adapter can service ${routed.label}: ${needed} is not configured. ` +
    `Routing resolved servedBy="${servedBy}" but no matching credential is available.`,
  );
}

// ─── Provider display label ─────────────────────────────────────────

/**
 * Human label for a provider id, for the status bar / header.
 *   "openai" → "OpenAI", "openrouter" → "OpenRouter", etc.
 */
export function providerLabel(id: ProviderId | string | null | undefined): string {
  if (!id) return "";
  const def = getProvider(id as ProviderId);
  if (def) return def.label;
  return id.charAt(0).toUpperCase() + id.slice(1);
}
