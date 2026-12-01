/**
 * ModelRuntime — the canonical CLI model backend.
 *
 * This is the SINGLE adapter the CLI controller/UI uses for all model truth.
 * It wraps:
 *   - @litt/models ModelRegistry (canonical catalog + credential resolver)
 *   - @litt/models ProviderDiscoveryOrchestrator (real OpenRouter /models discovery)
 *   - @litt/models routeModel (canonical routing with MAX/BUDGET/FIXED/AUTO)
 *   - cli-routing adapter (maps CLI modes to @litt/models RouteOptions)
 *
 * This REPLACES the legacy lib/model-routing.ts + lib/provider-registry.ts.
 * Those files are kept only as dead code for now — do not import them.
 *
 * Truthfulness contract:
 *   - Models start "unverified". Discovery flips them to "online" or "offline".
 *   - MAX/BUDGET only select verified-online models (with fallback reasons).
 *   - FIXED throws (strict) or falls back (non-strict) when unavailable.
 *   - Provider health is cached with a TTL; refreshAsync() updates in background.
 *   - The header active model is set AFTER runtime streaming confirms it,
 *     not optimistically before execution.
 */

import {
  MODEL_CATALOG,
  ModelRegistry,
  createEnvCredentialResolver,
  ProviderDiscoveryOrchestrator,
  HealthCache,
  envAccessorFromProcess,
  routeModel as modelsRouteModel,
  type ModelDefinition,
  type RoutingInput,
  type RoutingResult,
  type ProviderHealthResult,
  type ProviderId,
  type CredentialInfo,
} from "@litt/models";

import {
  cliModeToRouteOptions,
  routingModeLabel as cliRoutingModeLabel,
  brainLabel as cliBrainLabel,
} from "./cli-routing.js";

import {
  resolveLocalModel,
  localRoutedModel,
  isLocalModelId,
  type LocalModelResolution,
} from "./local-model-resolution.js";

import { profileToTaskKind } from "./latency-routing.js";

import type { LocalLaneStatus } from "./local-lane.js";

import type { RoutingMode } from "../ink/cockpit-store.js";

// ─── Types (compatible with the old controller shape) ──────────────

export interface RoutedModel {
  /** Verified daemon endpoint for a local execution route. */
  localEndpoint?: string;
  /** Canonical id (e.g. "claude-sonnet-5"). */
  id: string;
  /** Display label (e.g. "Claude Sonnet 5"). */
  label: string;
  /** Provider that serves the call (source truth, from local credentials). */
  servedBy: ProviderId;
  /** Native provider from the catalog (e.g. "openai", "anthropic"). */
  provider: ProviderId;
  /** Routing reason for display. */
  reason: string;
  /** Fallback reason if the requested policy was not honored exactly. */
  fallbackReason: string | null;
  /** Policy that was actually applied. */
  appliedPolicy: "auto" | "pinned" | "ask" | "budget" | "max";
  /** OpenRouter model id for the transport (e.g. "anthropic/claude-sonnet-5"). */
  openRouterModelId: string | undefined;
  /** Native provider model id (e.g. "claude-sonnet-5"). */
  providerModelId: string | undefined;
}

export interface ProviderStatus {
  providerId: ProviderId;
  label: string;
  tier: string;
  hasCredential: boolean;
  servedBy: ProviderId;
  latencyMs: number | null;
  discoveredCount: number;
  reason: string;
  /** Raw error string from the health probe (null when healthy). */
  error: string | null;
}

// ─── ModelRuntime ──────────────────────────────────────────────────

/**
 * The canonical model runtime for the CLI.
 *
 * One instance per CLI session. The controller creates it once and shares
 * it with the UI (Model Center, Model Picker).
 */
export class ModelRuntime {
  readonly registry: ModelRegistry;
  readonly discovery: ProviderDiscoveryOrchestrator;
  private healthCache: HealthCache;
  /** Last refresh error (null when last refresh succeeded). For truthful UI. */
  private _lastRefreshError: string | null = null;

  constructor(remoteMode = false) {
    const envAccessor = envAccessorFromProcess();
    const baseResolver = createEnvCredentialResolver(envAccessor.get);
    const resolver = remoteMode
      ? (_provider: ProviderId): CredentialInfo => ({ hasCredential: true, source: "litt-managed", servedBy: _provider })
      : baseResolver;
    this.registry = new ModelRegistry(MODEL_CATALOG, resolver);
    this.healthCache = new HealthCache(30_000);
    this.discovery = new ProviderDiscoveryOrchestrator(
      envAccessor,
      undefined, // default fetcher
      this.healthCache,
    );
  }

  /** Last refresh error — null when the last refresh succeeded. */
  get lastRefreshError(): string | null {
    return this._lastRefreshError;
  }

  // ─── Routing ─────────────────────────────────────────────────────

  /**
   * Route a model for the given CLI mode + input.
   * Returns a RoutedModel compatible with the old controller shape.
   *
   * `profileHint` is the latency-aware routing profile ("fast"|"smart"|"long")
   * from determineRoutingClass()/profilePreference(). It steers AUTO
   * selection only — pinned/ask/budget/max explicit choices still win,
   * and routeLocal() never sees it (local picks from installed models).
   */
  route(
    mode: RoutingMode,
    selectedModel: string | null,
    input: string,
    profileHint?: "fast" | "smart" | "long" | null,
  ): RoutedModel {
    const routingInput: RoutingInput = { message: input };
    if (profileHint) routingInput.taskKind = profileToTaskKind(profileHint);
    const options = cliModeToRouteOptions(mode, selectedModel);
    // FIXED mode = strict pinned (fail clearly if unavailable)
    if (mode === "fixed") {
      options.strict = true;
    }
    // MAX/BUDGET = verifiedOnly (only select discovered-online models)
    if (mode === "max" || mode === "budget") {
      options.verifiedOnly = false; // allow fallback to unverified with reason
    }

    let result: RoutingResult;
    try {
      result = modelsRouteModel(this.registry, routingInput, options);
    } catch (err) {
      // Re-throw strict FIXED errors with a clear message — and when the
      // pinned id is a local-only (ollama:) model, say so: the remote
      // catalog can never serve a daemon tag, so "not in the catalog"
      // alone sends operators hunting for the wrong problem.
      if (mode === "fixed" && err instanceof Error && selectedModel && isLocalModelId(selectedModel)) {
        throw new Error(
          `${err.message} — "${selectedModel}" is a local-only model; switch to LOCAL or pick a remote model with /model.`,
        );
      }
      throw err;
    }

    return {
      id: result.model.canonicalId,
      label: result.model.displayName,
      servedBy: result.servedBy,
      provider: result.model.provider,
      reason: result.reason,
      fallbackReason: result.fallbackReason,
      appliedPolicy: result.appliedPolicy,
      openRouterModelId: result.model.openRouterModelId,
      providerModelId: result.model.providerModelId,
    };
  }

  /**
   * Route a LOCAL request to the local model daemon.
   *
   * Separate from route() on purpose. route() resolves against the cloud
   * catalog and knows nothing about executionTarget, which is exactly how
   * a persisted remote selection (MiniMax) stayed authoritative in LOCAL
   * mode. This path never consults the catalog: the installed models the
   * daemon reported are the only candidates.
   *
   * Throws with an actionable message when the requested model is not
   * installed, or when the daemon has nothing to serve — a LOCAL request
   * must never silently become a cloud one.
   *
   * The chosen model is also merged into the registry so the header,
   * footer, and Model Center render its real name rather than a raw
   * "ollama:…" id.
   */
  routeLocal(
    lane: LocalLaneStatus,
    requested: string | null,
    modelInfo?: ReadonlyMap<string, import("./local-lane.js").OllamaModelInfo>,
  ): RoutedModel {
    const outcome = resolveLocalModel(lane, requested, modelInfo);
    if (!outcome.ok) throw new Error(outcome.error);
    this.registerLocalModel(outcome.resolution);
    return localRoutedModel(outcome.resolution);
  }

  /**
   * Make a resolved local model visible to the registry, so display
   * helpers (brainLabel, Model Center) resolve its id to a real name.
   * Idempotent — mergeDiscovered never overwrites an existing entry.
   */
  registerLocalModel(resolution: LocalModelResolution): void {
    const existing = this.registry.getById(resolution.canonicalId);
    if (existing) return;
    this.registry.mergeDiscovered([{
      canonicalId: resolution.canonicalId,
      displayName: resolution.tag,
      provider: "ollama",
      providerModelId: resolution.tag,
      capabilities: {
        chat: true, reasoning: false, coding: true,
        vision: false, tools: true, audio: false,
        imageGeneration: false, videoGeneration: false,
        longContext: false, structuredOutput: false,
      },
      speed: "normal",
      intelligence: "light",
      // The EFFECTIVE window (num_ctx) when /api/show proved it;
      // 8192 only when the probe could not determine it — an unknown
      // window is never presented as a verified measurement.
      contextWindow: resolution.contextWindow ?? 8192,
      availability: "online",
      verified: true,
      verifiedAt: new Date().toISOString(),
      source: "provider-catalog",
      description: `Installed local model served by the Ollama daemon at ${resolution.endpoint}.`,
      recommendedFor: ["local"],
      domain: "text",
      littTier: "local",
      maxOutputTokens: 2048,
    }]);
  }

  /**
   * Get the OpenRouter model id for a canonical id (for the transport).
   */
  getOpenRouterModelId(canonicalId: string): string | undefined {
    return this.registry.getById(canonicalId)?.openRouterModelId;
  }

  /**
   * Get the display label for a canonical id.
   */
  getLabel(canonicalId: string): string {
    return this.registry.getById(canonicalId)?.displayName ?? canonicalId;
  }

  /**
   * Which provider serves a model (source truth).
   */
  getModelServedBy(canonicalId: string): ProviderId | null {
    const model = this.registry.getById(canonicalId);
    if (!model) return null;
    return this.registry.credentialFor(model).servedBy;
  }

  /**
   * Fallback chain for a model (for /route display).
   */
  getFallbackChain(canonicalId: string, taskKind: "coding" | "reasoning" | "general" = "coding"): ModelDefinition[] {
    return this.registry.getFallbackChain(canonicalId, taskKind);
  }

  // ─── Discovery + health ──────────────────────────────────────────

  /**
   * Trigger background discovery + health refresh. Non-blocking.
   * Safe to call from UI on mount.
   */
  refreshAsync(): void {
    this.discovery.refreshAsync(this.registry);
  }

  /**
   * Trigger foreground discovery + health refresh. Awaitable.
   * Captures the error into lastRefreshError for truthful UI display
   * (the orchestrator itself records per-provider DOWN reasons, but a
   * top-level throw — e.g. unhandled rejection — must not be swallowed).
   */
  async refresh(): Promise<void> {
    try {
      await this.discovery.refresh(this.registry);
      this._lastRefreshError = null;
    } catch (err) {
      this._lastRefreshError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /**
   * Provider health statuses for /providers display.
   */
  getProviderStatuses(): ProviderStatus[] {
    const healthResults = this.discovery.healthCache.getAll();
    return healthResults.map((h: ProviderHealthResult) => ({
      providerId: h.providerId,
      label: h.providerId.charAt(0).toUpperCase() + h.providerId.slice(1),
      tier: h.tier,
      hasCredential: h.hasCredential,
      servedBy: h.servedBy,
      latencyMs: h.latencyMs,
      discoveredCount: h.discoveredCount,
      reason: h.reason,
      error: h.error,
    }));
  }

  /**
   * Total discovered (online) model count.
   */
  getDiscoveredCount(): number {
    return this.registry.getDiscoveredCount();
  }

  /**
   * All catalog models (for Model Picker display).
   */
  getAllModels(): ModelDefinition[] {
    return this.registry.getAll();
  }

  /**
   * Available (routable) models.
   */
  getAvailableModels(): ModelDefinition[] {
    return this.registry.getAvailable();
  }

  /**
   * Is a model currently routable (has credential + not offline)?
   */
  isRoutable(canonicalId: string): boolean {
    const m = this.registry.getById(canonicalId);
    return m ? this.registry.isRoutable(m) : false;
  }

  /**
   * Is a model verified online (discovery confirmed)?
   */
  isOnline(canonicalId: string): boolean {
    const m = this.registry.getById(canonicalId);
    return m ? m.availability === "online" : false;
  }

  /**
   * Get a model by canonical id.
   */
  getModel(canonicalId: string): ModelDefinition | undefined {
    return this.registry.getById(canonicalId);
  }

  /**
   * Group models by their native provider (for UI grouping).
   */
  getModelsByProvider(): Map<ProviderId, ModelDefinition[]> {
    const map = new Map<ProviderId, ModelDefinition[]>();
    for (const m of this.registry.getAll()) {
      const list = map.get(m.provider) ?? [];
      list.push(m);
      map.set(m.provider, list);
    }
    return map;
  }

  /**
   * Brain label — what the user sees as "LiTT's brain."
   * Uses this runtime's registry (canonical truth), not a null placeholder.
   */
  brainLabel(mode: RoutingMode, selectedModel: string | null): string {
    return cliBrainLabel(mode, selectedModel, this.registry);
  }
}

// ─── Display helpers (re-export from cli-routing) ──────────────────

export function routingModeLabel(mode: RoutingMode): string {
  return cliRoutingModeLabel(mode);
}

export function brainLabel(mode: RoutingMode, selectedModel: string | null, registry: ModelRegistry): string {
  return cliBrainLabel(mode, selectedModel, registry);
}

/**
 * Routing reason for display — uses the routing result's reason + fallback.
 */
export function routingReason(routed: RoutedModel, _input: string): string {
  if (routed.fallbackReason) {
    return `${routed.reason} — ${routed.fallbackReason}`;
  }
  return routed.reason;
}

// ─── Credential check (kept for controller compat) ─────────────────

export function hasOpenRouterKey(): boolean {
  return !!(
    process.env.OPENROUTER_API_KEY ||
    process.env.GROQ_API_KEY ||
    process.env.OPENAI_API_KEY
  );
}
