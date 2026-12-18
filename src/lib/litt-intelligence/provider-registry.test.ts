import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  planBasicRoutes,
  recordProviderFailure,
  recordProviderSuccess,
  recordModelFailure,
  recordModelSuccess,
  isModelCoolingDown,
  getProviderHealth,
  classifyHttpFailure,
  classifyThrownFailure,
  parseRetryAfterMs,
  providerDiagnostics,
  _resetProviderHealthForTests,
} from "./provider-registry";
import {
  validateEnvOverride,
  findModelRecord,
  selectBuildModel,
  _resetModelRegistryForTests,
} from "./model-registry";

const PROVIDER_ENVS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_AI_API_TOKEN",
  "OLLAMA_BASE_URL",
  "OLLAMA_HOST",
  "OLLAMA_HOST_PC",
  "LITT_OLLAMA_URL",
  "OLLAMA_MODEL",
  "LITT_DISABLE_OLLAMA",
  "LITT_LOCAL_FIRST",
  "LITT_LOCAL_ONLY",
  "OPENROUTER_MODEL",
  "GROQ_REQUEST_TOKEN_CEILING",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "VERCEL",
];

const TOOL_REQ = { tools: true, coding: true };

beforeEach(() => {
  _resetProviderHealthForTests();
  _resetModelRegistryForTests();
  vi.unstubAllEnvs();
  for (const key of PROVIDER_ENVS) vi.stubEnv(key, "");
});

afterEach(() => {
  _resetProviderHealthForTests();
  _resetModelRegistryForTests();
  vi.unstubAllEnvs();
});

describe("provider registry — Basic cost policy", () => {
  it.each([undefined, "", "invalid", "-1", "0", "Infinity"])("uses a finite Gemini timeout for invalid override %s", (override) => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("GEMINI_TIMEOUT_MS", override);
    const gemini = planBasicRoutes(TOOL_REQ).providers.find(route => route.provider === "gemini");
    expect(gemini?.timeoutMs).toBe(60_000);
  });

  it("honors a positive Gemini timeout override", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("GEMINI_TIMEOUT_MS", "45000");
    const gemini = planBasicRoutes(TOOL_REQ).providers.find(route => route.provider === "gemini");
    expect(gemini?.timeoutMs).toBe(45_000);
  });

  it("includes FREE_MANAGED routes when credentials are present", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("GROQ_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const ids = plan.providers.map((p) => p.provider);
    expect(ids).toContain("gemini");
    expect(ids).toContain("openrouter");
    expect(ids).toContain("groq");
    for (const p of plan.providers) {
      expect(["FREE_MANAGED", "LOCAL"]).toContain(p.costClass);
    }
  });

  it("never includes USER_FUNDED routes without a user key", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).not.toContain("byok");
    expect(
      plan.excluded.find((e) => e.provider === "byok")?.reason,
    ).toBe("user_funded_requires_user_key");
  });

  it("includes BYOK only when the user supplies a key", () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ, {
      userApiKey: "sk-user-key",
      byokProvider: "openai",
    });
    const byok = plan.providers.find((p) => p.provider === "byok");
    expect(byok).toBeDefined();
    expect(byok!.costClass).toBe("USER_FUNDED");
  });

  it("excludes routes with missing credentials", () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers).toHaveLength(0);
    const reasons = plan.excluded.map((e) => `${e.provider}:${e.reason}`);
    expect(reasons).toContain("gemini:credential_missing");
    expect(reasons).toContain("openrouter:credential_missing");
    expect(reasons).toContain("groq:credential_missing");
    expect(reasons).toContain("mistral:credential_missing");
    expect(reasons).toContain("cloudflare:credential_missing");
  });

  it("includes FREE_MANAGED routes when LITT_LOCAL_ONLY is unset (normal behavior preserved)", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("GROQ_API_KEY", "x");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    const plan = planBasicRoutes(TOOL_REQ);
    const ids = plan.providers.map((p) => p.provider);
    expect(ids).toContain("gemini");
    expect(ids).toContain("openrouter");
    expect(ids).toContain("groq");
  });

  it("LITT_LOCAL_ONLY=1 excludes every external provider even with credentials present", () => {
    // Simulated cloud credentials present for every non-LOCAL provider —
    // proves the exclusion is unconditional, not merely "no key configured".
    vi.stubEnv("GEMINI_API_KEY", "fake-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter-key");
    vi.stubEnv("GROQ_API_KEY", "fake-groq-key");
    vi.stubEnv("MISTRAL_API_KEY", "fake-mistral-key");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "fake-account");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "fake-token");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_ONLY", "1");
    const plan = planBasicRoutes(TOOL_REQ, { userApiKey: "sk-user-key", byokProvider: "openai", allowLittPaidProviders: true });
    const ids = plan.providers.map((p) => p.provider);
    expect(ids).not.toContain("gemini");
    expect(ids).not.toContain("openrouter");
    expect(ids).not.toContain("groq");
    expect(ids).not.toContain("mistral");
    expect(ids).not.toContain("cloudflare");
    expect(ids).not.toContain("byok");
    expect(ids).not.toContain("openai");
    expect(ids).toContain("ollama");
    for (const p of plan.providers) expect(p.costClass).toBe("LOCAL");
    const reasons = plan.excluded.filter((e) => e.provider !== "ollama").map((e) => e.reason);
    expect(reasons.every((r) => r === "local_only_enforced")).toBe(true);
  });

  it("LITT_LOCAL_ONLY=1 fails closed (zero eligible routes) when Ollama is unavailable", () => {
    vi.stubEnv("GEMINI_API_KEY", "fake-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter-key");
    vi.stubEnv("LITT_LOCAL_ONLY", "1");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers).toHaveLength(0);
  });

  it("LITT_LOCAL_ONLY also blocks a truthy 'true' value, not only '1'", () => {
    vi.stubEnv("GEMINI_API_KEY", "fake-gemini-key");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_ONLY", "true");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).not.toContain("gemini");
  });

  it("includes LOCAL ollama when explicitly configured", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("RAILWAY_ENVIRONMENT", "production");
    const plan = planBasicRoutes(TOOL_REQ);
    const ollama = plan.providers.find((p) => p.provider === "ollama");
    expect(ollama).toBeDefined();
    expect(ollama!.costClass).toBe("LOCAL");
    expect(ollama!.credentialState).toBe("not_required");
  });

  it("caps the local attempt at 30s on a build first step (approval latency)", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_FIRST", "1");
    const fast = planBasicRoutes({ ...TOOL_REQ, reliableFileWriting: true, fastFirstStep: true });
    expect(fast.providers.find((p) => p.provider === "ollama")?.timeoutMs).toBe(30_000);
    const normal = planBasicRoutes({ ...TOOL_REQ, reliableFileWriting: true });
    expect(normal.providers.find((p) => p.provider === "ollama")?.timeoutMs).toBe(150_000);
  });

  it("excludes ollama on deployed runtimes when not explicitly configured", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("RAILWAY_ENVIRONMENT", "production");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).not.toContain("ollama");
  });

  it("gives OpenRouter a realistic per-route timeout — free models legitimately exceed 30s", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or?.timeoutMs).toBeGreaterThanOrEqual(60_000);
  });

  it("free-only preference order: groq → gemini → openrouter → mistral → cloudflare → ollama", () => {
    for (const k of ["GEMINI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY"]) {
      vi.stubEnv(k, "x");
    }
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "x");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "x");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).toEqual([
      "groq",
      "gemini",
      "openrouter",
      "mistral",
      "cloudflare",
      "ollama",
    ]);
  });
});

describe("provider registry — capability filtering", () => {
  it("tool-required requests only select tool-capable providers", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes({ tools: true });
    for (const p of plan.providers) {
      expect(p.capabilities.tools).toBe(true);
    }
  });

  it("vision-required requests exclude non-vision providers", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("GROQ_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes({ tools: true, vision: true });
    expect(plan.providers.map((p) => p.provider)).toEqual(["gemini"]);
  });
});

describe("provider registry — health and cooldown", () => {
  it("skips providers in cooldown/disabled and keeps them out of the plan", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    recordProviderFailure("openrouter", {
      class: "billing",
      scope: "provider",
      httpStatus: 402,
      message: "credits exhausted",
    });
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).toEqual(["gemini"]);
    expect(plan.excluded.find((e) => e.provider === "openrouter")?.reason).toContain("disabled");
  });

  it("degraded providers remain eligible but rank after healthy ones", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("GROQ_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    recordProviderFailure("gemini", {
      class: "timeout",
      scope: "provider",
      message: "timed out",
    });
    const plan = planBasicRoutes(TOOL_REQ);
    // groq (healthy) outranks gemini (degraded)
    expect(plan.providers.map((p) => p.provider)).toEqual(["groq", "gemini"]);
    expect(getProviderHealth("gemini").state).toBe("degraded");
  });

  it("two consecutive transient failures put the provider in cooldown", () => {
    recordProviderFailure("groq", { class: "server_error", scope: "provider", httpStatus: 500, message: "x" });
    recordProviderFailure("groq", { class: "server_error", scope: "provider", httpStatus: 500, message: "x" });
    const h = getProviderHealth("groq");
    expect(h.state).toBe("cooldown");
    expect(h.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it("a provider recovers after its cooldown window expires", () => {
    vi.useFakeTimers();
    try {
      recordProviderFailure("groq", {
        class: "rate_limited",
        scope: "provider",
        httpStatus: 429,
        retryAfterMs: 30_000,
        message: "rate limited",
      });
      expect(getProviderHealth("groq").state).toBe("cooldown");
      vi.advanceTimersByTime(31_000);
      expect(getProviderHealth("groq").state).toBe("healthy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("success resets failure counters and restores healthy state", () => {
    recordProviderFailure("gemini", { class: "timeout", scope: "provider", message: "t" });
    recordProviderSuccess("gemini");
    const h = getProviderHealth("gemini");
    expect(h.state).toBe("healthy");
    expect(h.consecutiveFailures).toBe(0);
  });

  it("model-scope failures cool down only the model, not the provider", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    recordModelFailure("openrouter", "openrouter/free");
    expect(isModelCoolingDown("openrouter", "openrouter/free")).toBe(true);
    expect(getProviderHealth("openrouter").state).toBe("healthy");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.map((p) => p.provider)).toContain("openrouter");
  });
});

describe("provider registry — model hints", () => {
  it("honours a free OpenRouter hint by moving it first within openrouter", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ, {
      model: "qwen/qwen-2.5-coder-32b-instruct:free",
    });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models[0]).toBe("qwen/qwen-2.5-coder-32b-instruct:free");
  });

  it("maps a google/gemini slug to the direct Gemini route", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ, { model: "google/gemini-2.5-flash" });
    expect(plan.providers[0].provider).toBe("gemini");
    expect(plan.providers[0].models[0]).toBe("gemini-2.5-flash");
  });

  it("drops paid OpenRouter slugs under the Basic cost policy", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ, { model: "openai/gpt-4o" });
    expect(plan.droppedModelHint).toBe("openai/gpt-4o");
    // gpt-4o must NOT appear as an OR model candidate
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).not.toContain("openai/gpt-4o");
  });

  it("ignores LiTT aliases and auto", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    for (const m of ["auto", "litt-auto", "litt-builder"]) {
      const plan = planBasicRoutes(TOOL_REQ, { model: m });
      expect(plan.droppedModelHint).toBeUndefined();
      expect(plan.providers[0].provider).toBe("gemini");
    }
  });

  it("routes an explicit ollama/<tag> hint to the local provider with the bare tag", () => {
    // Studio's picker emits "ollama/<tag>" for the Local section. The hint
    // must pin the local provider first with the bare tag Ollama expects.
    vi.stubEnv("GEMINI_API_KEY", "x");
    const plan = planBasicRoutes(TOOL_REQ, { model: "ollama/litt-hermes-fast:8k" });
    expect(plan.droppedModelHint).toBeUndefined();
    expect(plan.providers[0].provider).toBe("ollama");
    expect(plan.providers[0].models[0]).toBe("litt-hermes-fast:8k");
  });

  it("keeps the ollama pin first even with cloud credentials present", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("GROQ_API_KEY", "x");
    const plan = planBasicRoutes(TOOL_REQ, { model: "ollama/litt-hermes-fast:8k" });
    expect(plan.providers[0].provider).toBe("ollama");
  });

  // Live Studio acceptance finding, 2026-12-03: a BUILD request (the only
  // caller that sets reliableFileWriting: true) with an explicit
  // "ollama/litt-coder:16k" pin — the Studio picker's "recommended" local
  // model — silently dropped the hint and fell back to auto/cloud routing,
  // logged only as "model_hint_dropped ... reason=not_eligible_under_
  // basic_cost_policy" with no visible indication to the user. Root cause:
  // no model-registry entry existed for the 16k tag, so
  // findModelRecord("ollama","litt-coder:16k")?.capabilities
  // .reliableFileWriting was undefined (!== true), tripping the "hinted
  // model is not a proven file writer" drop at line ~1000. The sibling
  // tests above never required reliableFileWriting, so they never
  // exercised this path.
  it("honors an explicit ollama/litt-coder:16k pin on a BUILD request (reliableFileWriting required)", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    const plan = planBasicRoutes(
      { ...TOOL_REQ, reliableFileWriting: true },
      { model: "ollama/litt-coder:16k" },
    );
    expect(plan.droppedModelHint).toBeUndefined();
    expect(plan.providers[0].provider).toBe("ollama");
    expect(plan.providers[0].models[0]).toBe("litt-coder:16k");
  });
});

describe("provider registry — openrouter auto-router tool exclusion", () => {
  it("excludes openrouter/free from tool-required plans", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or).toBeDefined();
    expect(or!.models).not.toContain("openrouter/free");
    // The explicitly-named free tool-callers remain as candidates.
    expect(or!.models.length).toBeGreaterThan(0);
    expect(or!.models).toContain("nvidia/nemotron-3.5-lightning:free");
  });

  it("keeps openrouter/free eligible when tools are not required", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes({ tools: false });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).toContain("openrouter/free");
  });

  it("an explicit openrouter/free hint cannot resurrect the auto-router on tool-required requests", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ, { model: "openrouter/free" });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).not.toContain("openrouter/free");
    // The drop is surfaced, not silent — the caller logs model_hint_dropped.
    expect(plan.droppedModelHint).toBe("openrouter/free");
  });

  it("honours an explicit openrouter/free hint when tools are not required", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes({ tools: false }, { model: "openrouter/free" });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models[0]).toBe("openrouter/free");
    expect(plan.droppedModelHint).toBeUndefined();
  });

  it("OPENROUTER_MODEL=openrouter/free override cannot force the auto-router into a tool-required plan", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).not.toContain("openrouter/free");
  });

  it("fails truthfully at the plan level when no tool-capable provider remains", () => {
    // No credentials anywhere — every provider is excluded with an honest
    // reason rather than the plan pretending a route exists. The launch
    // flow turns this empty plan into TOOL_EXECUTION_UNAVAILABLE upstream.
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers).toHaveLength(0);
    expect(plan.excluded.length).toBeGreaterThan(0);
    for (const e of plan.excluded) {
      expect(e.reason).toBeTruthy();
    }
  });
});

describe("provider registry — BUILD initial selection requires proven writers", () => {
  const BUILD_REQ = { tools: true, coding: true, reliableFileWriting: true };

  it("excludes chat-only and unproven models from the openrouter BUILD attempt list", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(BUILD_REQ);
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or).toBeDefined();
    // cohere/north-mini-code:free is proven read-only; qwen3.8-27b:free is
    // not yet run-proven — neither may lead a BUILD.
    expect(or!.models).not.toContain("cohere/north-mini-code:free");
    expect(or!.models).not.toContain("qwen/qwen3.8-27b:free");
    // Proven writers remain: gemma-4-31b-it:free via OpenRouter.
    expect(or!.models).toContain("google/gemma-4-31b-it:free");
  });

  it("drops a chat-only model hint on BUILD requests instead of resurrecting it", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(BUILD_REQ, { model: "cohere/north-mini-code:free" });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).not.toContain("cohere/north-mini-code:free");
    // Surfaced, not silent — the caller logs model_hint_dropped.
    expect(plan.droppedModelHint).toBe("cohere/north-mini-code:free");
  });

  it("still honours a proven-writer hint on BUILD requests", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(BUILD_REQ, { model: "google/gemma-4-31b-it:free" });
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models[0]).toBe("google/gemma-4-31b-it:free");
    expect(plan.droppedModelHint).toBeUndefined();
  });

  it("keeps chat-only models eligible for plain tool-chat (no writer requirement)", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const or = plan.providers.find((p) => p.provider === "openrouter");
    expect(or!.models).toContain("cohere/north-mini-code:free");
  });
});

describe("provider registry — BUILD writer filter covers every provider (Journey 3)", () => {
  const BUILD_REQ = { tools: true, coding: true, reliableFileWriting: true };

  function stubAllManagedCredentials() {
    for (const k of ["GEMINI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY"]) {
      vi.stubEnv(k, "x");
    }
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "x");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "x");
    // Pin the def-level env overrides to empty so the hardcoded default
    // model strings are the candidates under test on any host.
    vi.stubEnv("GROQ_MODEL", "");
    vi.stubEnv("MISTRAL_MODEL", "");
    vi.stubEnv("CLOUDFLARE_AI_MODEL", "");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
  }

  it("serves only registry-proven writers across ALL providers on BUILD requests", () => {
    stubAllManagedCredentials();
    const plan = planBasicRoutes(BUILD_REQ);
    // Groq / Mistral / Cloudflare are credentialed and planned, but their
    // def model strings are not proven file writers — under the writer
    // requirement they carry no servable models. Before the fix these
    // exact strings headed the providers' attempt lists on BUILD plans.
    for (const provider of ["groq", "mistral", "cloudflare"]) {
      // FR-090: empty routes are excluded with a named reason instead of
      // being pushed with models: [] (which logged misleading fallbacks).
      expect(plan.providers.find((p) => p.provider === provider), provider).toBeUndefined();
      expect(plan.excluded).toContainEqual({
        provider,
        reason: "no_reliable_file_writer_models",
      });
    }
    // The invariant, stated positively: every model remaining anywhere
    // in a BUILD plan resolves to a registry record that proves
    // reliableFileWriting — no unmapped serving candidates remain.
    for (const route of plan.providers) {
      for (const m of route.models) {
        const rec = findModelRecord(route.provider, m);
        expect(rec, `${route.provider}/${m}`).toBeDefined();
        expect(rec!.capabilities.reliableFileWriting).toBe(true);
      }
    }
    // Proven writers still serve: gemini and openrouter keep candidates.
    expect(plan.providers.find((p) => p.provider === "gemini")!.models.length).toBeGreaterThan(0);
    expect(plan.providers.find((p) => p.provider === "openrouter")!.models.length).toBeGreaterThan(0);
  });

  it("FR-090: BUILD plan offers registry-proven local writers for ollama (never empty auto)", () => {
    stubAllManagedCredentials();
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("OLLAMA_MODEL", "");
    vi.stubEnv("LITT_LOCAL_FIRST", "");
    const plan = planBasicRoutes(BUILD_REQ);
    const ollama = plan.providers.find((p) => p.provider === "ollama");
    expect(ollama).toBeDefined();
    expect(ollama!.models).toEqual(["litt-hermes:64k", "litt-coder:32k", "litt-coder:16k"]);
    // Cloud-first by default.
    expect(plan.providers[0].provider).toBe("gemini");
  });

  it("FR-090: LITT_LOCAL_FIRST=1 ranks the LOCAL route first; non-build keeps auto", () => {
    stubAllManagedCredentials();
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("OLLAMA_MODEL", "");
    vi.stubEnv("LITT_LOCAL_FIRST", "1");
    const buildPlan = planBasicRoutes(BUILD_REQ);
    expect(buildPlan.providers[0].provider).toBe("ollama");
    const chatPlan = planBasicRoutes(TOOL_REQ);
    expect(chatPlan.providers.find((p) => p.provider === "ollama")!.models).toEqual(["auto"]);
  });

  it("leaves groq/mistral/cloudflare routing unchanged when no writer is required", () => {
    stubAllManagedCredentials();
    const plan = planBasicRoutes(TOOL_REQ);
    expect(plan.providers.find((p) => p.provider === "groq")!.models).toEqual([
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
    ]);
    expect(plan.providers.find((p) => p.provider === "mistral")!.models).toEqual([
      "mistral-small-latest",
      "open-mistral-nemo",
    ]);
    expect(plan.providers.find((p) => p.provider === "cloudflare")!.models).toEqual([
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/mistralai/mistral-small-3.1-24b-instruct",
    ]);
  });

  it("J3 regression: every guard-hint window of a resumed BUILD is served only by mapped proven writers", () => {
    stubAllManagedCredentials();
    // Journey 3 shape: the build paused on an image.stock approval before
    // any file existed; on resume the capability guard walks its chain
    // via selectBuildModel and routes each window through planBasicRoutes
    // with that pick as the model hint. In J3 the windows were actually
    // served by unmapped groq/mistral/cloudflare strings, so the guard's
    // switches changed the request but never provably the server. The
    // loop's routing decision is fully determined by planBasicRoutes +
    // the guard hint, so the regression is asserted at this level: for
    // each successive guard window, the plan contains ONLY mapped proven
    // writers and the hinted pick leads its provider.
    const excluded: string[] = [];
    for (let window = 0; window < 3; window++) {
      const pick = selectBuildModel(excluded);
      expect(pick).not.toBeNull();
      const plan = planBasicRoutes(BUILD_REQ, { model: pick!.canonicalId });
      for (const route of plan.providers) {
        for (const m of route.models) {
          const rec = findModelRecord(route.provider, m);
          expect(rec, `window ${window}: ${route.provider}/${m}`).toBeDefined();
          expect(rec!.capabilities.reliableFileWriting).toBe(true);
        }
      }
      const hinted = plan.providers.find((p) => p.provider === pick!.provider);
      expect(hinted).toBeDefined();
      expect(findModelRecord(hinted!.provider, hinted!.models[0])?.canonicalId).toBe(
        pick!.canonicalId,
      );
      excluded.push(pick!.canonicalId);
    }
  });
});

describe("provider registry — failure classification", () => {
  it("classifies 401 as provider-scope auth_invalid", () => {
    const f = classifyHttpFailure(401, '{"error":"invalid key"}');
    expect(f.class).toBe("auth_invalid");
    expect(f.scope).toBe("provider");
    expect(f.httpStatus).toBe(401);
  });

  it("classifies 402 as provider-scope billing — no retry behind the same account", () => {
    const f = classifyHttpFailure(402, '{"error":"insufficient credits"}');
    expect(f.class).toBe("billing");
    expect(f.scope).toBe("provider");
  });

  it("classifies provider-level 403 vs model-level 403", () => {
    const account = classifyHttpFailure(403, '{"error":"key not permitted for this account"}');
    expect(account.scope).toBe("provider");
    const model = classifyHttpFailure(403, '{"error":"model access not allowed"}');
    expect(model.scope).toBe("model");
  });

  it("classifies 404 as model_unavailable (not auth_invalid)", () => {
    const f = classifyHttpFailure(404, "model not found");
    expect(f.class).toBe("model_unavailable");
    expect(f.scope).toBe("model");
    expect(f.class).not.toBe("auth_invalid");
  });

  it("classifies 503 as provider-scope server_error", () => {
    const f = classifyHttpFailure(503, "Service unavailable");
    expect(f.class).toBe("server_error");
    expect(f.scope).toBe("provider");
  });

  it("classifies 404 and 400 as model-scope", () => {
    expect(classifyHttpFailure(404, "model not found").scope).toBe("model");
    expect(classifyHttpFailure(400, "bad request").scope).toBe("model");
  });

  it("classifies Google 400 'API key not valid' as provider-scope auth_invalid (dead key, not dead model)", () => {
    const f = classifyHttpFailure(
      400,
      '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}',
    );
    expect(f.class).toBe("auth_invalid");
    expect(f.scope).toBe("provider");
  });

  it("classifies 403 with auth-shaped body as auth_invalid", () => {
    const f = classifyHttpFailure(403, '{"error":"API key not valid"}');
    expect(f.class).toBe("auth_invalid");
    expect(f.scope).toBe("provider");
  });

  it("classifies 408/429/5xx correctly", () => {
    expect(classifyHttpFailure(408, "").class).toBe("timeout");
    const rl = classifyHttpFailure(429, "rate limited", 12_000);
    expect(rl.class).toBe("rate_limited");
    expect(rl.retryAfterMs).toBe(12_000);
    expect(classifyHttpFailure(500, "oops").class).toBe("server_error");
    expect(classifyHttpFailure(503, "unavailable").scope).toBe("provider");
  });

  it("parses Retry-After from headers and bodies", () => {
    const headers = new Headers({ "retry-after": "7" });
    expect(parseRetryAfterMs(headers, "")).toBe(7_000);
    expect(parseRetryAfterMs(null, '{"retryDelay":"12s"}')).toBe(12_000);
  });

  it("parses Google's compound 'retry in XhYmZs' quota hint", () => {
    const body =
      '{"error":{"code":429,"message":"Quota exceeded ... Please retry in 9h48m52.106458201s."}}';
    const parsed = parseRetryAfterMs(null, body);
    expect(parsed).toBeCloseTo((9 * 3600 + 48 * 60 + 52.106458) * 1000, 0);
    // Single-unit forms also parse.
    expect(parseRetryAfterMs(null, "Please retry in 45.5s")).toBeCloseTo(45_500, -2);
  });

  it("honours a provider-stated multi-hour 429 delay instead of the 10-minute cap", () => {
    const statedMs = (9 * 3600 + 48 * 60) * 1000;
    recordProviderFailure("gemini", {
      class: "rate_limited",
      scope: "provider",
      retryAfterMs: statedMs,
      message: "quota",
    });
    const h = getProviderHealth("gemini");
    expect(h.state).toBe("cooldown");
    expect(h.cooldownUntil).toBeGreaterThan(Date.now() + statedMs - 5_000);
    // …but an absurd stated delay is still bounded at one day.
    recordProviderFailure("gemini", {
      class: "rate_limited",
      scope: "provider",
      retryAfterMs: 7 * 24 * 60 * 60_000,
      message: "quota",
    });
    expect(getProviderHealth("gemini").cooldownUntil).toBeLessThanOrEqual(
      Date.now() + 24 * 60 * 60_000 + 1_000,
    );
  });

  it("extracts the multi-hour retry hint from thrown 429 errors", () => {
    const f = classifyThrownFailure(
      new Error("HTTP 429: quota exceeded. Please retry in 9h48m52.106458201s"),
    );
    expect(f.class).toBe("rate_limited");
    expect(f.retryAfterMs).toBeGreaterThan(35_000_000);
  });

  it("classifies thrown errors: timeout, 429-in-message, 5xx-in-message, network", () => {
    expect(classifyThrownFailure(new Error("Gemini direct request timed out after 30000ms")).class).toBe("timeout");
    expect(classifyThrownFailure(new Error("429 Too Many Requests")).class).toBe("rate_limited");
    expect(classifyThrownFailure(new Error("500 Internal Server Error")).class).toBe("server_error");
    expect(classifyThrownFailure(new Error("fetch failed")).class).toBe("network");
  });

  it("sanitizes secrets out of failure messages", () => {
    const f = classifyHttpFailure(401, 'bad key sk-abc123def456 Bearer tok_secret');
    expect(f.message).not.toContain("sk-abc123def456");
    expect(f.message).not.toContain("tok_secret");
  });
});

describe("providerDiagnostics", () => {
  it("reports state and credential presence without secret values", () => {
    vi.stubEnv("GEMINI_API_KEY", "super-secret-key-value");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const diag = providerDiagnostics();
    expect(diag.gemini.credential).toBe("available");
    expect(JSON.stringify(diag)).not.toContain("super-secret-key-value");
  });
});

describe("provider registry — env override safety (no silent unknown-model fallback)", () => {
  it("an unknown OPENROUTER_MODEL string never enters the route plan", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    for (const bad of ["fake-model-xyz", "unknown/fake-model:free"]) {
      // The registry itself rejects the string…
      const check = validateEnvOverride("OPENROUTER_MODEL", bad, { tools: true });
      expect(check.valid).toBe(false);
      // …and the planner never hands it to the OpenRouter adapter.
      vi.stubEnv("OPENROUTER_MODEL", bad);
      const plan = planBasicRoutes(TOOL_REQ, {});
      const or = plan.providers.find((p) => p.provider === "openrouter");
      expect(or).toBeDefined();
      expect(or!.models).not.toContain(bad);
      // Registry defaults are used instead: the plan still has models.
      expect(or!.models.length).toBeGreaterThan(0);
      expect(or!.models).toContain("cohere/north-mini-code:free");
    }
  });

  it("an unknown GEMINI_PRIMARY_MODEL never reaches the Gemini adapter", () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GEMINI_PRIMARY_MODEL", "gemini-9.9-ultra");
    const plan = planBasicRoutes(TOOL_REQ, {});
    const gemini = plan.providers.find((p) => p.provider === "gemini");
    expect(gemini).toBeDefined();
    expect(gemini!.models).not.toContain("gemini-9.9-ultra");
    expect(gemini!.models[0]).toBe("gemini-flash-latest");
  });
});

describe("provider registry — per-model quota routing", () => {
  it("the Gemini ladder carries the lite rung between primary and fallback", () => {
    vi.stubEnv("GEMINI_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const gemini = plan.providers.find((p) => p.provider === "gemini");
    expect(gemini).toBeDefined();
    expect(gemini!.models).toEqual([
      "gemini-flash-latest",
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
    ]);
    expect(gemini!.perModelRateLimits).toBe(true);
  });

  it("per-model-quota providers are flagged; per-account providers are not", () => {
    for (const k of ["GEMINI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY"]) {
      vi.stubEnv(k, "x");
    }
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const plan = planBasicRoutes(TOOL_REQ);
    const flags = Object.fromEntries(
      plan.providers.map((p) => [p.provider, p.perModelRateLimits === true]),
    );
    expect(flags.gemini).toBe(true);
    expect(flags.openrouter).toBe(true);
    expect(flags.groq).toBe(true);
    expect(flags.mistral).toBe(true);
  });

  it("Groq carries the free-tier 8k per-request ceiling, env-overridable for paid tiers", () => {
    vi.stubEnv("GROQ_API_KEY", "x");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    const groq = planBasicRoutes(TOOL_REQ).providers.find((p) => p.provider === "groq");
    expect(groq?.requestTokenCeiling).toBe(8_000);
    vi.stubEnv("GROQ_REQUEST_TOKEN_CEILING", "100000");
    const raised = planBasicRoutes(TOOL_REQ).providers.find((p) => p.provider === "groq");
    expect(raised?.requestTokenCeiling).toBe(100_000);
  });

  it("recordModelFailure honours a provider-stated retry delay", () => {
    vi.useFakeTimers();
    try {
      recordModelFailure("gemini", "gemini-2.5-flash", 20_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
      // Still cooling past the old unconditional window is wrong for a
      // 20s stated wait — but inside it the model must stay out.
      vi.advanceTimersByTime(21_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(false);
      // A multi-hour stated wait keeps the model out well past the old
      // flat 10-minute cap.
      recordModelFailure("gemini", "gemini-2.5-pro", 2 * 60 * 60_000);
      vi.advanceTimersByTime(11 * 60_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-pro")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recordModelFailure without a stated wait benches briefly on a first failure", () => {
    vi.useFakeTimers();
    try {
      recordModelFailure("gemini", "gemini-2.5-flash");
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
      vi.advanceTimersByTime(59_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second consecutive unstated failure earns the full cooldown", () => {
    vi.useFakeTimers();
    try {
      recordModelFailure("gemini", "gemini-2.5-flash");
      vi.advanceTimersByTime(30_000);
      recordModelFailure("gemini", "gemini-2.5-flash");
      vi.advanceTimersByTime(9 * 60_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
      vi.advanceTimersByTime(2 * 60_000);
      expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recordModelSuccess clears a model's bench immediately", () => {
    recordModelFailure("gemini", "gemini-2.5-flash");
    recordModelFailure("gemini", "gemini-2.5-flash");
    expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
    recordModelSuccess("gemini", "gemini-2.5-flash");
    expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(false);
  });
});

describe("provider registry — Groq first free lane (Larry 2026-12-15)", () => {
  it("orders groq before gemini before openrouter on the free chain", () => {
    vi.stubEnv("GEMINI_API_KEY","test"); vi.stubEnv("GROQ_API_KEY","test"); vi.stubEnv("OPENROUTER_API_KEY","test"); const names = planBasicRoutes(TOOL_REQ).providers.map((r) => r.provider);
    expect(names.indexOf("groq")).toBeLessThan(names.indexOf("gemini"));
    expect(names.indexOf("groq")).toBeLessThan(names.indexOf("openrouter"));
  });
});
