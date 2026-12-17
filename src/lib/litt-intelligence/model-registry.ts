/**
 * Canonical Model Registry
 *
 * The single source of truth for which AI models LiTT may route to, what
 * they can do, and how healthy they are. This replaces scattered hardcoded
 * model strings (e.g. "gemini-3.6-flash", "gemini-2.5-flash-lite") with
 * capability-verified, health-aware lookups.
 *
 * Design notes:
 * - A ModelRecord carries the STABLE internal canonicalId plus the exact
 *   providerModelId string sent to the provider API. Aliases (like
 *   "gemini-flash-latest") self-heal at the provider; the registry pins
 *   the alias, never a versioned slug that rots.
 * - reliableFileWriting is EVIDENCE-based: it is true only for models proven
 *   to emit file-writing tool calls (files.write / apply_patch / edit).
 *   cohere/north-mini-code:free reads but never writes — it stays
 *   chat-eligible and is NEVER selected for BUILD.
 * - Health is process-local and learned: success → healthy; 3 consecutive
 *   failures → unhealthy (excluded from eligibility until a success is
 *   recorded elsewhere, e.g. a chat route).
 * - Env overrides (GEMINI_PRIMARY_MODEL etc.) are VALIDATED against the
 *   registry, never used as raw strings. Unknown values are rejected with
 *   an explicit structured warning and the registry default is used.
 *
 * This module holds NO secrets and imports nothing from the routing layer,
 * so provider-registry, llm-tool-calling, and agent-loop-v2 can all import
 * it without cycles.
 */

import "server-only";

// ─── Types ────────────────────────────────────────────────────────

export type ModelProvider = "gemini" | "openrouter" | "ollama" | string;

export type ModelHealthState = "unknown" | "healthy" | "degraded" | "unhealthy";

export type ModelConfigSource = "code-default" | "env-override" | "registry";

export interface ModelCapabilities {
  text: boolean;
  structuredOutput: boolean;
  toolCalling: boolean;
  /** CRITICAL: proven to emit file-writing tool calls. Chat-only models
   *  (e.g. north-mini-code) have this FALSE and are never BUILD models. */
  reliableFileWriting: boolean;
  /**
   * The model participates in the deterministic codegen lane: Studio asks
   * for a strict-JSON files payload, validates it, and performs the writes
   * itself — no native tool calling required (see deterministic-codegen.ts).
   */
  deterministicCodegen?: boolean;
  vision: boolean;
  contextWindow: number;
  /** Application-side budgets for native structured file generation, not vendor max limits. */
  fileGenerationOutput?: { initialTokens: number; retryCeilingTokens: number };
}

export interface ModelRecord {
  provider: ModelProvider;
  /** Stable internal ID, e.g. "gemini-flash", "openrouter-qwen3.8-27b". */
  canonicalId: string;
  /** Exact string sent to the provider API. */
  providerModelId: string;
  enabled: boolean;
  capabilities: ModelCapabilities;
  /** Lower = preferred. */
  priority: number;
  health: {
    state: ModelHealthState;
    lastChecked: string;
    /** Redacted — error class + sanitized detail only, never key material. */
    lastError: string;
  };
  configSource: ModelConfigSource;
}

/** Capability subset a caller can require. Field names mirror the caller's
 *  vocabulary (tools / reliableFileWriting / vision / ...). */
export interface CapabilityRequirements {
  tools?: boolean;
  reliableFileWriting?: boolean;
  vision?: boolean;
  structuredOutput?: boolean;
  text?: boolean;
}

export interface EnvOverrideValidation {
  valid: boolean;
  record?: ModelRecord;
  error?: string;
}

export interface RegistryModelResolution {
  providerModelId: string;
  source: ModelConfigSource;
  canonicalId: string;
}

/** Error code surfaced when no build-capable model remains for a run. */
export const NO_BUILD_CAPABLE_MODEL = "NO_BUILD_CAPABLE_MODEL";

/** Tool IDs that count as file-writing for the early capability guard. */
export const FILE_WRITE_TOOL_IDS = new Set(["files.write", "apply_patch", "edit"]);

/** Consecutive failed attempts before a model is marked unhealthy. */
const UNHEALTHY_AFTER_FAILURES = 3;

// ─── Seed data (Sep 2026 verified) ────────────────────────────────

function seedRecords(): Map<string, ModelRecord> {
  const now = new Date().toISOString();
  const defs: Array<Omit<ModelRecord, "health" | "configSource"> & { healthState: ModelHealthState }> = [
    {
      provider: "gemini",
      canonicalId: "gemini-flash",
      // Alias, not a versioned slug: self-heals as Google rotates versions.
      // Demoted behind the pinned gemini-2.5-flash (Nov 2026): the alias
      // timed out at 60s on staging while the pinned model served the same
      // window — the verified model is the primary pick, the alias is the
      // self-healing fallback if Google deprecates the pin.
      providerModelId: "gemini-flash-latest",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true, // reference build model — proven file writer
        vision: true,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 8_192, retryCeilingTokens: 32_768 },
      },
      priority: 20,
      healthState: "unknown",
    },
    {
      provider: "gemini",
      canonicalId: "gemini-2.5-flash",
      providerModelId: "gemini-2.5-flash",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: true,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 8_192, retryCeilingTokens: 32_768 },
      },
      // Priority 10 — the version-pinned model verified serving agent
      // tool-calls on staging (2026-11-08): gemini-2.5-flash completed
      // build + modify runs while gemini-flash-latest timed out at 60s.
      priority: 10,
      healthState: "unknown",
    },
    {
      provider: "gemini",
      canonicalId: "gemini-2.5-flash-lite",
      providerModelId: "gemini-2.5-flash-lite",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // Per-model-quota escape rung (Nov 2026): flash-lite carries the
        // largest free-tier quota of the Gemini ladder (higher RPM/RPD than
        // both flash and pro) so a saturated flash no longer ends the whole
        // Gemini lane. DEMOTED from reliableFileWriting 2026-12-01: the
        // provisional promotion's own proof run failed — with flash and
        // flash-latest quota-cooled, lite served a BUILD run's first step
        // by calling project.deploy on an empty workspace (no files
        // written, run settled on quality-gate failure). It remains
        // chat/tool eligible; BUILD selection requires a proven writer.
        reliableFileWriting: false,
        vision: false,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 6_144, retryCeilingTokens: 12_288 },
      },
      priority: 25,
      healthState: "unknown",
    },
    {
      provider: "gemini",
      canonicalId: "gemini-2.5-pro",
      providerModelId: "gemini-2.5-pro",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // Stronger instruction-following than 2.5-flash on heavy tool
        // prompts — kept as an ENV-selectable escape route (observed
        // 2026-11-02 prod golden: gemini-2.5-flash → bad_response prose),
        // never the default pick: priority below flash so it is only
        // reached via GEMINI_PRIMARY_MODEL/GEMINI_FALLBACK_MODEL.
        reliableFileWriting: true,
        vision: true,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 8_192, retryCeilingTokens: 32_768 },
      },
      priority: 30,
      healthState: "unknown",
    },
    {
      provider: "gemini",
      canonicalId: "gemini-flash-lite",
      // Alias, not a versioned slug: self-heals as Google rotates the
      // lite tier — the production-safe rung when the pinned 2.5 models
      // are ineligible (2026-12-01 prod probe: gemini-2.5-flash/pro/
      // flash-lite all return 404 "no longer available to new users"
      // on the production key while gemini-flash-lite-latest serves
      // tool calls).
      providerModelId: "gemini-flash-lite-latest",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // PROVISIONAL promotion (same doctrine as the openrouter :free
        // writers): direct probe 2026-12-01 on the production key —
        // app-shaped request (systemInstruction + tools + AUTO +
        // generationConfig) returned a correct files_write function
        // call in ~1.1s. reliableFileWriting stays provisional until a
        // real build run proves file writes; recorded failures demote
        // via health state as usual.
        reliableFileWriting: true,
        vision: false,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 6_144, retryCeilingTokens: 12_288 },
      },
      priority: 22,
      healthState: "unknown",
    },
    {
      provider: "gemini",
      canonicalId: "gemini-3.5-flash-lite",
      providerModelId: "gemini-3.5-flash-lite",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // PROVISIONAL promotion: same 2026-12-01 production-key probe —
        // correct files_write tool call, fastest of the lite candidates
        // (~0.56s). Version-pinned alternative to the self-healing
        // gemini-flash-lite alias; promotion to proven writer requires
        // a real build run, demotion on recorded failures.
        reliableFileWriting: true,
        vision: false,
        contextWindow: 1_048_576,
        fileGenerationOutput: { initialTokens: 6_144, retryCeilingTokens: 12_288 },
      },
      priority: 23,
      healthState: "unknown",
    },
    {
      // P1: Managed OpenAI — platform credential (OPENAI_API_KEY).
      // Used as LAST-resort fallback for entitled users when free
      // providers fail. gpt-4o is the proven tool-calling model used
      // by the v1 managed path.
      provider: "openai",
      canonicalId: "openai-gpt-4o",
      providerModelId: "gpt-4o",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: true,
        contextWindow: 128_000,
      },
      priority: 100, // Last — only as fallback for entitled users
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-qwen3.8-27b",
      providerModelId: "qwen/qwen3.8-27b:free",
      // Delisted upstream (Oct 2026): absent from the live OpenRouter
      // catalog — every attempt 404s. The model id IS live on Groq
      // (qwen/qwen3.8-27b) and is routed there via the Groq provider.
      // Record kept disabled for the audit trail; re-enable if OpenRouter
      // relists the :free variant.
      enabled: false,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // Catalog-verified free model with tool-calling support (Sep 2026:
        // OpenRouter catalog lists tools/tool_choice in supported_parameters;
        // described for coding and long-running agent tasks). NOT yet
        // run-proven as a file writer, so reliableFileWriting stays FALSE
        // per the evidence-based doctrine — chat/tool-eligible, never the
        // initial BUILD pick. Promote to true only after a real build run
        // proves file writes (files.write / apply_patch / edit).
        reliableFileWriting: false,
        vision: true,
        // Verified from the OpenRouter catalog (Sep 2026).
        contextWindow: 262_144,
      },
      priority: 30,
      healthState: "unknown",
    },
    {
      // BUILD-writer candidates added Oct 2026: the sole proven writer
      // (gemma-4-31b-it:free) is chronically rate-limited upstream
      // (Google AI Studio free capacity returns 429, which is
      // provider-scoped — one saturated model ended every BUILD run).
      // These catalog-verified :free models (tools in
      // supported_parameters, checked against the live OpenRouter
      // catalog 2026-10-13) sit on non-Google upstreams and are tried
      // BEFORE gemma so a Google-side 429 can no longer kill the route
      // first. Promotion is provisional: a real build run is the proof,
      // and recorded failures demote via health state as usual.
      provider: "openrouter",
      canonicalId: "openrouter-nemotron-3-super",
      // Upstream drift (2026-11-02): nemotron-3-super-120b-a12b delisted —
      // every attempt 404s (prod golden 41524155953). The live free successor
      // is nemotron-3.5-super-vl per the OpenRouter catalog.
      providerModelId: "nvidia/nemotron-3.5-super-vl:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        // Verified from the OpenRouter catalog (Oct 2026).
        contextWindow: 262_144,
      },
      priority: 35,
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-gemma-4-26b",
      // laguna-s-2.1 delisted upstream (2026-11-02 — 404s in prod). The
      // slot keeps its chain position with the live gemma-4-26b free model.
      providerModelId: "google/gemma-4-26b-a4b-it:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        // Verified from the OpenRouter catalog (Oct 2026).
        contextWindow: 262_144,
      },
      priority: 36,
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-nemotron-3-ultra",
      providerModelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        // Verified from the OpenRouter catalog (Oct 2026).
        contextWindow: 1_000_000,
      },
      priority: 37,
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-gemma-4-31b",
      providerModelId: "google/gemma-4-31b-it:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        // Verified from the OpenRouter catalog (Oct 2026).
        contextWindow: 262_144,
      },
      priority: 40,
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-north-mini-code",
      providerModelId: "cohere/north-mini-code:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // PROVEN Sep 2026: reasons and reads files but never emits
        // file-writing tool calls. Chat-capable only — NEVER for BUILD.
        reliableFileWriting: false,
        vision: false,
        contextWindow: 131_072, // conservative seed estimate (unverified)
      },
      priority: 50,
      healthState: "unknown",
    },
    {
      provider: "openrouter",
      canonicalId: "openrouter-nemotron-3.5-lightning",
      providerModelId: "nvidia/nemotron-3.5-lightning:free",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        // PROVEN Nov 2026: sustained 7 consecutive tool-calling turns in a
        // direct probe — files_list plus 6 files_write calls with real
        // content (~5s/turn), while the larger nemotron variants
        // (3.5-super-vl, 3-ultra) die on turn 2 with finish_reason=length
        // (reasoning exhausts the 4096-token budget before any tool call).
        reliableFileWriting: true,
        vision: false,
        // Verified from the OpenRouter catalog (Nov 2026).
        contextWindow: 1_000_000,
        fileGenerationOutput: { initialTokens: 8_192, retryCeilingTokens: 8_192 },
      },
      // First free writer in the chain: direct evidence beats the
      // higher-priority nemotron variants' Sep/Oct-era assumptions.
      priority: 34,
      healthState: "unknown",
    },
    {
      // Direct-provider route models (Groq / Mistral / Cloudflare):
      // until now these existed ONLY as hardcoded/env strings in the
      // provider-registry defs, with no registry record — so a build step
      // served by one of those routes was unmapped by construction:
      // unproven as a writer, invisible to the build-capability guard's
      // attribution, and invisible to health learning (Journey 3,
      // 2026-11-27: the guard switched model hints four times while
      // in-call failover kept landing on unmapped routes and zero files
      // were written). Registered here so every serving candidate is
      // attributable. reliableFileWriting stays FALSE for all of them
      // per the evidence doctrine — none has a proven file-writing
      // build run yet; promote only after a real build proves writes.
      // They remain chat/tool-eligible, and planBasicRoutes filters
      // them out of BUILD plans while the writer requirement is armed.
      provider: "groq",
      canonicalId: "groq-gpt-oss-120b",
      providerModelId: "openai/gpt-oss-120b",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 131_072, // conservative seed estimate (unverified)
      },
      priority: 60,
      healthState: "unknown",
    },
    {
      provider: "groq",
      canonicalId: "groq-gpt-oss-20b",
      providerModelId: "openai/gpt-oss-20b",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 131_072, // conservative seed estimate (unverified)
      },
      priority: 61,
      healthState: "unknown",
    },
    {
      provider: "mistral",
      canonicalId: "mistral-small-latest",
      providerModelId: "mistral-small-latest",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 128_000, // conservative seed estimate (unverified)
      },
      priority: 62,
      healthState: "unknown",
    },
    {
      provider: "mistral",
      canonicalId: "mistral-open-mistral-nemo",
      providerModelId: "open-mistral-nemo",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 128_000, // conservative seed estimate (unverified)
      },
      priority: 63,
      healthState: "unknown",
    },
    {
      provider: "cloudflare",
      canonicalId: "cloudflare-llama-3.3-70b-fp8-fast",
      providerModelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        // Window matches the provider def's contextWindows map
        // (24K total — the long-context lane is the mistral sibling).
        contextWindow: 24_000,
      },
      priority: 64,
      healthState: "unknown",
    },
    {
      provider: "cloudflare",
      canonicalId: "cloudflare-mistral-small-3.1-24b",
      providerModelId: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        // Window matches the provider def's contextWindows map (128K).
        contextWindow: 128_000,
      },
      priority: 65,
      healthState: "unknown",
    },
    {
      // Local Ollama (LiTT Studio build, Oct 2026): the fast hermes variant
      // is the measured-fast local tool model (~73s/call on CPU hosts where
      // full hermes exceeds 300s). PROVEN file writer — a live run emitted a
      // native write_file tool call with valid {path,content} args
      // (tasks/mission-devin-20261030/ollama-probe-results.json). Registered
      // so an explicit ollama/<tag> pin survives the BUILD
      // reliableFileWriting gate instead of being silently downgraded to
      // auto-pick. Only honored when the tag is actually loaded — the
      // adapter verifies against live /api/tags.
      provider: "ollama",
      canonicalId: "ollama-litt-hermes-fast-8k",
      providerModelId: "litt-hermes-fast:8k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        contextWindow: 8_192,
      },
      priority: 10,
      healthState: "unknown",
    },
    {
      // Tool-tuned local variant — tool-capable per /api/tags, not yet
      // run-proven as a file writer, so reliableFileWriting stays FALSE
      // (evidence-based doctrine: promote only after a real build run).
      provider: "ollama",
      canonicalId: "ollama-litt-tools-4k",
      providerModelId: "litt-tools:4k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 4_096,
      },
      priority: 20,
      healthState: "unknown",
    },
    {
      // Lightweight local coding lane (Oct 2026): qwen2.5-coder:1.5b built
      // as litt-coder:8k (num_ctx 8192) for thermally constrained CPU hosts —
      // ~1GB resident vs the 2.4GB hermes builds. /api/tags advertises
      // "tools" (verified via `ollama show`). reliableFileWriting starts
      // FALSE per the evidence doctrine — promote to true only after a real
      // build run proves file writes (see tasks/litt-coder-lane).
      provider: "ollama",
      canonicalId: "ollama-litt-coder-8k",
      providerModelId: "litt-coder:8k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: false,
        vision: false,
        contextWindow: 8_192,
        // Phase 2 (tasks/litt-coder-lane): the lane produces files through
        // the deterministic JSON pipeline, not tool calls.
        deterministicCodegen: true,
      },
      priority: 30,
      healthState: "unknown",
    },
    {
      // litt-coder:16k (Qwen2.5-Coder 1.5B, num_ctx 16384) is the Studio
      // picker's "recommended" local model and ollama-shared.ts's
      // preferredLocalToolModel() names it FIRST, citing "the ONLY local
      // build that completed the full Studio loop end-to-end on
      // CPU-bound hardware (3×12/12 acceptance: real HTML writes,
      // approval-gated edits, persistence, preview, export at
      // ~5-20s/turn)" — but no registry entry existed for the 16k tag
      // (only litt-coder:8k), so findModelRecord() returned undefined and
      // planBasicRoutes()'s reliableFileWriting gate silently dropped a
      // user's explicit "ollama/litt-coder:16k" selection, falling back
      // to auto/cloud routing with no visible indication the pick was
      // ignored (live Studio acceptance finding, release-completion
      // tranche, 2026-12-03). reliableFileWriting: true reflects the
      // acceptance evidence already on record in ollama-shared.ts, not a
      // new, unproven promotion.
      provider: "ollama",
      canonicalId: "ollama-litt-coder-16k",
      providerModelId: "litt-coder:16k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        contextWindow: 16_384,
        deterministicCodegen: true,
      },
      // Priority 29 — ranked ahead of the unproven litt-coder:8k (30) as
      // the proven local writer, but behind the cloud defaults (10-25):
      // auto-mode selection should still prefer fast cloud models by
      // default, not a ~5-20s/turn CPU-bound local model. Local routing
      // is reached by explicit pin (the Studio picker) or cloud fallback
      // exhaustion, not by outranking cloud in the default sort.
      priority: 29,
      healthState: "unknown",
    },
    {
      // litt-coder:32k — same Qwen2.5-Coder 1.5B weights as :16k with
      // num_ctx 32768. Build prompts measure ~15k tokens (system + tools
      // + topic pack), which left <900 output tokens in a 16k window and
      // truncated file writes mid-tool-call (golden re-proof
      // 2026-12-11). The 32k window leaves room for a full page write.
      provider: "ollama",
      canonicalId: "ollama-litt-coder-32k",
      providerModelId: "litt-coder:32k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        contextWindow: 32_768,
        deterministicCodegen: true,
      },
      priority: 28,
      healthState: "unknown",
    },
    {
      // litt-hermes:64k (4B, num_ctx 65536) — first local build writer:
      // the 1.5B coder emits bare-JSON tool markup the parser cannot
      // safely normalize on the full build prompt (golden re-proof
      // 2026-12-11, three consecutive parse failures), while the 4B
      // hermes build is the stronger tool caller with window to spare.
      provider: "ollama",
      canonicalId: "ollama-litt-hermes-64k",
      providerModelId: "litt-hermes:64k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        contextWindow: 65_536,
        deterministicCodegen: true,
      },
      priority: 27,
      healthState: "unknown",
    },
    {
      // litt-opencode:8k (4B qwen3, Q4_K_M, num_ctx 8192) — had NO
      // registry record at all before 2026-12-17 (the exact gap that
      // silently dropped litt-builder:16k earlier the same night: set
      // via OLLAMA_MODEL, the reliableFileWriting filter empties the
      // ollama route with no visible indication the pick was ignored).
      // Qualified directly before this entry was added, not promoted
      // blind: the real local/small-lane system prompt (LOCAL_SMALL_
      // LANE_PROMPT + LOCAL_SITE_QUALITY_CONTRACT, ~1015 prompt tokens)
      // sent via /api/chat produced a clean, well-formed ```tool_call```
      // fenced site.compose JSON block with every section's `kind`
      // present, in 47.4s/292 output tokens/5 sections — faster AND
      // more complete than litt-hermes:64k's 60.0s/196 tokens/4 sections
      // on the identical prompt, same hardware, same cold-start
      // conditions. Not yet live-proven through the full Studio E2E
      // pipeline (file write, checkpoint, preview) — that run is next.
      provider: "ollama",
      canonicalId: "ollama-litt-opencode-8k",
      providerModelId: "litt-opencode:8k",
      enabled: true,
      capabilities: {
        text: true,
        structuredOutput: true,
        toolCalling: true,
        reliableFileWriting: true,
        vision: false,
        contextWindow: 8_192,
        deterministicCodegen: true,
      },
      priority: 26,
      healthState: "unknown",
    },
  ];

  const map = new Map<string, ModelRecord>();
  for (const d of defs) {
    map.set(d.canonicalId, {
      provider: d.provider,
      canonicalId: d.canonicalId,
      providerModelId: d.providerModelId,
      enabled: d.enabled,
      capabilities: { ...d.capabilities },
      priority: d.priority,
      health: { state: d.healthState, lastChecked: now, lastError: "" },
      configSource: "registry",
    });
  }
  return map;
}

let records = seedRecords();
/** Consecutive failure counts per canonicalId (process-local learning). */
const consecutiveFailures = new Map<string, number>();
/** Where each canonicalId's effective model string came from. */
const configSources = new Map<string, ModelConfigSource>();

function snapshot(r: ModelRecord): ModelRecord {
  return {
    ...r,
    capabilities: { ...r.capabilities },
    health: { ...r.health },
  };
}

// ─── Redaction ────────────────────────────────────────────────────

function redactDetail(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-<redacted>")
    .replace(/key-[A-Za-z0-9_-]+/g, "key-<redacted>")
    .replace(/(token|secret|password)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, "$1=<redacted>")
    .slice(0, 200);
}

function logRegistry(event: string, fields: Record<string, unknown>): void {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.warn(`[model-registry] ${event} ${parts}`);
}

// ─── Queries ──────────────────────────────────────────────────────

function meetsRequirements(r: ModelRecord, required: CapabilityRequirements): boolean {
  const c = r.capabilities;
  if (required.tools && !c.toolCalling) return false;
  if (required.reliableFileWriting && !c.reliableFileWriting) return false;
  if (required.vision && !c.vision) return false;
  if (required.structuredOutput && !c.structuredOutput) return false;
  if (required.text && !c.text) return false;
  return true;
}

/**
 * Providers whose models are host-conditional: an ollama record describes a
 * model on THIS machine's daemon, which the registry cannot verify. Such a
 * record can therefore never qualify as a proven file writer for build
 * selection — local models enter builds only through an explicit pin,
 * where attemptOllama verifies live /api/tags first.
 */
export const HOST_CONDITIONAL_PROVIDERS: ReadonlySet<string> = new Set(["ollama"]);

/**
 * Enabled models with the required capabilities that are not unhealthy,
 * sorted by priority (lower first). Unhealthy models are excluded until a
 * success is recorded via recordHealthOutcome.
 *
 * When `reliableFileWriting` is required (the build-model query),
 * host-conditional providers are excluded regardless of what their record
 * claims — availability cannot be proven from the registry alone.
 */
export function getEligibleModels(required: CapabilityRequirements): ModelRecord[] {
  return [...records.values()]
    .filter(
      (r) =>
        r.enabled &&
        r.health.state !== "unhealthy" &&
        meetsRequirements(r, required) &&
        (!required.reliableFileWriting || !HOST_CONDITIONAL_PROVIDERS.has(r.provider)),
    )
    .sort((a, b) => a.priority - b.priority)
    .map(snapshot);
}

/** Highest-priority BUILD model: tool-calling + proven file writer. */
/**
 * Providers whose routes spend LiTT's own platform credential.
 *
 * The model registry holds no auth state by design, so callers that pick a
 * BUILD model must reconcile this list against the run's server-derived
 * entitlement. Without that, an unentitled build guard would preselect a
 * LITT_PAID model that planBasicRoutes then correctly refuses to route to,
 * ending the run with NO_BUILD_CAPABLE_MODEL.
 */
export const LITT_PAID_PROVIDERS: ReadonlySet<string> = new Set(["openai"]);

/**
 * Entitlement-aware build-model selection.
 *
 * `allowLittPaidProviders` must be server-derived (never request input) and
 * defaults to deny: when it is not explicitly true, LITT_PAID models are
 * withheld so the guard only ever picks a model the cost policy will allow.
 */
export function selectBuildModel(
  excludeCanonicalIds?: Iterable<string>,
  opts?: { allowLittPaidProviders?: boolean },
): ModelRecord | null {
  const excluded = new Set(excludeCanonicalIds ?? []);
  const entitled = opts?.allowLittPaidProviders === true;
  const eligible = getEligibleModels({ tools: true, reliableFileWriting: true }).filter(
    (r) => !excluded.has(r.canonicalId) && (entitled || !LITT_PAID_PROVIDERS.has(r.provider)),
  );
  return eligible[0] ?? null;
}

/** Resolve a provider + providerModelId (or canonicalId) to its registry record. */
export function findModelRecord(provider: string, providerModelId: string): ModelRecord | undefined {
  const rec = [...records.values()].find(
    (r) => r.provider === provider && (r.providerModelId === providerModelId || r.canonicalId === providerModelId),
  );
  return rec ? snapshot(rec) : undefined;
}

/** Where a canonicalId's effective model string came from (run evidence). */
export function getModelConfigSource(canonicalId: string): ModelConfigSource {
  return configSources.get(canonicalId) ?? records.get(canonicalId)?.configSource ?? "registry";
}

/**
 * Validate an env-var model override against the registry. The value must
 * match a known providerModelId or canonicalId AND carry the required
 * capabilities. Unknown strings are NEVER silently accepted — the caller
 * must fall back to the registry default and log the rejection.
 */
export function validateEnvOverride(
  envVar: string,
  value: string,
  requiredCaps: CapabilityRequirements,
): EnvOverrideValidation {
  const v = (value ?? "").trim();
  if (!v) {
    return { valid: false, error: `${envVar} is empty — using registry default` };
  }
  const record = [...records.values()].find(
    (r) => r.providerModelId === v || r.canonicalId === v,
  );
  if (!record) {
    return {
      valid: false,
      error: `${envVar}="${v}" is not a known registry model (no providerModelId or canonicalId match) — refusing to silently accept an unknown model string`,
    };
  }
  if (!record.enabled) {
    return {
      valid: false,
      error: `${envVar}="${v}" resolves to registry model "${record.canonicalId}" which is disabled`,
    };
  }
  const missing: string[] = [];
  if (requiredCaps.tools && !record.capabilities.toolCalling) missing.push("tools");
  if (requiredCaps.reliableFileWriting && !record.capabilities.reliableFileWriting)
    missing.push("reliableFileWriting");
  if (requiredCaps.vision && !record.capabilities.vision) missing.push("vision");
  if (requiredCaps.structuredOutput && !record.capabilities.structuredOutput)
    missing.push("structuredOutput");
  if (requiredCaps.text && !record.capabilities.text) missing.push("text");
  if (missing.length > 0) {
    return {
      valid: false,
      error: `${envVar}="${v}" resolves to "${record.canonicalId}" which lacks required capabilities: ${missing.join(", ")}`,
    };
  }
  return { valid: true, record: snapshot(record) };
}

/**
 * Resolve GEMINI_PRIMARY_MODEL / GEMINI_FALLBACK_MODEL / OPENROUTER_MODEL on
 * first use: validate the env value, and on ANY rejection log an explicit
 * structured warning (var name, value, reason) and use the registry default.
 * Never silently uses the raw string.
 */
export function resolveRegistryModel(
  envVar: string,
  canonicalId: string,
  requiredCaps: CapabilityRequirements,
): RegistryModelResolution {
  const seed = records.get(canonicalId);
  const raw = (process.env[envVar] ?? "").trim();
  if (!raw) {
    if (seed) configSources.set(seed.canonicalId, "registry");
    return {
      providerModelId: seed?.providerModelId ?? canonicalId,
      source: "registry",
      canonicalId,
    };
  }
  const check = validateEnvOverride(envVar, raw, requiredCaps);
  if (check.valid && check.record) {
    configSources.set(check.record.canonicalId, "env-override");
    return {
      providerModelId: check.record.providerModelId,
      source: "env-override",
      canonicalId: check.record.canonicalId,
    };
  }
  logRegistry("env_override_rejected", {
    envVar,
    value: raw,
    reason: check.error,
    fallback: seed?.providerModelId,
  });
  if (seed) configSources.set(seed.canonicalId, "registry");
  return {
    providerModelId: seed?.providerModelId ?? canonicalId,
    source: "registry",
    canonicalId,
  };
}

// ─── Health learning ──────────────────────────────────────────────

/**
 * Record an attempt outcome for a registry model. Success → healthy.
 * Failure → degraded, and after 3 consecutive failures → unhealthy
 * (excluded from getEligibleModels until a later success).
 */
export function recordHealthOutcome(canonicalId: string, success: boolean, errorClass: string): void {
  const r = records.get(canonicalId);
  if (!r) return;
  const now = new Date().toISOString();
  if (success) {
    consecutiveFailures.set(canonicalId, 0);
    r.health = { state: "healthy", lastChecked: now, lastError: "" };
    return;
  }
  const n = (consecutiveFailures.get(canonicalId) ?? 0) + 1;
  consecutiveFailures.set(canonicalId, n);
  r.health = {
    state: n >= UNHEALTHY_AFTER_FAILURES ? "unhealthy" : "degraded",
    lastChecked: now,
    lastError: redactDetail(`${errorClass}`),
  };
}

/**
 * Failure classes that evidence model/provider-level capability — a
 * credential, entitlement, delisted model, or a model that cannot emit a
 * parseable response. Only these may feed capability-health demotion.
 *
 * Everything else is capacity or transient infra (429 rate limits,
 * timeouts, 5xx, network errors, local aborts): those already
 * self-exclude through the provider-registry modelCooldowns and provider
 * health, and counting them here permanently shrinks the fleet for the
 * process lifetime — in golden run 41948852260 a rate-limit window
 * demoted the proven writer nemotron-3.5-lightning to "unhealthy", so
 * weaker sibling writers were served first.
 */
const CAPABILITY_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "auth_invalid",
  "billing",
  "forbidden",
  "model_unavailable",
  "bad_response",
  "tool_call_parse_failed",
]);

/**
 * Attempt-level wiring for the routing layer: maps (provider, model) to the
 * registry record and records the outcome. No-op for models the registry
 * does not manage (legacy candidates, BYOK, ollama).
 */
export function recordModelAttemptOutcome(
  provider: string,
  providerModelId: string,
  success: boolean,
  errorClass: string,
): void {
  if (!success && !CAPABILITY_FAILURE_CLASSES.has(errorClass)) return;
  const rec = [...records.values()].find(
    (r) => r.provider === provider && (r.providerModelId === providerModelId || r.canonicalId === providerModelId),
  );
  if (rec) recordHealthOutcome(rec.canonicalId, success, errorClass);
}

/** Safe diagnostics snapshot — capability/health only, never secrets. */
export function modelRegistryDiagnostics(): Array<{
  canonicalId: string;
  provider: string;
  providerModelId: string;
  enabled: boolean;
  priority: number;
  health: ModelHealthState;
  configSource: ModelConfigSource;
}> {
  return [...records.values()]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => ({
      canonicalId: r.canonicalId,
      provider: r.provider,
      providerModelId: r.providerModelId,
      enabled: r.enabled,
      priority: r.priority,
      health: r.health.state,
      configSource: getModelConfigSource(r.canonicalId),
    }));
}

/** Test seam: restore seeded records and clear learned health. */
export function _resetModelRegistryForTests(): void {
  records = seedRecords();
  consecutiveFailures.clear();
  configSources.clear();
}
