// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

/**
 * Provider remediation coverage (2026-12-20):
 *  - Groq 413: provider-specific token budget trims oversized context before
 *    the request, and a real 413 cools the lane instead of hammering it.
 *  - Gemini 404: model-scoped stepdown (flash → lite) without marking the
 *    whole provider unavailable; cooldown recovery retries after expiry.
 *  - Free-only failover: paid OpenAI is never called when the free lanes fail.
 */

vi.mock("@/lib/metrics", () => ({ recordLLMCall: vi.fn() }));
vi.mock("@/lib/evals/braintrust", () => ({ logLLMCall: vi.fn() }));
vi.mock("@/lib/metering", () => ({
  emitLlmMetering: vi.fn(async () => ({ usageEventId: "evt" })),
  getMeteringContext: () => undefined,
}));
vi.mock("@/lib/spend-guards", () => ({
  checkRunawayGuards: vi.fn(async () => ({ allowed: true })),
  SpendGuardError: class SpendGuardError extends Error {},
}));

const { geminiStreamMock, geminiGenerateMock, requestedModels } = vi.hoisted(
  () => ({
    geminiStreamMock: vi.fn(),
    geminiGenerateMock: vi.fn(),
    requestedModels: [] as string[],
  }),
);

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel(config: { model: string }) {
      requestedModels.push(config.model);
      return {
        generateContent: (...args: unknown[]) => geminiGenerateMock(config.model, ...args),
        generateContentStream: (...args: unknown[]) => geminiStreamMock(config.model, ...args),
      };
    }
  },
}));

const contentSse = (text: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );

const geminiStreamOf = (chunks: string[]) => ({
  stream: (async function* () {
    for (const c of chunks) {
      yield { text: () => c, candidates: [{ finishReason: "STOP" }] };
    }
  })(),
});

const gemini404 = () =>
  new Error(
    "[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse: [404 Not Found] models/gemini-2.5-flash is not found",
  );

let llm: typeof import("./llm");

beforeAll(async () => {
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.OPENROUTER_API_KEY = "test-or-key";
  process.env.OPENAI_API_KEY = "test-openai-key";
  llm = await import("./llm");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  geminiStreamMock.mockReset();
  geminiGenerateMock.mockReset();
  requestedModels.length = 0;
  llm.resetProviderHealthForTests();
});

describe("provider token budget + context trimming", () => {
  it("trims oversized Groq context to the provider request budget before sending", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => contentSse("short reply"));
    vi.stubGlobal("fetch", fetchMock);

    const hugeSystem = "SYSTEM INSTRUCTIONS\n" + "builder context ".repeat(6000);
    const hugePrompt = "earliest history\n" + "x".repeat(30_000) + "\nUser: what's up?";
    const result = await llm.streamText(hugePrompt, () => {}, {
      task: "chat",
      category: "free",
      preferFree: true,
      allowLittPaidProviders: false,
      maxTokens: 1024,
    }, hugeSystem);

    expect(result.provider).toBe("groq");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("api.groq.com");
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
      max_tokens: number;
    };
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    // Estimated input + reserved output fits inside the 6,000-token budget.
    expect(Math.ceil((system.length + user.length) / 4) + body.max_tokens).toBeLessThanOrEqual(6000);
    expect(system).toContain("SYSTEM INSTRUCTIONS");
    expect(system).toMatch(/groq system context trimmed to fit/);
    expect(user).toContain("User: what's up?");
    expect(user.length).toBeLessThan(hugePrompt.length);
    expect(body.max_tokens).toBeLessThanOrEqual(2048);
  });

  it("sends a small casual prompt within budget and untouched", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => contentSse("hey"));
    vi.stubGlobal("fetch", fetchMock);
    await llm.streamText("hey what's up", () => {}, {
      task: "chat", provider: "groq", maxTokens: 256,
    });
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }>; max_tokens: number };
    expect(body.messages[0].content).toBe("hey what's up");
    expect(body.max_tokens).toBe(256);
  });

  it("fitProviderPrompt enforces each provider's budget", () => {
    const groq = llm.fitProviderPrompt("groq", "x".repeat(40_000), "y".repeat(40_000), 2048);
    expect(groq.trimmedChars).toBeGreaterThan(0);
    expect(Math.ceil(((groq.systemPrompt ?? "").length + groq.prompt.length) / 4) + (groq.maxTokens ?? 0))
      .toBeLessThanOrEqual(groq.maxRequestTokens);
    const gemini = llm.fitProviderPrompt("gemini", "hello", "system", 2048);
    expect(gemini.trimmedChars).toBe(0);
    expect(gemini.maxRequestTokens).toBe(24_000);
  });
});

describe("free-provider failover with cooldown recovery", () => {
  it("fails over on Groq 413 to Gemini and skips the cooled lane, then recovers after cooldown", async () => {
    vi.stubEnv("LLM_PAYLOAD_TOO_LARGE_COOLDOWN_MS", "25");
    const groqCalls: number[] = [];
    let groqShouldSucceed = false;
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("api.groq.com")) {
        groqCalls.push(Date.now());
        if (!groqShouldSucceed) {
          return new Response(
            JSON.stringify({ error: { message: "Request too large for model openai/gpt-oss-120b" } }),
            { status: 413 },
          );
        }
        return contentSse("groq recovered");
      }
      return contentSse("openrouter");
    });
    vi.stubGlobal("fetch", fetchMock);
    geminiStreamMock.mockImplementation(() => Promise.resolve(geminiStreamOf(["gemini reply"])));

    const first = await llm.streamText("hi", () => {}, {
      task: "chat", category: "free", preferFree: true, allowLittPaidProviders: false,
    });
    expect(first.provider).toBe("gemini");
    expect(first.failover).toContain("groq");
    expect(groqCalls).toHaveLength(1);
    expect(llm.getProviderHealthSnapshot().groq?.cooldownUntil).toBeGreaterThan(Date.now());

    // Second request while cooling: Groq is skipped, Gemini answers.
    const second = await llm.streamText("hi again", () => {}, {
      task: "chat", category: "free", preferFree: true, allowLittPaidProviders: false,
    });
    expect(second.provider).toBe("gemini");
    expect(groqCalls).toHaveLength(1);

    // After the cooldown expires the lane is probed again and recovers.
    await new Promise((r) => setTimeout(r, 35));
    groqShouldSucceed = true;
    const third = await llm.streamText("hi third", () => {}, {
      task: "chat", category: "free", preferFree: true, allowLittPaidProviders: false,
    });
    expect(third.provider).toBe("groq");
    expect(groqCalls).toHaveLength(2);
    expect(llm.getProviderHealthSnapshot().groq?.cooldownUntil ?? 0).toBe(0);
  });

  it("steps Gemini from a 404 model to flash-lite and keeps the provider usable", async () => {
    vi.stubEnv("LLM_MODEL_NOT_FOUND_COOLDOWN_MS", "600000");
    geminiStreamMock.mockImplementation((model: string) => {
      if (model === "gemini-2.5-flash") return Promise.reject(gemini404());
      return Promise.resolve(geminiStreamOf(["lite reply"]));
    });
    vi.stubGlobal("fetch", vi.fn(async () => contentSse("openrouter")));

    const first = await llm.streamText("hi", () => {}, {
      task: "chat", provider: "gemini", allowLittPaidProviders: false,
    });
    expect(first.provider).toBe("gemini");
    expect(first.model).toBe("gemini-2.5-flash-lite");
    expect(requestedModels).toEqual(["gemini-2.5-flash", "gemini-2.5-flash-lite"]);
    expect(llm.getProviderHealthSnapshot()["gemini:gemini-2.5-flash"]?.lastStatus).toBe(404);
    expect(llm.getProviderHealthSnapshot().gemini?.cooldownUntil ?? 0).toBe(0);

    // Next request already remembers the model miss and goes straight to lite.
    requestedModels.length = 0;
    const second = await llm.streamText("hi again", () => {}, {
      task: "chat", provider: "gemini", allowLittPaidProviders: false,
    });
    expect(second.provider).toBe("gemini");
    expect(second.model).toBe("gemini-2.5-flash-lite");
    expect(requestedModels).toEqual(["gemini-2.5-flash-lite"]);
  });

  it("never falls back to paid OpenAI when all free lanes fail", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      urls.push(String(url));
      if (String(url).includes("api.groq.com")) return new Response("groq down", { status: 429 });
      if (String(url).includes("openrouter.ai")) return new Response("or down", { status: 429 });
      return contentSse("should not happen");
    }));
    geminiStreamMock.mockRejectedValue(new Error("[GoogleGenerativeAI Error]: [429 Too Many Requests] quota"));

    const err = await llm.streamText("hi", () => {}, {
      task: "chat", category: "free", preferFree: true, allowLittPaidProviders: false,
    }).catch((e) => e);
    expect(err.name).toBe("AllProvidersFailedError");
    expect(urls.join(" ")).not.toContain("api.openai.com");
    expect(err.failures.map((f: { provider: string }) => f.provider)).not.toContain("openai");
  });
});
