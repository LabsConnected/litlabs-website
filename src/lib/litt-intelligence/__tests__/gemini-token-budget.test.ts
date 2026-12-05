import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Gemini thinking/output budget partition + MAX_TOKENS recovery tests.
 *
 * Incident (staging, 2026-12-05, build a67ef233): a photo-only turn ran
 * the V2 agent loop; the pre-approval Gemini attempt succeeded with a
 * valid assets_save tool call. After the owner approved, the loop's
 * RESUME step called Gemini again and the attempt failed with
 * "empty completion (finishReason=MAX_TOKENS)" (~10.5s), the router's
 * in-place bad_response retry repeated the identical configuration and
 * failed identically (~3.2s), the model cooled down, and with Gemini
 * the only vision route the run surfaced "all currently available AI
 * routes were unavailable or reached their limits."
 *
 * Root cause: Gemini 2.5 models think with a dynamic budget billed
 * against maxOutputTokens, and attemptGemini set NO thinkingConfig —
 * the resume step's thinking spent the entire 4096-token output budget
 * and returned zero visible parts.
 *
 * Contract under test:
 *   - every Gemini attempt's generationConfig partitions the budget:
 *     thinkingBudget is capped (1024 at the agent loop's 4096) so
 *     visible output always has room
 *   - an empty MAX_TOKENS completion is retried ONCE inside the
 *     adapter with a doubled output budget (thinking cap held, so the
 *     escalation lands entirely on visible output) and can recover
 *   - a persistently empty MAX_TOKENS completion is a protocol failure;
 *     each eligible model receives one adjusted retry and never an
 *     identical bad_response replay
 */

// Mock braintrust logging
vi.mock("@/lib/evals/braintrust", () => ({
  logLLMCall: vi.fn(),
}));

// Mock siteConfig
vi.mock("@/lib/siteConfig", () => ({
  SITE_URL: "https://test.example.com",
}));

// Mock fetch to simulate provider responses (Gemini REST path)
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import {
  callLLMWithTools,
  AllRoutesFailedError,
  geminiGenerationConfig,
  _setGeminiModelFactory,
  type GeminiModelLike,
} from "../llm-tool-calling";
import { _resetProviderHealthForTests } from "../provider-registry";
import * as modelRegistry from "../model-registry";

// ─── Test helpers ──────────────────────────────────────────────

const TEST_TOOL = {
  id: "test.tool",
  description: "A test tool",
  inputSchema: { type: "object", properties: {}, required: [] },
};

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
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "VERCEL",
];

function clearProviderEnvs() {
  for (const key of PROVIDER_ENVS) vi.stubEnv(key, "");
  vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
}

function geminiResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => body,
    text: async () => "",
  };
}

/** The incident shape: thinking spent the whole budget — MAX_TOKENS, no parts. */
function maxTokensEmptyResponse() {
  return geminiResponse({
    candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }],
  });
}

function toolCallResponse() {
  return geminiResponse({
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [
            { functionCall: { name: "test_tool", args: { name: "cyberpunk-bg" } } },
          ],
        },
      },
    ],
  });
}

function geminiFetchCalls(): Array<{ url: string; body: Record<string, never> }> {
  return mockFetch.mock.calls
    .filter(([url]) => String(url).includes("generativelanguage.googleapis.com"))
    .map(([url, init]) => ({
      url: String(url),
      body: JSON.parse((init as { body: string }).body) as Record<string, never>,
    }));
}

// ─── Tests ─────────────────────────────────────────────────────

describe("geminiGenerationConfig — thinking/output partition", () => {
  it("partitions the agent loop's 4096 budget: thinking capped at 1024, visible output keeps 3072", () => {
    expect(geminiGenerationConfig({ temperature: 0.15, maxTokens: 4096 })).toEqual({
      temperature: 0.15,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 1024 },
    });
  });

  it("defaults match the previous attempt defaults (0.15 / 4096) plus the partition", () => {
    expect(geminiGenerationConfig({})).toEqual({
      temperature: 0.15,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 1024 },
    });
  });

  it("the thinking cap holds for larger budgets — escalation room goes to visible output", () => {
    expect(geminiGenerationConfig({ maxTokens: 8192 }).thinkingConfig.thinkingBudget).toBe(1024);
    expect(geminiGenerationConfig({ maxTokens: 16_384 }).thinkingConfig.thinkingBudget).toBe(1024);
  });

  it("the partition scales down proportionally for smaller budgets", () => {
    expect(geminiGenerationConfig({ maxTokens: 2048 }).thinkingConfig.thinkingBudget).toBe(512);
  });
});

describe("callLLMWithTools — Gemini token budget (incident regression)", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    _resetProviderHealthForTests();
    vi.unstubAllEnvs();
    clearProviderEnvs();
    _setGeminiModelFactory(null);
  });

  afterEach(() => {
    _resetProviderHealthForTests();
    vi.unstubAllEnvs();
    _setGeminiModelFactory(null);
  });

  it("the SDK seam receives the partitioned generationConfig", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    let capturedConfig: Record<string, unknown> | undefined;
    const model: GeminiModelLike = {
      generateContent: async () => ({
        response: { functionCalls: () => [], text: () => "ok" },
      }),
    };
    _setGeminiModelFactory((config) => {
      capturedConfig = config;
      return model;
    });

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      [TEST_TOOL],
      { maxTokens: 4096 },
    );

    expect(result.text).toBe("ok");
    expect(capturedConfig?.generationConfig).toEqual({
      temperature: 0.15,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 1024 },
    });
  });

  it("an empty MAX_TOKENS completion retries once with a doubled output budget and recovers the tool call", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    // First send: the incident shape. Second send (escalated): the tool call.
    mockFetch
      .mockResolvedValueOnce(maxTokensEmptyResponse())
      .mockResolvedValueOnce(toolCallResponse());

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Save this image." }],
      [TEST_TOOL],
      // The incident's exact call shape: agent-loop budget + vision routing.
      { maxTokens: 4096, requireVision: true },
    );

    expect(result.provider).toBe("gemini");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("test.tool");

    const calls = geminiFetchCalls();
    expect(calls).toHaveLength(2);
    // First attempt: partitioned 4096.
    expect(calls[0].body.generationConfig).toEqual({
      temperature: 0.15,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 1024 },
    });
    // Escalated retry: output doubled, thinking cap HELD — the entire
    // escalation is visible-output room, not more thinking.
    expect(calls[1].body.generationConfig).toEqual({
      temperature: 0.15,
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingBudget: 1024 },
    });
  });

  it.each(["initial", "after budget retry", "after tool-mode retry"])(
    "never returns parseable tool parts with a terminal MALFORMED_FUNCTION_CALL (%s)",
    async (stage) => {
      vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
      const malformedParts = geminiResponse({
        candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", content: { parts: [
          { functionCall: { name: "test_tool", args: { name: "do-not-dispatch" } } },
        ] } }],
      });
      if (stage === "after budget retry") mockFetch.mockResolvedValueOnce(maxTokensEmptyResponse());
      if (stage === "after tool-mode retry") mockFetch.mockResolvedValueOnce(geminiResponse({
        candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", content: { parts: [] } }],
      }));
      mockFetch.mockResolvedValue(malformedParts);

      const result = await callLLMWithTools("sys", [{ role: "user", content: "save image" }],
        [TEST_TOOL], { requireVision: true, toolChoice: "required", maxTokens: 4096 })
        .catch((error) => error);
      expect(result).toBeInstanceOf(AllRoutesFailedError);
      expect(result.failures.length).toBeGreaterThan(0);
      expect(result.failures.every((failure: { class: string; message: string }) =>
        failure.class === "tool_call_parse_failed" && failure.message.includes("MALFORMED_FUNCTION_CALL"))).toBe(true);
    },
  );

  it.each([1700, 740])("keeps Flash-Lite thinking legal when only a narrow model window is available (%s)", async (contextWindow) => {
    const lite = "gemini-2.5-flash-lite";
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    const find = modelRegistry.findModelRecord;
    const spy = vi.spyOn(modelRegistry, "findModelRecord").mockImplementation((provider, id) => {
      const record = find(provider, id);
      if (record && provider === "gemini" && id === lite) {
        return { ...record, capabilities: { ...record.capabilities, contextWindow } };
      }
      return record;
    });
    mockFetch.mockResolvedValue(toolCallResponse());
    const exclusions: Array<{ provider: string; reason: string }> = [];
    try {
      await callLLMWithTools("sys", [{ role: "user", content: "generate a base file" }],
        [TEST_TOOL], { model: lite, fileGenerationBudget: true, maxTokens: 4096,
          onRoutePlan: (plan) => exclusions.push(...plan.excluded) });
      const sent = geminiFetchCalls().filter((call) => call.url.includes(lite));
      if (contextWindow === 1700) {
        expect(sent).toHaveLength(1);
        const config = sent[0].body.generationConfig as { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number } };
        expect(config.maxOutputTokens).toBeLessThan(2048);
        expect(config.thinkingConfig.thinkingBudget).toBe(512);
        expect(config.maxOutputTokens - config.thinkingConfig.thinkingBudget).toBeGreaterThanOrEqual(256);
      } else {
        expect(sent).toHaveLength(0);
        expect(geminiFetchCalls()).toHaveLength(1);
        expect(exclusions).toContainEqual({ provider: "gemini", reason: `request_exceeds_model_context_window:${lite}` });
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("fails closed after one budget-adjusted MAX_TOKENS retry per model, with no identical replay", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockImplementation(async () => maxTokensEmptyResponse());

    const promise = callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Save this image." }],
      [TEST_TOOL],
      { maxTokens: 4096, requireVision: true },
    );

    try {
      await promise;
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      const e = err as AllRoutesFailedError;
      expect(e.failures.length).toBeGreaterThan(0);
      expect(e.failures.every((f) => f.class === "tool_call_parse_failed")).toBe(true);
      expect(e.failures.every((f) => f.message.includes("no tool calls dispatched"))).toBe(true);
    }

    // Every attempt body carried the partition — the failure is the
    // model's, not a missing-budget configuration.
    const calls = geminiFetchCalls();
    expect(calls.length).toBeGreaterThan(0);
    const budgetsByModelUrl = new Map<string, number[]>();
    for (const call of calls) {
      const cfg = call.body.generationConfig as { maxOutputTokens: number; thinkingConfig?: unknown };
      expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 1024 });
      const budgets = budgetsByModelUrl.get(call.url) ?? [];
      budgets.push(cfg.maxOutputTokens);
      budgetsByModelUrl.set(call.url, budgets);
    }
    for (const budgets of budgetsByModelUrl.values()) {
      expect(budgets).toEqual([4096, 8192]);
    }
  });
});
