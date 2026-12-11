/**
 * Local model resolution — what actually serves a request when the
 * cockpit's execution target is LOCAL.
 *
 * The bug this module exists for:
 *
 *   The cockpit header said LOCAL / SIGNED OUT, the local Ollama daemon
 *   was up with qwen3:4b-instruct installed, and the footer still read
 *   "MiniMax M3 (Free)" — a persisted REMOTE selection from
 *   ~/.litt/model-prefs.json. Nothing in the routing path consulted
 *   executionTarget at all: ModelRuntime.route() reads only
 *   (routingMode, selectedModel) and resolves against the cloud catalog.
 *   So LOCAL mode kept a remote model authoritative, and the request
 *   ended at a cloud/BYOK auth error for a lane that needs no auth.
 *
 * Two decisions live here, both pure, both independently testable:
 *
 *   1. localRoutePolicy() — MUST the local daemon serve this request?
 *   2. resolveLocalModel() — WHICH installed model serves it?
 *
 * Neither reads process.env, neither performs I/O. The caller supplies
 * the probed lane status (lib/local-lane.ts) and the session facts.
 */

import type { LocalLaneStatus, OllamaModelInfo } from "./local-lane.js";
import { selectLocalModel } from "./local-lane.js";
import type { ExecutionTarget } from "./execution-target.js";
import type { RoutedModel } from "./model-runtime.js";

/** Canonical id prefix the discovery layer gives installed Ollama models. */
export const OLLAMA_CANONICAL_PREFIX = "ollama:";

/**
 * Strip the canonical prefix from an Ollama model id.
 * "ollama:qwen3:4b-instruct" → "qwen3:4b-instruct"; other ids unchanged.
 */
export function ollamaTagOf(modelId: string): string {
  return modelId.startsWith(OLLAMA_CANONICAL_PREFIX)
    ? modelId.slice(OLLAMA_CANONICAL_PREFIX.length)
    : modelId;
}

/** Is this model id an explicitly-local (Ollama) selection? */
export function isLocalModelId(modelId: string | null | undefined): boolean {
  return !!modelId && modelId.startsWith(OLLAMA_CANONICAL_PREFIX);
}

// ─── 0. Canonical requested-model resolution ────────────────────────

/**
 * The source of a requested local model — for display and routing traces.
 */
export type RequestedModelSource = "env" | "prefs" | "none";

export interface RequestedModelInfo {
  /** The model to request, or null when no explicit request was made. */
  model: string | null;
  /** Where the request came from: LITT_MODEL env, persisted prefs, or none. */
  source: RequestedModelSource;
}

/**
 * Resolve the model the operator named explicitly for LOCAL execution.
 *
 * This is the CANONICAL precedence — every surface (doctor, ask, TUI,
 * local-lane probe) must call this so they all agree on which model to
 * probe and execute.
 *
 * Precedence (identical everywhere):
 *   1. LITT_MODEL env var — the documented override.
 *   2. Persisted prefs selectedModel — but ONLY when it is a local
 *      (ollama:) model id. A persisted REMOTE selection (e.g.
 *      "minimax-m3-free") is never a local request.
 *   3. null — no explicit request; the lane's own preference order
 *      (selectLocalModel) picks from installed models.
 *
 * `prefsSelectedModel` is the value from ~/.litt/model-prefs.json
 * (or the cockpit store's selectedModel state — same thing).
 */
export function resolveRequestedLocalModel(
  prefsSelectedModel: string | null | undefined,
  envModel?: string | null,
): RequestedModelInfo {
  const env = (envModel !== undefined ? envModel : process.env.LITT_MODEL)?.trim();
  if (env) return { model: env, source: "env" };
  if (prefsSelectedModel && isLocalModelId(prefsSelectedModel)) {
    return { model: prefsSelectedModel, source: "prefs" };
  }
  return { model: null, source: "none" };
}

// ─── 0b. Mission/tool-execution lane model default ──────────────────

/**
 * Default model for the mission lane (agent loop + tool execution).
 *
 * Real dogfood evidence: litt-coder:8k reliably answers single-shot
 * coding prompts but cannot sustain multi-round tool use — a "scan"
 * mission called project.status once, then emitted text or hallucinated
 * tool ids ("typecheck") until max_rounds. litt-tools:4k is the build
 * tuned for exactly this lane.
 */
export const MISSION_DEFAULT_LOCAL_MODEL = "ollama:litt-tools:4k";

/** Env override scoped to the mission lane only. */
export const MISSION_MODEL_ENV = "LITT_MISSION_MODEL";

/**
 * Ordered candidates that serve COMPLEX missions (repository analysis,
 * multi-file reasoning, architecture review) when they are installed.
 *
 * Measured 2026-12-10 with `scripts/bench-models.mjs --repeat 1` on the
 * local Ollama daemon (no downloads):
 *
 *   litt-tools:4k      instr   0%  tool   0% (parsable   0%)  reason   0%
 *   litt-opencode:8k   instr 100%  tool 100% (parsable 100%)  reason 100%
 *   litt-builder:8k    instr 100%  tool 100%                 reason 100%
 *
 * The mission lane used litt-tools:4k for EVERY mission, so the request
 * "inspect the repository and identify three improvements" was answered
 * by the one installed model that scored zero on instruction following,
 * tool selection and reasoning. Complex missions now prefer the
 * strongest installed build above; litt-tools:4k stays the default for
 * simple single-tool missions, which is what it was chosen for.
 */
export const MISSION_STRONG_LOCAL_PREFERENCE = [
  "litt-opencode:8k",
  "litt-builder:8k",
  "litt-hermes:64k",
  "litt-coder:16k",
  "litt-opencode",
  "litt-builder",
] as const;

/** Optional goal shape for the mission-lane model request. */
export interface MissionModelRequestOptions {
  /**
   * True when classifyMissionComplexity() rates the goal complex —
   * multi-step, multi-file, or open-ended repository analysis. Such a
   * goal needs the strongest installed model, not the tool-churn build.
   */
  complex?: boolean;
}

/**
 * Resolve which local model a MISSION should request.
 *
 * Precedence:
 *   1. LITT_MISSION_MODEL env — explicit mission-lane override.
 *   2. LITT_MODEL env — explicit operator request for the session.
 *   3. litt-tools:4k — the mission-lane default, but ONLY when the
 *      probed daemon actually has it installed. Absent → fall through
 *      to the normal request resolution so an uninstalled default can
 *      never hard-fail a mission.
 *   4. The normal request chain (persisted ollama: selection, else
 *      the lane preference order).
 *
 * The persisted picker selection is the GENERAL/coding default — the
 * mission lane deliberately prefers its own tool-tuned build unless
 * the operator named a model explicitly via env.
 */
export function resolveMissionLocalModelRequest(
  lane: LocalLaneStatus | null,
  prefsSelectedModel: string | null | undefined,
  options: MissionModelRequestOptions = {},
): string | null {
  const missionEnv = process.env[MISSION_MODEL_ENV]?.trim();
  if (missionEnv) return missionEnv;
  const env = process.env.LITT_MODEL?.trim();
  if (env) return env;
  const isInstalled = (tag: string): boolean =>
    lane?.available === true && lane.models.some(
      (m) => m === tag || (!tag.includes(":") && m.startsWith(`${tag}:`)),
    );
  const strongest = (): string | null =>
    MISSION_STRONG_LOCAL_PREFERENCE.find(isInstalled) ?? null;
  // Complex missions need the strongest qualified build that is actually
  // installed — repository analysis is a reasoning + tool-orchestration
  // task, not the bounded tool churn litt-tools:4k was tuned for.
  if (options.complex) {
    const strong = strongest();
    if (strong) return `${OLLAMA_CANONICAL_PREFIX}${strong}`;
  }
  const toolsTag = ollamaTagOf(MISSION_DEFAULT_LOCAL_MODEL);
  if (isInstalled(toolsTag)) return MISSION_DEFAULT_LOCAL_MODEL;
  // The tools build is absent: a complex mission still must not fall to
  // an arbitrary small model when a strong one is installed.
  if (options.complex) {
    const strong = strongest();
    if (strong) return `${OLLAMA_CANONICAL_PREFIX}${strong}`;
  }
  return resolveRequestedLocalModel(prefsSelectedModel).model;
}

// ─── 1. Policy: must the local daemon serve this request? ───────────

export interface LocalRoutePolicyInput {
  executionTarget: ExecutionTarget;
  /** Emergency/offline lock (LITT_LOCAL_ONLY=1 / LITT_LOCAL_MODE=1). */
  localOnly: boolean;
  /** null = auth not yet resolved. */
  signedIn: boolean | null | undefined;
  /**
   * A model the operator named explicitly for this session — LITT_MODEL,
   * or a selection whose canonical id is an "ollama:" one. Null when the
   * only selection is an ordinary catalog (cloud) model.
   */
  requestedLocalModel: string | null;
  /** Does this machine hold ANY cloud/BYOK provider credential? */
  hasCloudCredential: boolean;
}

export type LocalRoutePolicy =
  /** The local daemon must serve. Cloud/BYOK is not an acceptable answer. */
  | { kind: "local-required"; reason: string }
  /** Ordinary catalog routing applies (BYOK on the client, or REMOTE). */
  | { kind: "catalog" };

/**
 * Decide whether the local daemon is the required lane for this request.
 *
 * The rules, in order:
 *
 *   REMOTE target
 *     → catalog. This module has no opinion about remote execution.
 *
 *   LOCAL target (any auth/credential state)
 *     → local-required. When executionTarget is "local", the local
 *       daemon (Ollama/LM Studio) is the ONLY acceptable provider.
 *       A persisted remote model preference (e.g. "minimax-m3-free"
 *       from ~/.litt/model-prefs.json) must NEVER become the effective
 *       model in LOCAL mode — that was the P0 split-brain bug where
 *       the header said LOCAL but the request went to OpenRouter.
 *       The remote preference is preserved in the store for later
 *       /remote use, but it is NOT used as the effective model.
 *       If the local daemon is unavailable, the caller surfaces a
 *       clear LOCAL failure — never a silent fallback to cloud.
 */
export function localRoutePolicy(input: LocalRoutePolicyInput): LocalRoutePolicy {
  if (input.executionTarget !== "local") return { kind: "catalog" };

  // LOCAL target → always local-required, regardless of auth/credentials.
  // This is the fix for the P0 split-brain bug: LOCAL mode must never
  // call OpenRouter or any other remote provider. The local daemon is
  // the only lane. If it's unavailable, the caller shows a clear error.
  if (input.localOnly) {
    return {
      kind: "local-required",
      reason: "local-only mode is active — cloud and remote lanes are blocked",
    };
  }

  if (input.requestedLocalModel) {
    return {
      kind: "local-required",
      reason: `local model "${input.requestedLocalModel}" was requested explicitly`,
    };
  }

  return {
    kind: "local-required",
    reason: "LOCAL execution target — the local daemon is the only provider lane",
  };
}

/**
 * The brain label to show while the local lane is still being resolved.
 *
 * Resolving the local model needs an HTTP probe, so there is a window at
 * startup before the real model is known. Rendering the persisted
 * selection during that window is what put "MiniMax M3 (Free)" on screen
 * in a cockpit that could only ever call Ollama. A remote label the
 * session cannot honour is worse than no label, so this returns a
 * neutral placeholder instead — and null whenever the persisted
 * selection IS legitimately what will serve.
 */
export function pendingLocalBrainLabel(
  policy: LocalRoutePolicy,
  selectedModel: string | null,
): string | null {
  if (policy.kind !== "local-required") return null;
  if (isLocalModelId(selectedModel)) return null;
  return "Local model";
}

// ─── 2. Which installed model serves it? ────────────────────────────

export interface LocalModelResolution {
  /** The daemon's own model tag, e.g. "qwen3:4b-instruct". */
  tag: string;
  /** Canonical registry id, e.g. "ollama:qwen3:4b-instruct". */
  canonicalId: string;
  provider: "ollama";
  /** The endpoint that will serve it. */
  endpoint: string;
  /** Why this tag was chosen — surfaced in the routing trace. */
  reason: string;
  /**
   * The model the operator asked for (env/prefs), stripped to a bare
   * tag. null when no explicit request was made (preference order pick).
   * Used to detect and surface fallback/route-change decisions.
   */
  configuredInput: string | null;
  /**
   * Where the configuredInput came from: "env" (LITT_MODEL), "prefs"
   * (persisted selectedModel), or "none" (no explicit request).
   */
  configuredSource: RequestedModelSource;
  /**
   * True when the effective model differs from the configured input —
   * i.e. a routing/preference-order decision changed what serves the
   * request. False when the explicit request was honoured exactly, or
   * when there was no explicit request (preference order is not a
   * "fallback" — it's the default path).
   */
  isRouteChange: boolean;
  /**
   * The model's EFFECTIVE context window in tokens (its num_ctx), when
   * the caller probed /api/show facts. undefined = unknown — display
   * layers must not substitute a guess for it.
   */
  contextWindow?: number;
}

export type LocalModelOutcome =
  | { ok: true; resolution: LocalModelResolution }
  | { ok: false; error: string };

/**
 * Pick the installed model that will serve a LOCAL request.
 *
 * `requested` is the operator's explicit choice (LITT_MODEL, or an
 * "ollama:" selection). It is honoured exactly or it is an error — a
 * request for a model that is not installed HARD-FAILS with the list of
 * what is installed, rather than quietly serving something else. Serving
 * a different model than the one asked for is how "Served by" lines stop
 * being trustworthy.
 *
 * With no explicit request, the lane's own preference order applies.
 */
export function resolveLocalModel(
  lane: LocalLaneStatus,
  requested: string | null,
  modelInfo?: ReadonlyMap<string, OllamaModelInfo>,
): LocalModelOutcome {
  // Track the configured input and its source so callers (doctor, ask,
  // TUI) can surface route-change decisions instead of silently serving
  // a different model than the one the operator named.
  const configuredInput = requested ? ollamaTagOf(requested) : null;
  const contextWindowOf = (tag: string): number | undefined =>
    modelInfo?.get(tag)?.contextWindow ?? undefined;

  if (!lane.available) {
    const detail = lane.reason ?? "the local model daemon is not available";
    return {
      ok: false,
      error: requested
        ? `Cannot serve local model "${ollamaTagOf(requested)}": ${detail}`
        : `No local model available: ${detail}`,
    };
  }

  if (requested) {
    const tag = ollamaTagOf(requested);
    const hit = lane.models.find((m) => m === tag)
      // A bare "qwen3" should match the installed "qwen3:4b-instruct",
      // but "qwen3:4b" must NOT silently match "qwen3:4b-instruct".
      ?? lane.models.find((m) => m.startsWith(`${tag}:`) && !tag.includes(":"));
    if (!hit) {
      return {
        ok: false,
        error:
          `Local model "${tag}" is not installed at ${lane.endpoint}. ` +
          `Installed: ${lane.models.join(", ") || "(none)"}. ` +
          `Run \`ollama pull ${tag}\`, or unset LITT_MODEL to use an installed model.`,
      };
    }
    return {
      ok: true,
      resolution: {
        tag: hit,
        canonicalId: `${OLLAMA_CANONICAL_PREFIX}${hit}`,
        provider: "ollama",
        endpoint: lane.endpoint,
        reason: hit === tag
          ? `explicitly requested local model "${tag}"`
          : `explicitly requested "${tag}" → installed "${hit}"`,
        configuredInput,
        configuredSource: "env",
        isRouteChange: hit !== tag,
        contextWindow: contextWindowOf(hit),
      },
    };
  }

  const picked = selectLocalModel(lane.models);
  if (!picked) {
    return {
      ok: false,
      error: `No local model available: the daemon at ${lane.endpoint} has no models installed.`,
    };
  }
  return {
    ok: true,
    resolution: {
      tag: picked,
      canonicalId: `${OLLAMA_CANONICAL_PREFIX}${picked}`,
      provider: "ollama",
      endpoint: lane.endpoint,
      reason: `local lane preference order selected "${picked}"`,
      configuredInput: null,
      configuredSource: "none",
      isRouteChange: false,
      contextWindow: contextWindowOf(picked),
    },
  };
}

// ─── Fast-lane model preference (casual chat / read synthesis) ──────
//
// The built-in default (litt-builder:8k, ~3.5 GB) cannot fully fit a
// 3 GB GPU — it runs partially on CPU and a cold load plus a full
// tool-schema prompt eval measured ~33s for a bare greeting on this
// machine. Casual turns (chat answers, read-result synthesis) do not
// need builder-class capability; the small fast builds fit entirely in
// VRAM and answer in ~1-3s warm.
//
// This preference applies ONLY when the operator never chose a model:
// callers gate on modelDefaultSource === "built-in" (no env override,
// no persisted prefs, no account-synced selection). Any explicit pin —
// /model, LITT_MODEL, synced account default — is honoured untouched.
// Mission/deep turns never consult this list; builder/coder stay the
// default for work that needs them.

/**
 * Ordered candidates for casual-turn local serving. First installed
 * match wins; a bare name matches "name" or "name:<tag>" exactly like
 * resolveLocalModel's request matching.
 *
 * Order is benchmark-driven (scripts/bench-models.mjs). Measured on this
 * machine 2026-12-11 (bench-results.md, local Ollama, no downloads):
 *
 *   model                tok/s (warm)  accuracy  tool call  placement
 *   litt-coder:16k          43.4        3/3        no      100% GPU
 *   litt-coder:8k           43.3        3/3        no      100% GPU
 *   litt-opencode:8k         9.7        3/3        yes     57% CPU
 *   litt-builder:8k         12.4        3/3        yes     57% CPU
 *   litt-hermes-fast:4k     41.8        1/3        yes     100% GPU
 *
 * The casual lane needs ACCURATE, FAST text and no tool calling at all
 * (chat and read-synthesis turns are served with an empty tool
 * registry), so the coder builds now lead: same 3/3 accuracy as
 * opencode, ~4.5× the throughput, and entirely on the GPU instead of
 * spilling to CPU. Tool-capable builds stay next for machines where the
 * coder builds are not installed.
 *
 * This list is NEVER used for a turn that executes tools — callers gate
 * on the chat lane (controller: profileHint "fast"; ask: execMode
 * "chat"), and mission/agent lanes use the tool-capable preference.
 *
 * The previous order led with litt-hermes-fast:4k, which returned EMPTY
 * content in every measured probe and still scores 1/3 accuracy; it is
 * kept near the end as a last resort for other machines.
 */
export const FAST_LOCAL_MODEL_PREFERENCE = [
  "litt-coder:16k",
  "litt-coder:8k",
  "litt-opencode:8k",
  "litt-hermes-fast:8k",
  "litt-fast:2k",
  "litt-fast",
  "litt-tools:4k",
  "litt-tools",
] as const;

/**
 * Return the installed tag that should serve a casual (fast-class)
 * turn, or null when none of the fast builds is installed — callers
 * then fall back to the normal resolved model.
 */
export function preferredFastLocalModel(lane: LocalLaneStatus): string | null {
  if (!lane.available || lane.models.length === 0) return null;
  for (const candidate of FAST_LOCAL_MODEL_PREFERENCE) {
    const hit = lane.models.find((m) => m === candidate)
      ?? (!candidate.includes(":")
        ? lane.models.find((m) => m.startsWith(`${candidate}:`))
        : undefined);
    if (hit) return hit;
  }
  // Last resort: any installed litt fast/tools/opencode build the preference
  // list did not name (future tags like litt-hermes-fast:32k).
  const generic = lane.models.find(
    (m) => /^litt-(?:hermes-)?fast(?::|$)/.test(m) || /^litt-tools(?::|$)/.test(m) || /^litt-opencode(?::|$)/.test(m),
  );
  return generic ?? null;
}

// ─── 3b. Explicit-selection helpers (/model <arg>, /remote) ─────────

/**
 * The selection REMOTE can honour from a persisted prefs value: the
 * stored id unchanged, or null when it is a local-only ("ollama:")
 * model — the remote catalog can never serve a daemon tag. Used when
 * switching execution targets so a local pin degrades to AUTO routing
 * instead of a strict-pinned "not in catalog" failure.
 */
export function remoteSelectionOf(
  persistedSelectedModel: string | null | undefined,
): string | null {
  if (!persistedSelectedModel || isLocalModelId(persistedSelectedModel)) return null;
  return persistedSelectedModel;
}

/** Minimal shape of a catalog model for argument resolution. */
export interface ModelArgCatalogEntry {
  canonicalId: string;
  displayName: string;
}

export type ModelArgResolution =
  | { ok: true; canonicalId: string; label: string; source: "catalog" | "local" }
  | { ok: false; error: string };

/**
 * Resolve a `/model <arg>` string to a canonical model id.
 *
 * Lookup order:
 *   1. Catalog — exact canonicalId, then case-insensitive canonicalId
 *      or displayName match.
 *   2. Local daemon — the arg (with or without the "ollama:" prefix)
 *      matched against installed tags; a bare prefix like "qwen3" may
 *      match "qwen3:4b-instruct" but "qwen3:4b" never silently matches
 *      "qwen3:4b-instruct" (same rule as resolveLocalModel).
 *   3. Clear error listing what IS installed — "not found" must never
 *      be mistaken for success.
 */
export function resolveModelArg(
  arg: string,
  catalog: ModelArgCatalogEntry[],
  lane: LocalLaneStatus,
): ModelArgResolution {
  const needle = arg.trim();
  if (!needle) {
    return { ok: false, error: "Usage: /model <model-id-or-name> — or bare /model for the picker." };
  }

  const cat = catalog.find((m) => m.canonicalId === needle)
    ?? catalog.find((m) => m.canonicalId.toLowerCase() === needle.toLowerCase())
    ?? catalog.find((m) => m.displayName.toLowerCase() === needle.toLowerCase());
  if (cat) {
    return { ok: true, canonicalId: cat.canonicalId, label: cat.displayName, source: "catalog" };
  }

  const tag = ollamaTagOf(needle);
  const hit = lane.available
    ? lane.models.find((m) => m === tag)
      ?? lane.models.find((m) => m.startsWith(`${tag}:`) && !tag.includes(":"))
    : undefined;
  if (hit) {
    return {
      ok: true,
      canonicalId: `${OLLAMA_CANONICAL_PREFIX}${hit}`,
      label: hit,
      source: "local",
    };
  }

  const installed = lane.available
    ? lane.models.join(", ") || "(none)"
    : `(daemon unavailable at ${lane.endpoint})`;
  return {
    ok: false,
    error:
      `Model "${needle}" not found — not in the catalog and not installed locally. ` +
      `Installed local models: ${installed}.`,
  };
}

// ─── 2b. Context-aware local routing ────────────────────────────────

/**
 * Rough chars-per-token for estimate math — same convention as
 * ask-session's compaction budget (English prose ~4).
 */
const CONTEXT_CHARS_PER_TOKEN = 4;

/**
 * Fixed token reserve per exec lane covering the system prompt scaffolding
 * that is not measurable from the caller's side (project status block,
 * lane instructions, output-format rules). Agent is the heaviest: tool
 * schemas ride in the prompt every round.
 */
export const LOCAL_CONTEXT_RESERVE_TOKENS: Record<string, number> = {
  chat: 1_000,
  code: 2_500,
  agent: 6_000,
};

export interface ContextNeedInput {
  /** The user's question/prompt text. */
  question: string;
  /** Prior conversation turns already compacted for replay. */
  priorMessages: readonly { content: string }[];
  /** JSON-serialized tool schemas registered for this run ("[]" when none). */
  toolsJson: string;
  /** Exec lane — selects the fixed reserve. Unknown lanes use the agent reserve. */
  execMode: string;
}

/**
 * Estimate the prompt tokens a local request will consume on its FIRST
 * model call. Deliberately conservative on the reserve side: under-
 * estimating is what produces the HTTP 400 this routing exists to
 * prevent; over-estimating only reroutes to a larger-window model.
 */
export function estimateAskContextTokens(input: ContextNeedInput): number {
  const textChars =
    input.question.length +
    input.priorMessages.reduce((n, m) => n + m.content.length, 0) +
    input.toolsJson.length;
  const reserve = LOCAL_CONTEXT_RESERVE_TOKENS[input.execMode] ?? LOCAL_CONTEXT_RESERVE_TOKENS.agent;
  return Math.ceil(textChars / CONTEXT_CHARS_PER_TOKEN) + reserve;
}

/**
 * Pick an installed model whose EFFECTIVE context window can hold
 * `neededTokens`. Candidates must have a PROVEN window (a model with no
 * /api/show facts is never assumed to fit — unknown is not a fit).
 *
 * `requireTools` additionally demands the "tools" capability when the
 * daemon reported capabilities at all; a model whose capability list is
 * empty/unknown stays eligible (older daemons do not report it).
 *
 * Returns the smallest sufficient window — the cheapest KV allocation —
 * or null when nothing installed provably fits. Lane order is preserved
 * among equal windows.
 */
export function selectContextFitModel(
  models: readonly string[],
  modelInfo: ReadonlyMap<string, OllamaModelInfo>,
  neededTokens: number,
  requireTools: boolean,
): string | null {
  const candidates: { tag: string; ctx: number }[] = [];
  for (const tag of models) {
    const info = modelInfo.get(tag);
    if (!info || info.contextWindow == null || info.contextWindow < neededTokens) continue;
    if (
      requireTools &&
      info.capabilities.length > 0 &&
      !info.capabilities.includes("tools")
    ) continue;
    candidates.push({ tag, ctx: info.contextWindow });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.ctx - b.ctx);
  return candidates[0].tag;
}

// ─── 3. The RoutedModel the adapter layer consumes ──────────────────

/**
 * Build the RoutedModel for a resolved local model.
 *
 * `servedBy: "ollama"` is what makes resolveProviderAdapter() take its
 * credentialless local-daemon branch, and `openRouterModelId: undefined`
 * is what makes a silent reroute through OpenRouter impossible: the
 * adapter resolver's OpenRouter branch requires that id, so a LOCAL
 * route can only ever end at the local daemon or at a clear error.
 */
export function localRoutedModel(resolution: LocalModelResolution): RoutedModel {
  return {
    id: resolution.canonicalId,
    label: resolution.tag,
    servedBy: "ollama",
    provider: "ollama",
    reason: `LOCAL execution target — ${resolution.reason}`,
    fallbackReason: null,
    appliedPolicy: "pinned",
    openRouterModelId: undefined,
    providerModelId: resolution.tag,
    localEndpoint: resolution.endpoint,
  };
}
