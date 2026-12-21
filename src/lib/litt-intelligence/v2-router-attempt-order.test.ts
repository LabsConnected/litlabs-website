import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Run-10 regression tests (2026-12-21): the V2 provider router's
 * ATTEMPT ORDER on builder/agent turns.
 *
 * Production evidence (deployment 82baac4f, code 903f6b5c): both failed
 * headline-edit attempts led with gemini-2.5-flash — a model that 404s
 * "no longer available to new users" on the production key — even
 * though PR #1350 had demoted its registry priority. Registry priority
 * never ordered this path: within a provider, the attempt order is the
 * provider def's ladder plus the conversation model hint, which
 * planBasicRoutes unshifted to the FRONT of the Gemini lane. And when
 * gemini-flash-latest then 503'd / timed out (provider-scope classes),
 * the executor abandoned the lane — gemini-flash-lite-latest, the
 * ladder's second rung, was never attempted.
 *
 * These tests pin the corrected order:
 *   - the Gemini ladder is flash-latest → flash-lite-latest →
 *     3.5-flash-lite, with 2.5-flash absent;
 *   - a model_unavailable verdict benches the model for the remainder
 *     of the process, and a hint naming a benched model is dropped
 *     instead of resurrected to the front of the lane;
 *   - a transient failure (503 / timeout) on one Gemini model steps
 *     down to the next model in the same lane before any other
 *     provider is tried.
 */

vi.mock("@/lib/evals/braintrust", () => ({
  logLLMCall: vi.fn(),
}));

vi.mock("@/lib/siteConfig", () => ({
  SITE_URL: "https://test.example.com",
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

vi.mock("undici", async (importOriginal) => {
  const original = await importOriginal<typeof import("undici")>();
  return {
    ...original,
    fetch: (...args: Parameters<typeof original.fetch>) => mockFetch(...args),
  };
});

import {
  callLLMWithTools,
  _setOllamaProbeForTests,
  _resetOllamaWarmForTests,
} from "./llm-tool-calling";
import {
  _resetProviderHealthForTests,
  isModelCoolingDown,
  planBasicRoutes,
  recordModelFailure,
} from "./provider-registry";
import { _resetModelRegistryForTests } from "./model-registry";

// ─── Helpers (mirrors llm-tool-calling.test.ts) ───────────────────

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
  "OLLAMA_LOAD_TIMEOUT_MS",
  "OLLAMA_TIMEOUT_MS",
  "OPENROUTER_MODEL",
  "GROQ_MODEL",
  "GROQ_REQUEST_TOKEN_CEILING",
  "MISTRAL_MODEL",
  "CLOUDFLARE_AI_MODEL",
  "GEMINI_PRIMARY_MODEL",
  "GEMINI_LITE_MODEL",
  "GEMINI_FALLBACK_MODEL",
  "GEMINI_TIMEOUT_MS",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "VERCEL",
];

function clearProviderEnvs() {
  for (const key of PROVIDER_ENVS) vi.stubEnv(key, "");
  vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
}

function callsTo(fragment: string) {
  return mockFetch.mock.calls.filter(([url]) => String(url).includes(fragment));
}

function geminiCalls() {
  return callsTo("generativelanguage").map(([url]) => String(url));
}

function makeSuccessResponse(model: string, text: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model,
      choices: [
        {
          message: { content: text, tool_calls: [] },
          finish_reason: "stop",
        },
      ],
    }),
    text: async () => "",
  };
}

function makeGeminiSuccessResponse(text: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
    text: async () => "",
  };
}

function makeGeminiErrorResponse(status: number, message: string) {
  return {
    ok: false,
    status,
    headers: new Headers(),
    json: async () => ({}),
    text: async () => message,
  };
}

const BUILDER_REQUIREMENTS = {
  tools: true,
  coding: true,
  vision: false,
  reliableFileWriting: true,
} as const;

beforeEach(() => {
  mockFetch.mockReset();
  _resetProviderHealthForTests();
  _resetModelRegistryForTests();
  _setOllamaProbeForTests(null);
  _resetOllamaWarmForTests();
  vi.unstubAllEnvs();
  clearProviderEnvs();
});

afterEach(() => {
  _resetProviderHealthForTests();
  _resetModelRegistryForTests();
  _setOllamaProbeForTests(null);
  _resetOllamaWarmForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// ─── Plan-level attempt order ─────────────────────────────────────

describe("V2 router attempt order — plan (run-10 regressions)", () => {
  it("the builder-turn Gemini ladder is flash-latest → flash-lite-latest → 3.5-flash-lite, with 2.5-flash absent", () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");

    const plan = planBasicRoutes({ ...BUILDER_REQUIREMENTS }, {});
    const gemini = plan.providers.find((p) => p.provider === "gemini");

    expect(gemini?.models).toEqual([
      "gemini-flash-latest",
      "gemini-flash-lite-latest",
      "gemini-3.5-flash-lite",
    ]);
    // Gap 3, by design: Groq's registry records are not proven file
    // writers (reliableFileWriting: false — evidence doctrine in
    // model-registry.ts), so the builder-turn writer filter empties
    // the Groq lane before any attempt. Pinned here so the exclusion
    // is a visible decision, not a silent absence.
    expect(plan.excluded).toContainEqual({
      provider: "groq",
      reason: "no_reliable_file_writer_models",
    });
  });

  it("a hint naming a model benched by a model_unavailable verdict is dropped, not resurrected to the front of the lane", () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");

    // The verdict, recorded through the same entry point the executor
    // uses when a live attempt returns 404 model_unavailable.
    recordModelFailure("gemini", "gemini-2.5-flash", undefined, "model_unavailable");

    const plan = planBasicRoutes(
      { ...BUILDER_REQUIREMENTS },
      { model: "gemini-2.5-flash" },
    );
    const gemini = plan.providers.find((p) => p.provider === "gemini");

    expect(plan.droppedModelHint).toBe("gemini-2.5-flash");
    expect(gemini?.models).not.toContain("gemini-2.5-flash");
    expect(gemini?.models[0]).toBe("gemini-flash-latest");
    expect(gemini?.models.indexOf("gemini-flash-latest")).toBeLessThan(
      gemini?.models.indexOf("gemini-flash-lite-latest") ?? -1,
    );
  });

  it("a model_unavailable bench lasts the remainder of the process; a transient bench does not", () => {
    recordModelFailure("gemini", "gemini-2.5-flash", undefined, "model_unavailable");
    recordModelFailure("gemini", "gemini-flash-latest", undefined, "timeout");
    expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
    expect(isModelCoolingDown("gemini", "gemini-flash-latest")).toBe(true);

    // 48 hours later — far beyond every proportionate bench (60s
    // transient / 10min model cooldown) — the unavailable model is
    // still benched, the transient one is long re-admitted.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 48 * 60 * 60_000);
    expect(isModelCoolingDown("gemini", "gemini-2.5-flash")).toBe(true);
    expect(isModelCoolingDown("gemini", "gemini-flash-latest")).toBe(false);
  });
});

// ─── Executor-level attempt order ─────────────────────────────────

describe("V2 router attempt order — executor (run-10 regressions)", () => {
  it("a 503 on gemini-flash-latest steps down to gemini-flash-lite-latest inside the Gemini lane", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes("gemini-flash-lite-latest")) {
        return makeGeminiSuccessResponse("lite answered");
      }
      if (u.includes("gemini-flash-latest")) {
        return makeGeminiErrorResponse(503, "The model is experiencing high demand");
      }
      if (u.includes("openrouter")) {
        return makeSuccessResponse("qwen/qwen3.8-27b:free", "OR answered");
      }
      return makeGeminiSuccessResponse("other gemini answered");
    });

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      { requireReliableFileWriting: true },
    );

    expect(result.provider).toBe("gemini");
    expect(result.text).toBe("lite answered");
    const urls = geminiCalls();
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("gemini-flash-latest");
    expect(urls[1]).toContain("gemini-flash-lite-latest");
    expect(callsTo("openrouter")).toHaveLength(0);
  });

  it("a timeout on gemini-flash-latest steps down to gemini-flash-lite-latest inside the Gemini lane", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes("gemini-flash-lite-latest")) {
        return makeGeminiSuccessResponse("lite answered after timeout");
      }
      if (u.includes("gemini-flash-latest")) {
        throw new Error("Gemini direct timed out after 45000ms");
      }
      if (u.includes("openrouter")) {
        return makeSuccessResponse("qwen/qwen3.8-27b:free", "OR answered");
      }
      return makeGeminiSuccessResponse("other gemini answered");
    });

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      { requireReliableFileWriting: true },
    );

    expect(result.provider).toBe("gemini");
    expect(result.text).toBe("lite answered after timeout");
    const urls = geminiCalls();
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("gemini-flash-latest");
    expect(urls[1]).toContain("gemini-flash-lite-latest");
    expect(callsTo("openrouter")).toHaveLength(0);
  });

  it("a hinted 2.5-flash is probed once, benched by its 404, and never fetched again — even after the old short bench would have lapsed", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes("gemini-2.5-flash")) {
        return makeGeminiErrorResponse(
          404,
          "This model is no longer available to new users",
        );
      }
      if (u.includes("gemini-flash-latest")) {
        return makeGeminiSuccessResponse("flash-latest answered");
      }
      if (u.includes("openrouter")) {
        return makeSuccessResponse("qwen/qwen3.8-27b:free", "OR answered");
      }
      return makeGeminiSuccessResponse("other gemini answered");
    });

    // Call 1 — the verdict probe: the hint leads, 404s (model-scope),
    // and the lane steps down to flash-latest within the same call.
    const first = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "edit the headline" }],
      [],
      { model: "gemini-2.5-flash", requireReliableFileWriting: true },
    );
    expect(first.text).toBe("flash-latest answered");
    const firstUrls = geminiCalls();
    expect(firstUrls).toHaveLength(2);
    expect(firstUrls[0]).toContain("gemini-2.5-flash");
    expect(firstUrls[1]).toContain("gemini-flash-latest");

    // 11 minutes later — beyond the old proportionate bench (60s for a
    // first failure, 10min at the outside) — the next turn with the
    // same conversation hint must not spend a single fetch on the
    // model the provider has declared unavailable.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const callsBefore = mockFetch.mock.calls.length;
    const second = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "edit the headline again" }],
      [],
      { model: "gemini-2.5-flash", requireReliableFileWriting: true },
    );
    vi.useRealTimers();

    expect(second.text).toBe("flash-latest answered");
    const secondUrls = mockFetch.mock.calls
      .slice(callsBefore)
      .map(([url]) => String(url));
    expect(secondUrls.some((u) => u.includes("gemini-2.5-flash"))).toBe(false);
    expect(secondUrls[0]).toContain("gemini-flash-latest");
  });
});
