/**
 * Local model lane — is there a model on THIS machine (or the PC it can
 * reach) that can serve a request right now?
 *
 * The capability gate must never guess at this. "Ollama is probably
 * running" is exactly the kind of assumption that produces a cockpit
 * claiming a local lane it cannot use, or — the failure this module was
 * written for — demanding `litt login` from a user whose local model was
 * sitting there ready the whole time.
 *
 * So availability is a fact obtained by asking: GET /api/tags against the
 * Ollama endpoint, with a short timeout, and only "the daemon answered AND
 * listed at least one model" counts as available. Since "the Ollama
 * endpoint" is no longer a single fixed address — the PC may be reachable
 * on localhost, the home LAN, or only via Tailscale depending on where
 * this device is — the probe tries candidates in that priority order via
 * @litt/models' probeOllamaRoute() and reports which one actually
 * answered (LOCAL OLLAMA / LAN OLLAMA / TAILSCALE OLLAMA).
 *
 * The probe is cached briefly. A cockpit asks this on every submit, and a
 * per-keystroke HTTP request is waste; a few seconds of staleness is not,
 * because a model daemon appearing or disappearing mid-second, or the
 * phone hopping networks mid-second, is not a case worth optimising for.
 */

import {
  resolveOllamaEndpoint,
  ollamaEndpointSource,
  probeOllamaRoute,
  ollamaShowContextWindow,
  ollamaShowCapabilities,
  OLLAMA_ROUTE_LABELS,
  ollamaEndpointTier,
  type OllamaRouteTier,
  type OllamaRouteCandidate,
} from "@litt/models";
import {
  readNegativeProbe,
  writeNegativeProbe,
  clearNegativeProbe,
  tryAcquireProbeLock,
  waitForNegativeProbe,
} from "./probe-cache.js";

/** How long a probe result stays fresh. */
const PROBE_CACHE_MS = 10_000;

/**
 * How long a NEGATIVE result stays usable across processes. Short enough
 * that a daemon started seconds later recovers on its own, long enough that
 * a burst of `litt ask` processes shares one verdict instead of paying the
 * probe budget each. Set LITT_OLLAMA_NEGATIVE_TTL_MS=0 to disable, or
 * LITT_OLLAMA_NEGATIVE_CACHE=0 for a hard off switch.
 */
const NEGATIVE_TTL_MS = (() => {
  const raw = process.env.LITT_OLLAMA_NEGATIVE_TTL_MS;
  if (raw === undefined || raw.trim() === "") return 30_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30_000;
})();

/**
 * Overall probe budget for the whole probe, in ms.
 *
 * The probe races its candidates (local → LAN → Tailscale) in parallel, so
 * this bounds the ENTIRE probe rather than each hop. Phase-3 raised it 3s→8s
 * because a busy Ollama swapping models can stall /api/tags past 3s (observed
 * live in endurance iter-155) — a slow-but-alive daemon still gets its full
 * budget here.
 *
 * Why this matters: when the probe ran sequentially, a phone whose PC was
 * asleep paid this timeout once per hung hop (up to 3 × 8s = 24s), all of it
 * before the agent loop started and therefore invisible to `durationMs`. That
 * was the ~16–24s pre-loop stall behind the reported "23s total / 2.8s agent".
 *
 * Override via LITT_OLLAMA_TIMEOUT (ms). Default 8_000 when unset.
 */
const PROBE_TIMEOUT_MS = Number(process.env.LITT_OLLAMA_TIMEOUT ?? "") || 8_000;

/**
 * Probe all candidate routes at once. Priority still decides which route is
 * reported (local > LAN > Tailscale when several answer) — see
 * ProbeOllamaRouteOptions.parallel.
 */
const PROBE_IN_PARALLEL = true;

export interface LocalLaneStatus {
  /** True only when the daemon answered AND has at least one model. */
  available: boolean;
  /** Model tags the daemon reported, e.g. ["qwen3:4b", "litt-coder:3b"]. */
  models: string[];
  /** The endpoint that answered (or the highest-priority one tried, if none did). */
  endpoint: string;
  /**
   * Why the lane is unavailable. null when it IS available.
   * Never contains credentials — the local lane has none.
   */
  reason: string | null;
  /**
   * Which network tier answered: "local" | "lan" | "tailscale", or null
   * when unavailable. Optional so existing literals built without it
   * (tests, fixtures) keep type-checking.
   */
  route?: OllamaRouteTier | null;
  /** Display label for the active route: "LOCAL OLLAMA" / "LAN OLLAMA" / "TAILSCALE OLLAMA". */
  routeLabel?: string;
}

export interface ProbeLocalLaneOptions {
  /**
   * Force a single specific endpoint, skipping local/LAN/Tailscale
   * candidate resolution entirely. Used by tests and any caller that
   * already knows exactly where to look.
   */
  endpoint?: string;
  /** Injected fetch, for tests. */
  fetchImpl?: typeof fetch;
  /** Skip the cache and probe again. */
  force?: boolean;
  /** Per-candidate timeout in ms. */
  timeoutMs?: number;
}

function routePolicyKey(): string {
  return JSON.stringify([
    "OLLAMA_ROUTE_STRICT",
    "OLLAMA_ROUTE_ORDER",
    "LITT_OLLAMA_URL",
    "OLLAMA_LOCAL_URL",
    "OLLAMA_LAN_URL",
    "OLLAMA_TAILSCALE_URL",
    "OLLAMA_HOST_PC",
    "OLLAMA_HOST",
    "OLLAMA_BASE_URL",
    "LITT_LOCAL_ONLY",
    "LITT_LOCAL_MODE",
  ].map((key) => process.env[key] ?? ""));
}

interface CacheEntry {
  policyKey: string;
  at: number;
  status: LocalLaneStatus;
}

let cache: CacheEntry | null = null;

/**
 * The Ollama endpoint to use for an actual request.
 *
 * Returns the endpoint the most recent successful probeLocalLane() found
 * reachable — LOCAL, LAN, or Tailscale, whichever answered — so a request
 * always lands on the same host the availability check just proved is
 * alive. Before any probe has run, falls back to the static single-shot
 * resolver (LITT_OLLAMA_URL / OLLAMA_HOST_PC / OLLAMA_HOST /
 * OLLAMA_BASE_URL / localhost) from @litt/models.
 */
export function resolveLocalLaneEndpoint(): string {
  if (
    cache?.status.available &&
    cache.policyKey === routePolicyKey() &&
    Date.now() - cache.at < PROBE_CACHE_MS
  ) return cache.status.endpoint;
  if (process.env.OLLAMA_ROUTE_STRICT === "1") {
    throw new Error(
      "Strict Ollama routing: no verified endpoint. Probe the configured routes first.",
    );
  }
  return resolveOllamaEndpoint((key) => process.env[key]);
}

/**
 * Diagnostic: which env var was honoured for the current STATIC endpoint
 * (ignores any live probe result)?
 * Returns "LITT_OLLAMA_URL", "OLLAMA_HOST_PC", "OLLAMA_HOST",
 * "OLLAMA_BASE_URL", "override", or "default".
 */
export function localLaneEndpointSource(): string {
  return ollamaEndpointSource((key) => process.env[key]);
}

/**
 * Probe the local model lane.
 *
 * With no explicit `options.endpoint`, tries candidates in priority
 * order — this machine's own Ollama, the home LAN, then Tailscale — via
 * @litt/models' probeOllamaRoute(), and reports which one answered.
 *
 * Never throws: an unreachable daemon is a normal, expected answer, not
 * an error condition. Callers get `available: false` and an actionable
 * reason (which routes were tried and why each failed).
 */
export async function probeLocalLane(
  options: ProbeLocalLaneOptions = {},
): Promise<LocalLaneStatus> {
  const forcedEndpoint = options.endpoint;
  if (process.env.OLLAMA_ROUTE_STRICT === "1" && forcedEndpoint !== undefined) {
    return {
      available: false,
      models: [],
      endpoint: "",
      reason: "Explicit probe overrides are disabled in strict routing mode.",
      route: null,
      routeLabel: "",
    };
  }
  const policyKey = routePolicyKey();

  if (
    !options.force &&
    cache &&
    cache.policyKey === policyKey &&
    Date.now() - cache.at < PROBE_CACHE_MS &&
    (forcedEndpoint === undefined || cache.status.endpoint === forcedEndpoint)
  ) {
    return cache.status;
  }

  // A forced endpoint is still SOMEWHERE: label it by its address. A
  // phone pointed at its PC reported "LOCAL OLLAMA http://100.x", which
  // reads as on-device inference on every surface that prints the lane.
  const forcedTier: OllamaRouteTier = forcedEndpoint
    ? ollamaEndpointTier(forcedEndpoint)
    : "local";
  const candidates: OllamaRouteCandidate[] | undefined = forcedEndpoint
    ? [{ tier: forcedTier, label: OLLAMA_ROUTE_LABELS[forcedTier], endpoint: forcedEndpoint }]
    : undefined;

  // ─── Cross-process negative cache ───────────────────────────────
  // Only a real probe is cached, never an injected transport (tests), a
  // forced endpoint, an explicit refresh, or an opt-out.
  const negativeCacheable =
    !options.force &&
    forcedEndpoint === undefined &&
    options.fetchImpl === undefined &&
    NEGATIVE_TTL_MS > 0 &&
    process.env.LITT_OLLAMA_NEGATIVE_CACHE !== "0";

  if (negativeCacheable) {
    const remembered = readNegativeProbe(policyKey);
    if (remembered) {
      cache = { at: Date.now(), status: remembered, policyKey };
      return remembered;
    }
  }

  // Single-flight across processes: the first process probes, the rest wait
  // for its verdict rather than each spending a full timeout budget.
  const lock = negativeCacheable
    ? tryAcquireProbeLock(policyKey, {
        staleMs: (options.timeoutMs ?? PROBE_TIMEOUT_MS) * 3,
      })
    : null;
  if (negativeCacheable && !lock) {
    const shared = await waitForNegativeProbe(policyKey, {
      timeoutMs: Math.min(2_000, options.timeoutMs ?? PROBE_TIMEOUT_MS),
    });
    if (shared) {
      cache = { at: Date.now(), status: shared, policyKey };
      return shared;
    }
  }

  try {
    const result = await probeOllamaRoute({
      candidates,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      parallel: PROBE_IN_PARALLEL,
    });

    // NO timeout retry. The probe already races every candidate inside one
    // budget, so a second pass only doubles the worst case (2 × 8s for the
    // same unanswered question) and was measured as pure added latency on an
    // unavailable daemon. Recovery is handled by the negative-cache TTL
    // instead: a daemon that comes up is seen within one TTL, and a caller
    // that needs certainty now passes { force: true }.
    const status: LocalLaneStatus = result.ok
      ? {
          available: true,
          models: result.models,
          endpoint: result.endpoint as string,
          reason: null,
          route: result.tier,
          routeLabel: result.label,
        }
      : {
          available: false,
          models: [],
          endpoint: forcedEndpoint ?? result.attempts[0]?.endpoint ?? "http://localhost:11434",
          reason: singleCandidateReason(result.attempts) ?? result.reason,
          route: null,
          routeLabel: "",
        };

    cache = { at: Date.now(), status, policyKey };
    // Recovery detection: ANY successful probe erases the negative evidence
    // immediately — including a forced one — so no other process reuses a
    // stale "not running". Only writing needs the cacheability gate.
    if (status.available) clearNegativeProbe(policyKey);
    else if (negativeCacheable) writeNegativeProbe(policyKey, status, NEGATIVE_TTL_MS);
    return status;
  } finally {
    lock?.release();
  }
}

/**
 * When exactly one endpoint was tried — no LAN/Tailscale tier configured,
 * the common case for a plain local install — report the failure in the
 * original single-endpoint wording ("local model daemon not reachable at
 * ...") instead of the multi-route diagnostic. Existing callers and error
 * strings depend on this exact phrasing. Once more than one route is
 * configured, the richer multi-route reason from probeOllamaRoute (which
 * names every tier tried) takes over.
 */
function singleCandidateReason(attempts: { endpoint: string; error: string | null }[]): string | null {
  if (attempts.length !== 1) return null;
  const [attempt] = attempts;
  if (!attempt.error) return null;
  if (attempt.error.startsWith("HTTP ")) {
    return `local model daemon returned ${attempt.error}`;
  }
  if (attempt.error === "reachable but no models installed") {
    return "local model daemon is running but has no models installed";
  }
  return `local model daemon not reachable at ${attempt.endpoint} (${attempt.error})`;
}

/**
 * Pick the model to serve a local request, preferring LiTT's own coder
 * build, then a general local worker, then whatever is installed.
 *
 * Returns null when nothing is installed.
 */
export function selectLocalModel(models: string[], preferred?: string): string | null {
  if (preferred && models.includes(preferred)) return preferred;
  for (const candidate of LOCAL_MODEL_PREFERENCE) {
    const hit = models.find((m) => m === candidate || m.startsWith(`${candidate}:`));
    if (hit) return hit;
  }
  return models[0] ?? null;
}

/**
 * Preference order for the local lane. LiTT's own tuned builds first —
 * when the operator has installed them they meant for LiTT to use them —
 * then known-good general local models.
 */
const LOCAL_MODEL_PREFERENCE = [
  // Order is benchmark-driven (scripts/bench-models.mjs, 2026-12-10,
  // local Ollama, no downloads): litt-opencode:8k and litt-builder:8k
  // scored 100% on instruction following, correct tool choice and
  // reasoning; litt-tools:4k scored 0% on all three. The strongest
  // qualified builds lead; lightweight builds keep the bounded,
  // interactive tasks they are fit for (see FAST_LOCAL_MODEL_PREFERENCE).
  "litt-opencode",
  "litt-builder",
  "litt-fast",
  "litt-hermes",
  "litt-tools",
  "litt-coder:8k",
  "litt-coder:fast",
  "litt-coder:3b",
  "qwen2.5-coder:1.5b",
  "qwen2.5-coder:3b",
  "qwen3:4b",
  "qwen3:4b-instruct",
  "litt-hermes",
  "litt-oc-phone:1.7b-8k",
];

/**
 * Keep-alive window for the warmed local model. Ollama evicts a resident
 * model ~5m after its last request; a CLI session that chats every few
 * minutes then pays the full ~30s cold load again on a 3 GB card.
 * 30m keeps the model warm across realistic interactive gaps without
 * pinning VRAM forever.
 */
const WARM_KEEP_ALIVE = "30m";

/**
 * Load (or refresh residency of) a local model in the background.
 *
 * Fires a zero-output `/api/generate` request with `keep_alive` — Ollama
 * loads the model into VRAM/system RAM without producing tokens, so the
 * first real user request pays ~70ms first-token instead of the ~30s
 * cold load measured on this machine (GTX 1050, litt-fast:2k).
 *
 * Fire-and-forget contract: never throws, never blocks, never surfaces
 * an error — a failed warmup simply means the next real request pays
 * the normal load cost. Callers should `void` the promise.
 */
export async function warmLocalModel(
  endpoint: string,
  model: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    await fetchImpl(`${endpoint}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: "", stream: false, keep_alive: WARM_KEEP_ALIVE }),
    });
  } catch {
    /* warmup is opportunistic — ignore */
  }
}

/** Drop the cached probe result (tests, and after an explicit /local). */
export function resetLocalLaneCache(): void {
  cache = null;
  infoCache = null;
  // Drop the on-disk negative entry for the CURRENT policy too, so a reset
  // really means "probe again" — including for the next process.
  clearNegativeProbe(routePolicyKey());
}

// ─── Per-model /api/show facts (context window + capabilities) ──────

/**
 * What `/api/show` proves about one installed model: the EFFECTIVE
 * context window (the model's num_ctx, not the trained maximum) and the
 * capability list ("tools", "thinking", "vision", ...). Either field may
 * be absent when the daemon's response lacks it — callers must treat
 * unknown as unknown, never as a guess.
 */
export interface OllamaModelInfo {
  contextWindow: number | null;
  capabilities: string[];
}

/** How long per-model show facts stay fresh — same rationale as the lane probe. */
const MODEL_INFO_CACHE_MS = 30_000;
/** /api/show is cheap on a warm daemon; keep the per-model probe bounded. */
const MODEL_INFO_TIMEOUT_MS = 5_000;
/**
 * Cap parallel /api/show calls — a daemon with dozens of models must not
 * stampede it. Raised from 6: a live `litt ask --json` latency bisection
 * (LITT_PERF=1, 2026-12-08) measured a realistic 7-model install taking
 * two sequential waves (6, then 1) at the old cap — pure added latency on
 * the hot path for every local ask, for no protective benefit at that
 * install size. 16 still caps a daemon with genuinely "dozens" of models
 * (the original protective intent) while letting realistic installs
 * finish in one wave.
 */
const MODEL_INFO_CONCURRENCY = 16;

interface ModelInfoCacheEntry {
  at: number;
  endpoint: string;
  modelsKey: string;
  info: Map<string, OllamaModelInfo>;
}

let infoCache: ModelInfoCacheEntry | null = null;

async function showOneModel(
  endpoint: string,
  tag: string,
  fetchImpl: typeof fetch,
): Promise<OllamaModelInfo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_INFO_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${endpoint}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: tag }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return {
      contextWindow: ollamaShowContextWindow(body),
      capabilities: ollamaShowCapabilities(body),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch effective per-model facts for every tag the lane reported.
 *
 * One POST /api/show per installed model, bounded concurrency, short
 * timeout, result cached ~30s. NEVER throws and never blocks routing on
 * a slow daemon: models whose show call fails are simply absent from the
 * returned map — callers treat "no info" as "unknown", which preserves
 * the pre-existing behaviour for that model.
 *
 * Returns an empty map when the lane is unavailable.
 */
export async function probeLocalModelInfo(
  lane: Pick<LocalLaneStatus, "available" | "models" | "endpoint">,
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<Map<string, OllamaModelInfo>> {
  const out = new Map<string, OllamaModelInfo>();
  if (!lane.available || lane.models.length === 0) return out;
  const fetchImpl = options.fetchImpl ?? fetch;
  const modelsKey = [...lane.models].sort().join("\n");
  if (
    !options.force &&
    infoCache &&
    infoCache.endpoint === lane.endpoint &&
    infoCache.modelsKey === modelsKey &&
    Date.now() - infoCache.at < MODEL_INFO_CACHE_MS
  ) {
    return new Map(infoCache.info);
  }

  const tags = lane.models;
  for (let i = 0; i < tags.length; i += MODEL_INFO_CONCURRENCY) {
    const batch = tags.slice(i, i + MODEL_INFO_CONCURRENCY);
    const results = await Promise.all(
      batch.map((tag) => showOneModel(lane.endpoint, tag, fetchImpl)),
    );
    batch.forEach((tag, j) => {
      const info = results[j];
      if (info) out.set(tag, info);
    });
  }
  infoCache = { at: Date.now(), endpoint: lane.endpoint, modelsKey, info: out };
  return new Map(out);
}
