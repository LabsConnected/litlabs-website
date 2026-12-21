// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";

/**
 * Chat-provider fixes for the 2026-12-20 21:57 ET production failure
 * (Railway deployment be48ec20, conversation 9fadd3c4), where a Studio
 * chat turn failed on EVERY free lane:
 *
 *   - Groq 413 "Request too large for model openai/gpt-oss-120b …
 *     service tier on_demand": this V1 stack (llm.ts) had NO request
 *     size guard at all — it sent the full conversation prompt + 2,048
 *     declared max_tokens blind, over the Groq free plan's 8,000
 *     tokens-per-minute per-request ceiling. (The V2 agent stack has
 *     guarded this since Nov 2026 via GROQ_REQUEST_TOKEN_CEILING.)
 *     Pinned here: the declared output is CLAMPED to fit, a prompt that
 *     cannot fit SKIPS the lane without a fetch, and a live 413 (an
 *     estimator miss) earns ONE in-call retry at the minimum output
 *     budget before failover.
 *   - Gemini 404 on gemini-2.5-flash: Google limits the 2.5 models to
 *     projects that actively used them in the past; this project's key
 *     gets 404 "no longer available to new users". The streaming
 *     stepdown only stepped down on 429, so one 404 killed the lane
 *     (and the provider-scoped cooldown then benched it for 15 min).
 *     Pinned here: a pre-output 404 steps down to the lite rung in the
 *     same call, streaming and non-streaming.
 *
 * Env is set BEFORE the dynamic import (llm.ts snapshots keys/models
 * at module load), mirroring llm-retries.test.ts. GEMINI_FALLBACK_MODEL
 * is pinned to the OLD production value (gemini-2.5-flash) on purpose:
 * it reproduces the deployed ladder so the 404 stepdown is exercised
 * exactly as configured in production.
 */

vi.mock("@/lib/metrics", () => ({ recordLLMCall: vi.fn() }));
vi.mock("@/lib/evals/braintrust", () => ({ logLLMCall: vi.fn() }));

const { geminiGenerateMock, geminiStreamMock, requestedModels } = vi.hoisted(
  () => ({
    geminiGenerateMock: vi.fn(),
    geminiStreamMock: vi.fn(),
    requestedModels: [] as string[],
  }),
);
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel(config: { model: string }) {
      requestedModels.push(config.model);
      return {
        generateContent: (...args: unknown[]) =>
          geminiGenerateMock(config.model, ...args),
        generateContentStream: (...args: unknown[]) =>
          geminiStreamMock(config.model, ...args),
      };
    }
  },
}));

vi.mock("@/lib/metering", () => ({
  emitLlmMetering: vi.fn(async () => ({ usageEventId: "evt" })),
  getMeteringContext: () => undefined,
}));
vi.mock("@/lib/spend-guards", () => ({
  checkRunawayGuards: vi.fn(async () => ({ allowed: true })),
  SpendGuardError: class SpendGuardError extends Error {},
}));

const PREV_ENV = {
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GEMINI_FALLBACK_MODEL: process.env.GEMINI_FALLBACK_MODEL,
  GEMINI_LITE_MODEL: process.env.GEMINI_LITE_MODEL,
};

beforeAll(() => {
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.GROQ_MODEL = "openai/gpt-oss-20b";
  // The deployed production ladder, reproduced: fallback pinned to the
  // now-closed 2.5 ID, lite rung on the serving alias.
  process.env.GEMINI_FALLBACK_MODEL = "gemini-2.5-flash";
  process.env.GEMINI_LITE_MODEL = "gemini-flash-lite-latest";
});

afterAll(() => {
  for (const [k, v] of Object.entries(PREV_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

afterEach(() => {
  geminiGenerateMock.mockReset();
  geminiStreamMock.mockReset();
  requestedModels.length = 0;
  vi.unstubAllGlobals();
});

const GROQ_OK_BODY = JSON.stringify({
  choices: [{ message: { content: "ok-reply" } }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

const GROQ_413_BODY = JSON.stringify({
  error: {
    message:
      "Request too large for model `openai/gpt-oss-120b` in organization `org_test` service tier `on_demand`",
  },
});

const err404 = () =>
  new Error(
    "[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent: [404 Not Found] This model models/gemini-2.5-flash is no longer available to new users.",
  );

function streamOf(chunks: string[]) {
  return {
    stream: (async function* () {
      for (const c of chunks) {
        yield { text: () => c, candidates: [{ finishReason: "STOP" }] };
      }
    })(),
  };
}

describe("Groq per-request ceiling guard (llm.ts)", () => {
  it("estimator: fits, clamps, and refuses with the documented math", async () => {
    const { groqMaxTokensForRequest, estimateGroqInputTokens } = await import("./llm");
    // Small prompt: the caller's budget passes through untouched.
    expect(groqMaxTokensForRequest("hi", undefined, 512)).toBe(512);
    // 20,000 chars → ceil(20000/4 × 1.2) = 6,000 estimated input tokens;
    // 8,000 ceiling − 6,000 = 2,000 of declared output fits.
    expect(estimateGroqInputTokens("x".repeat(20_000))).toBe(6_000);
    expect(groqMaxTokensForRequest("x".repeat(20_000), undefined, 2_048)).toBe(2_000);
    // 30,000 chars → 9,000 estimated input tokens: the prompt alone
    // exceeds the ceiling — no output budget can save this request.
    expect(groqMaxTokensForRequest("x".repeat(30_000), undefined, 2_048)).toBeNull();
  });

  it("honours GROQ_MODEL for the Groq default model (env parity with the V2 def)", async () => {
    const { llmHealth } = await import("./llm");
    expect(llmHealth().groq.model).toBe("openai/gpt-oss-20b");
  });

  it("clamps the declared max_tokens sent to Groq so prompt + output fit the ceiling", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(GROQ_OK_BODY, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { generateText } = await import("./llm");
    const res = await generateText("x".repeat(20_000), {
      task: "chat",
      provider: "groq",
      maxTokens: 2_048,
    });

    expect(res.provider).toBe("groq");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      max_tokens?: number;
    };
    // Uncamped this request was 6,000 + 2,048 > 8,000 — a guaranteed
    // 413. The wire request must carry the clamped 2,000.
    expect(body.max_tokens).toBe(2_000);
  });

  it("skips Groq without a fetch when the prompt alone cannot fit, and fails over honestly", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { generateText } = await import("./llm");
    await expect(
      generateText("x".repeat(30_000), {
        task: "chat",
        provider: "groq",
        maxTokens: 2_048,
      }),
    ).rejects.toThrow(/groq 413: Groq request skipped before sending/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("streamText skips Groq without a fetch for an oversized prompt", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await import("./llm");
    await expect(
      streamText("x".repeat(30_000), () => {}, {
        task: "chat",
        provider: "groq",
        maxTokens: 2_048,
      }),
    ).rejects.toThrow(/All LLM streaming providers failed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries once at the minimum output budget when Groq still answers 413", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(GROQ_413_BODY, { status: 413 }))
      .mockResolvedValueOnce(new Response(GROQ_OK_BODY, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { generateText } = await import("./llm");
    const res = await generateText("hi", {
      task: "chat",
      provider: "groq",
      maxTokens: 2_048,
    });

    expect(res.provider).toBe("groq");
    expect(res.text).toBe("ok-reply");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
      max_tokens?: number;
    };
    expect(retryBody.max_tokens).toBe(256);
  });
});

describe("Gemini 404 stepdown (llm.ts)", () => {
  it("streaming: a pre-output 404 on the pinned 2.5 model steps down to the lite alias in the same call", async () => {
    geminiStreamMock.mockImplementation((model: string) => {
      if (model === "gemini-2.5-flash") return Promise.reject(err404());
      return Promise.resolve(streamOf(["lite-", "reply"]));
    });

    const { streamText } = await import("./llm");
    const chunks: string[] = [];
    const res = await streamText("hi", (c) => chunks.push(c), {
      task: "chat",
      provider: "gemini",
      modelOverride: { gemini: "gemini-2.5-flash" },
    });

    expect(res.provider).toBe("gemini");
    expect(res.model).toBe("gemini-flash-lite-latest");
    expect(chunks.join("")).toBe("lite-reply");
    expect(requestedModels).toEqual([
      "gemini-2.5-flash",
      "gemini-flash-lite-latest",
    ]);
  });

  it("non-streaming: a 404 on the fallback-pinned 2.5 model steps down to the lite alias", async () => {
    const okResult = (text: string) => ({
      response: {
        text: () => text,
        usageMetadata: {
          promptTokenCount: 3,
          candidatesTokenCount: 2,
          totalTokenCount: 5,
        },
      },
    });
    geminiGenerateMock.mockImplementation((model: string) => {
      if (model === "gemini-2.5-flash") return Promise.reject(err404());
      return Promise.resolve(okResult("lite-ok"));
    });

    const { generateText } = await import("./llm");
    const res = await generateText("hi", {
      task: "chat",
      provider: "gemini",
      modelOverride: { gemini: "gemini-2.5-flash" },
    });

    expect(res.provider).toBe("gemini");
    expect(res.model).toBe("gemini-flash-lite-latest");
    expect(res.text).toBe("lite-ok");
    expect(requestedModels).toEqual([
      "gemini-2.5-flash",
      "gemini-flash-lite-latest",
    ]);
  });
});
