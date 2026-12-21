import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getEligibleModels,
  validateEnvOverride,
  recordHealthOutcome,
  recordModelAttemptOutcome,
  selectBuildModel,
  resolveRegistryModel,
  findModelRecord,
  getModelConfigSource,
  NO_BUILD_CAPABLE_MODEL,
  _resetModelRegistryForTests,
} from "./model-registry";

beforeEach(() => {
  _resetModelRegistryForTests();
  vi.unstubAllEnvs();
});

afterEach(() => {
  _resetModelRegistryForTests();
  vi.unstubAllEnvs();
});

describe("model registry — eligibility", () => {
  it("orders build models by priority: -latest alias first, pinned gemini-2.5-flash demoted", () => {
    const models = getEligibleModels({ tools: true, reliableFileWriting: true });
    const ids = models.map((m) => m.canonicalId);
    // Ordering REVERSED 2026-12-20 (was: pin first on Nov 2026 staging
    // evidence). Google now limits the 2.5 models to projects that
    // actively used them in the past; on the production key the pinned
    // gemini-2.5-flash 404s "no longer available to new users" while
    // the aliases serve (prod probe 2026-12-01; production logs
    // 2026-12-20). The self-healing alias leads; the pin is last.
    expect(ids[0]).toBe("gemini-flash");
    expect(ids[1]).toBe("gemini-flash-lite");
    // Chat-only models are NEVER build models.
    expect(ids).not.toContain("openrouter-north-mini-code");
    // nemotron-3.5-lightning is a proven writer (Nov 2026 probe: 7
    // consecutive tool turns incl. 6 files_write) and outranks the flaky
    // reasoning-heavy nemotron variants in the free chain.
    expect(ids).toContain("openrouter-nemotron-3.5-lightning");
    expect(ids.indexOf("openrouter-nemotron-3.5-lightning")).toBeLessThan(
      ids.indexOf("openrouter-nemotron-3-super"),
    );
    // qwen3.8-27b:free is catalog-valid with tool calling but not yet
    // run-proven as a file writer — also never a build model until promoted.
    expect(ids).not.toContain("openrouter-qwen3.8-27b");
  });

  it("keeps north-mini-code eligible for tool chat (but not build)", () => {
    const chat = getEligibleModels({ tools: true });
    expect(chat.map((m) => m.canonicalId)).toContain("openrouter-north-mini-code");
  });

  it("excludes vision-incapable openrouter models from vision queries", () => {
    const vision = getEligibleModels({ vision: true });
    // The qwen3.8-27b:free record is disabled (delisted upstream Oct 2026 —
    // every attempt 404s), so it is no longer eligible; gemma/north-mini/
    // nemotron are not vision-capable. Managed OpenAI is listed because
    // gpt-4o does accept image input. This is capability only —
    // planBasicRoutes still withholds the LITT_PAID route from unentitled
    // runs, and selectBuildModel does the same.
    // Order follows the 2026-12-20 demotion: the alias (20) now leads
    // the pinned 2.5-flash (28) and 2.5-pro (30).
    expect(vision.map((m) => m.canonicalId)).toEqual([
      "gemini-flash",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "openai-gpt-4o",
    ]);
  });

  it("selectBuildModel returns the highest-priority build model", () => {
    const m = selectBuildModel();
    expect(m?.canonicalId).toBe("gemini-flash");
    expect(m?.providerModelId).toBe("gemini-flash-latest");
  });

  it("selectBuildModel withholds LITT_PAID models from unentitled runs", () => {
    // The registry holds no auth state, so the build guard must be told the
    // run's entitlement. Otherwise an unentitled BUILD would preselect
    // managed OpenAI, which planBasicRoutes then refuses to route to — ending
    // the run with NO_BUILD_CAPABLE_MODEL instead of using a free model.
    const freeBuilders = getEligibleModels({
      tools: true,
      reliableFileWriting: true,
    })
      .map((m) => m.canonicalId)
      .filter((id) => id !== "openai-gpt-4o");

    // Free provider selection is unchanged: the normal first pick is still a
    // free model, and it stays the same with and without entitlement.
    expect(selectBuildModel()?.canonicalId).not.toBe("openai-gpt-4o");
    expect(selectBuildModel(undefined, { allowLittPaidProviders: true })?.canonicalId).toBe(
      selectBuildModel()?.canonicalId,
    );

    // Unentitled (default and explicit false): with every free writer excluded
    // there is nothing left — never the paid model as a silent fallback.
    expect(selectBuildModel(freeBuilders)).toBeNull();
    expect(
      selectBuildModel(freeBuilders, { allowLittPaidProviders: false }),
    ).toBeNull();

    // Entitled: managed OpenAI becomes selectable as the last resort.
    expect(
      selectBuildModel(freeBuilders, { allowLittPaidProviders: true })?.canonicalId,
    ).toBe("openai-gpt-4o");
  });

  it("selectBuildModel prefers free models over managed OpenAI when entitled", () => {
    // Entitlement must not reorder anything: managed OpenAI is last-resort,
    // so a free build model is still the first pick for an entitled run.
    expect(selectBuildModel(undefined, { allowLittPaidProviders: true })?.canonicalId).toBe(
      "gemini-flash",
    );
  });

  it("selectBuildModel honours exclusions and returns null when exhausted", () => {
    const second = selectBuildModel(["gemini-flash"]);
    // Next writer after the alias is the flash-lite alias (priority 22)
    // since the 2026-12-20 demotion of the pinned 2.5-flash (28).
    expect(second?.canonicalId).toBe("gemini-flash-lite");
    const none = selectBuildModel([
      "gemini-flash",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "openrouter-qwen3.8-27b",
      "openrouter-nemotron-3.5-lightning",
      "openrouter-nemotron-3-super",
      "openrouter-gemma-4-26b",
      "openrouter-nemotron-3-ultra",
      "openrouter-gemma-4-31b",
      "gemini-2.5-pro",
      "gemini-flash-lite",
      "gemini-3.5-flash-lite",
    ]);
    expect(none).toBeNull();
  });

  it("selectBuildModel never returns a chat-only model (north-mini-code excluded from BUILD)", () => {
    // north-mini-code is tool-capable (chat-eligible) but proven read-only —
    // it must never be selected for BUILD.
    const chat = getEligibleModels({ tools: true }).map((m) => m.canonicalId);
    expect(chat).toContain("openrouter-north-mini-code");
    const picked = selectBuildModel();
    expect(picked).not.toBeNull();
    expect(picked!.canonicalId).not.toBe("openrouter-north-mini-code");
    expect(picked!.capabilities.reliableFileWriting).toBe(true);
    // Exclude every proven writer: no build model remains — the result is
    // null, never the chat-only model as a silent fallback.
    const none = selectBuildModel([
      "gemini-flash",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "openrouter-qwen3.8-27b",
      "openrouter-nemotron-3.5-lightning",
      "openrouter-nemotron-3-super",
      "openrouter-gemma-4-26b",
      "openrouter-nemotron-3-ultra",
      "openrouter-gemma-4-31b",
      "gemini-2.5-pro",
      "gemini-flash-lite",
      "gemini-3.5-flash-lite",
    ]);
    expect(none).toBeNull();
  });

  it("findModelRecord maps provider + providerModelId to canonicalId", () => {
    expect(findModelRecord("gemini", "gemini-flash-latest")?.canonicalId).toBe("gemini-flash");
    expect(findModelRecord("openrouter", "cohere/north-mini-code:free")?.canonicalId).toBe(
      "openrouter-north-mini-code",
    );
    expect(findModelRecord("openrouter", "nope/not-real:free")).toBeUndefined();
  });
});

describe("model registry — direct-provider records (groq / mistral / cloudflare)", () => {
  // The exact model strings the provider-registry defs carry (hardcoded
  // defaults). Until these records existed, a step served by one of
  // these routes was unmapped by construction — the Journey 3 failure.
  const DIRECT_PROVIDER_MODELS: Array<[string, string, string]> = [
    ["groq", "openai/gpt-oss-120b", "groq-gpt-oss-120b"],
    ["groq", "openai/gpt-oss-20b", "groq-gpt-oss-20b"],
    ["mistral", "mistral-small-latest", "mistral-small-latest"],
    ["mistral", "open-mistral-nemo", "mistral-open-mistral-nemo"],
    ["cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "cloudflare-llama-3.3-70b-fp8-fast"],
    ["cloudflare", "@cf/mistralai/mistral-small-3.1-24b-instruct", "cloudflare-mistral-small-3.1-24b"],
  ];

  it("maps every direct-provider def string to a registry record", () => {
    for (const [provider, modelId, canonicalId] of DIRECT_PROVIDER_MODELS) {
      expect(findModelRecord(provider, modelId)?.canonicalId).toBe(canonicalId);
    }
  });

  it("records them as tool-capable but NOT proven file writers", () => {
    for (const [provider, modelId] of DIRECT_PROVIDER_MODELS) {
      const rec = findModelRecord(provider, modelId);
      expect(rec, `${provider}/${modelId}`).toBeDefined();
      expect(rec!.capabilities.toolCalling).toBe(true);
      // Evidence doctrine: no proven file-writing build run yet, so
      // reliableFileWriting stays FALSE until a real build proves it.
      expect(rec!.capabilities.reliableFileWriting).toBe(false);
    }
  });

  it("keeps them eligible for tool chat but never for BUILD selection", () => {
    const chatIds = getEligibleModels({ tools: true }).map((m) => m.canonicalId);
    const buildIds = getEligibleModels({ tools: true, reliableFileWriting: true }).map(
      (m) => m.canonicalId,
    );
    for (const [, , canonicalId] of DIRECT_PROVIDER_MODELS) {
      expect(chatIds).toContain(canonicalId);
      expect(buildIds).not.toContain(canonicalId);
    }
    // Even with every proven writer excluded, selection is null — never
    // an unproven direct-provider model as a silent fallback.
    expect(selectBuildModel(buildIds)).toBeNull();
  });
});

describe("model registry — ollama litt-coder:16k (live Studio finding, 2026-12-03)", () => {
  // litt-coder:16k is the recommended local model in the Studio picker and
  // ollama-shared.ts's preferredLocalToolModel() names it first, citing
  // "the ONLY local build that completed the full Studio loop end-to-end
  // on CPU-bound hardware (3×12/12 acceptance: real HTML writes,
  // approval-gated edits, persistence, preview, export)". But no registry
  // entry existed for it (only litt-coder:8k) — findModelRecord returned
  // undefined, so planBasicRoutes()'s reliableFileWriting gate dropped the
  // user's explicit model hint and silently fell back to auto/cloud
  // routing. A real user who picked the local model from the Studio
  // picker and typed "continue building" never knew their choice was
  // ignored — the response just said `provider: "auto"`.
  it("findModelRecord resolves litt-coder:16k with its proven file-writing capability", () => {
    const rec = findModelRecord("ollama", "litt-coder:16k");
    expect(rec).toBeDefined();
    expect(rec!.capabilities.toolCalling).toBe(true);
    expect(rec!.capabilities.reliableFileWriting).toBe(true);
    expect(rec!.capabilities.contextWindow).toBe(16_384);
  });

  // getEligibleModels({reliableFileWriting: true}) deliberately excludes
  // ALL ollama records via HOST_CONDITIONAL_PROVIDERS (the registry can't
  // verify a specific process's daemon) — that is correct, unrelated
  // behavior. The explicit-pin path (planBasicRoutes, see
  // provider-registry.test.ts) is where this fix actually applies.
  it("stays host-conditional for auto BUILD selection (unaffected by this fix)", () => {
    const buildIds = getEligibleModels({ tools: true, reliableFileWriting: true }).map(
      (m) => m.canonicalId,
    );
    expect(buildIds).not.toContain("ollama-litt-coder-16k");
  });
});

describe("model registry — env override validation", () => {
  it("accepts a known providerModelId", () => {
    const r = validateEnvOverride("GEMINI_PRIMARY_MODEL", "gemini-flash-latest", { tools: true });
    expect(r.valid).toBe(true);
    expect(r.record?.canonicalId).toBe("gemini-flash");
  });

  it("accepts a canonicalId and resolves to its providerModelId", () => {
    const r = validateEnvOverride("GEMINI_PRIMARY_MODEL", "gemini-2.5-flash", { tools: true });
    expect(r.valid).toBe(true);
    expect(r.record?.providerModelId).toBe("gemini-2.5-flash");
  });

  it("rejects unknown strings with an explicit error naming var, value, and reason", () => {
    const r = validateEnvOverride("OPENROUTER_MODEL", "qwen/qwen3-coder:free", { tools: true });
    expect(r.valid).toBe(false);
    expect(r.error).toContain("OPENROUTER_MODEL");
    expect(r.error).toContain("qwen/qwen3-coder:free");
    expect(r.error).toContain("not a known registry model");
  });

  it("rejects a known model that lacks required capabilities", () => {
    const r = validateEnvOverride("OPENROUTER_MODEL", "cohere/north-mini-code:free", {
      tools: true,
      reliableFileWriting: true,
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain("reliableFileWriting");
  });

  it("accepts the production-eligible lite models for the gemini slots", () => {
    // 2026-12-01 prod probe: the 2.5 generation 404s on the production key
    // ("no longer available to new users"); the lite tier serves tool calls.
    for (const id of ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-flash-lite"]) {
      const r = validateEnvOverride("GEMINI_PRIMARY_MODEL", id, {
        tools: true,
        reliableFileWriting: true,
      });
      expect(r.valid, id).toBe(true);
    }
  });
});

describe("model registry — env resolution", () => {
  it("uses the registry default when the env var is absent", () => {
    const r = resolveRegistryModel("GEMINI_PRIMARY_MODEL", "gemini-flash", { tools: true });
    expect(r.providerModelId).toBe("gemini-flash-latest");
    expect(r.source).toBe("registry");
    expect(getModelConfigSource("gemini-flash")).toBe("registry");
  });

  it("honours a valid env override and records configSource", () => {
    vi.stubEnv("GEMINI_PRIMARY_MODEL", "gemini-2.5-flash");
    const r = resolveRegistryModel("GEMINI_PRIMARY_MODEL", "gemini-flash", { tools: true });
    expect(r.providerModelId).toBe("gemini-2.5-flash");
    expect(r.source).toBe("env-override");
    expect(r.canonicalId).toBe("gemini-2.5-flash");
    expect(getModelConfigSource("gemini-2.5-flash")).toBe("env-override");
  });

  it("rejects an invalid env override with a warning and falls back to the registry default", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("GEMINI_PRIMARY_MODEL", "gemini-9.9-ultra");
    const r = resolveRegistryModel("GEMINI_PRIMARY_MODEL", "gemini-flash", { tools: true });
    expect(r.providerModelId).toBe("gemini-flash-latest");
    expect(r.source).toBe("registry");
    expect(warn).toHaveBeenCalledOnce();
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain("GEMINI_PRIMARY_MODEL");
    expect(msg).toContain("gemini-9.9-ultra");
    warn.mockRestore();
  });
});

describe("model registry — health learning", () => {
  it("marks a model unhealthy after 3 consecutive failures", () => {
    recordHealthOutcome("gemini-flash", false, "timeout");
    recordHealthOutcome("gemini-flash", false, "timeout");
    let eligible = getEligibleModels({ tools: true }).map((m) => m.canonicalId);
    expect(eligible).toContain("gemini-flash"); // degraded, still eligible
    recordHealthOutcome("gemini-flash", false, "timeout");
    eligible = getEligibleModels({ tools: true }).map((m) => m.canonicalId);
    expect(eligible).not.toContain("gemini-flash");
    // Next build pick after the alias is demoted: gemini-flash-lite
    // (priority 22) since the 2026-12-20 demotion of gemini-2.5-flash
    // to priority 28 — this expectation named 2.5-flash under the old
    // ordering.
    expect(selectBuildModel()?.canonicalId).toBe("gemini-flash-lite");
  });

  it("a success recovers a model to healthy", () => {
    recordHealthOutcome("gemini-flash", false, "timeout");
    recordHealthOutcome("gemini-flash", false, "timeout");
    recordHealthOutcome("gemini-flash", false, "timeout");
    expect(getEligibleModels({ tools: true }).map((m) => m.canonicalId)).not.toContain("gemini-flash");
    recordHealthOutcome("gemini-flash", true, "");
    expect(getEligibleModels({ tools: true }).map((m) => m.canonicalId)).toContain("gemini-flash");
  });

  it("ignores unknown canonicalIds", () => {
    expect(() => recordHealthOutcome("nope", false, "timeout")).not.toThrow();
  });

  it("exposes the NO_BUILD_CAPABLE_MODEL error code", () => {
    expect(NO_BUILD_CAPABLE_MODEL).toBe("NO_BUILD_CAPABLE_MODEL");
  });
});

describe("model registry — capacity vs capability (golden 41948852260)", () => {
  // A rate-limit window demoted the proven writer nemotron-3.5-lightning
  // to "unhealthy" for the rest of the process — weaker sibling writers
  // were then served first and the follow-up edit looped on reads. 429s
  // are capacity, not capability: they already self-exclude through
  // modelCooldowns, and must never feed consecutiveFailures demotion.

  it("rate_limit failures never demote a model — sibling models stay served", () => {
    for (let i = 0; i < 5; i++) {
      recordModelAttemptOutcome("openrouter", "nvidia/nemotron-3.5-lightning:free", false, "rate_limited");
    }
    const ids = getEligibleModels({ tools: true, reliableFileWriting: true }).map((m) => m.canonicalId);
    expect(ids).toContain("openrouter-nemotron-3.5-lightning");
    // First build pick is the alias since the 2026-12-20 demotion of
    // the pinned gemini-2.5-flash (this named 2.5-flash before).
    expect(selectBuildModel()?.canonicalId).toBe("gemini-flash");
  });

  it.each(["timeout", "server_error", "network", "aborted", "budget_exhausted"] as const)(
    "transient class %s never demotes a model",
    (errorClass) => {
      for (let i = 0; i < 5; i++) {
        recordModelAttemptOutcome("gemini", "gemini-flash-latest", false, errorClass);
      }
      expect(getEligibleModels({ tools: true }).map((m) => m.canonicalId)).toContain("gemini-flash");
    },
  );

  it("capability failures still demote after 3 consecutive attempts", () => {
    for (const errorClass of ["bad_response", "tool_call_parse_failed", "bad_response"]) {
      recordModelAttemptOutcome("gemini", "gemini-flash-latest", false, errorClass);
    }
    expect(getEligibleModels({ tools: true }).map((m) => m.canonicalId)).not.toContain("gemini-flash");
    // Honest ordering preserved — the next build model takes the lane
    // (gemini-flash-lite since the 2026-12-20 demotion of 2.5-flash).
    expect(selectBuildModel()?.canonicalId).toBe("gemini-flash-lite");
  });

  it("a real success still records and recovers the model", () => {
    recordModelAttemptOutcome("gemini", "gemini-flash-latest", false, "bad_response");
    recordModelAttemptOutcome("gemini", "gemini-flash-latest", false, "bad_response");
    recordModelAttemptOutcome("gemini", "gemini-flash-latest", true, "");
    expect(getEligibleModels({ tools: true }).map((m) => m.canonicalId)).toContain("gemini-flash");
  });
});
