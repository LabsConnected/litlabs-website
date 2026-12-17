import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Tests for the provider-neutral Basic router in callLLMWithTools.
 *
 * The router plans eligible routes from the provider registry (cost policy,
 * capabilities, credentials, health) and fails over between independent
 * providers — OpenRouter is one branch, not the backbone.
 *
 * Failure contract under test:
 *   - provider-scope failures (401/402/provider-403/timeout/429/5xx/network)
 *     stop the WHOLE provider for this call — no more models behind the
 *     same account
 *   - model-scope failures (400/404/model-403) advance to the provider's
 *     next candidate model
 *   - every attempt shares the caller's absolute deadline
 *   - all-route exhaustion throws AllRoutesFailedError (truthful, sanitized)
 */

// Mock braintrust logging
vi.mock("@/lib/evals/braintrust", () => ({
  logLLMCall: vi.fn(),
}));

// Mock siteConfig
vi.mock("@/lib/siteConfig", () => ({
  SITE_URL: "https://test.example.com",
}));

// Mock fetch to simulate provider responses
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Ollama calls go through undici's own fetch (custom dispatchers are
// rejected by Node's bundled fetch) — route it through the same mock so
// dispatched calls stay interceptable and no real socket opens.
vi.mock("undici", async (importOriginal) => {
  const original = await importOriginal<typeof import("undici")>();
  return {
    ...original,
    fetch: (...args: Parameters<typeof original.fetch>) => mockFetch(...args),
  };
});

import {
  callLLMWithTools,
  buildAssistantToolCallMessage,
  buildToolResultMessage,
  AgentBudgetExhaustedError,
  AllRoutesFailedError,
  _setOllamaProbeForTests,
  _resetOllamaWarmForTests,
  type GeminiPart,
} from "./llm-tool-calling";
import {
  _resetProviderHealthForTests,
  getProviderHealth,
  isModelCoolingDown,
  planBasicRoutes,
  recordProviderFailure,
} from "./provider-registry";
import { _resetModelRegistryForTests } from "./model-registry";

// ─── Helpers ──────────────────────────────────────────────────────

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
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "VERCEL",
];

function clearProviderEnvs() {
  for (const key of PROVIDER_ENVS) vi.stubEnv(key, "");
  // Ollama is opt-in per test — never probed by default.
  vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
}

/** All fetch calls whose URL contains the given fragment. */
function callsTo(fragment: string) {
  return mockFetch.mock.calls.filter(([url]) => String(url).includes(fragment));
}

function lastBodyFor(fragment: string): Record<string, unknown> {
  const calls = callsTo(fragment);
  const init = calls[calls.length - 1][1] as { body: string };
  return JSON.parse(init.body);
}

function makeSuccessResponse(model: string, text: string, toolCalls: unknown[] = []) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model,
      choices: [
        {
          message: { content: text, tool_calls: toolCalls },
          finish_reason: "stop",
        },
      ],
    }),
    text: async () => "",
  };
}

function makeErrorResponse(status: number, message: string, headers?: Record<string, string>) {
  return {
    ok: false,
    status,
    headers: new Headers(headers),
    json: async () => ({}),
    text: async () => message,
  };
}

function makeGeminiSuccessResponse(text: string, functionCalls: { name: string; args: Record<string, unknown> }[] = []) {
  const parts: { text?: string; functionCall?: { name: string; args: Record<string, unknown> } }[] = [];
  for (const fc of functionCalls) parts.push({ functionCall: fc });
  if (text) parts.push({ text });
  return {
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts } }] }),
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

function makeGeminiRawResponse(parts: GeminiPart[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts } }] }),
    text: async () => "",
  };
}

/** GET /api/ps — which models Ollama currently holds in memory. */
function makeOllamaPsResponse(loadedNames: string[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ models: loadedNames.map((name) => ({ name, model: name })) }),
    text: async () => "",
  };
}

/** POST /api/generate warm load — model resident after this resolves. */
function makeOllamaWarmResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ response: "", done: true }),
    text: async () => '{"response":"","done":true}',
  };
}

const WRITE_TOOL = {
  id: "write_file",
  description: "Write a file",
  inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: [] },
};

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
});

// ─── Tests ────────────────────────────────────────────────────────

describe("callLLMWithTools — provider selection", () => {
  it("fails explicitly when Gemini billing, OpenRouter limits, and Cloudflare fail together", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "test-cf-token");
    mockFetch.mockImplementation(async (url: string) => {
      const endpoint = String(url);
      if (endpoint.includes("generativelanguage")) return makeGeminiErrorResponse(402, "billing unavailable");
      if (endpoint.includes("openrouter")) return makeErrorResponse(429, "rate limited", { "retry-after": "120" });
      if (endpoint.includes("cloudflare")) return makeErrorResponse(503, "upstream unavailable");
      throw new Error(`Unexpected provider endpoint: ${endpoint}`);
    });

    const failure = await callLLMWithTools(
      "Build a website",
      [{ role: "user", content: "Write index.html" }],
      [WRITE_TOOL],
      { toolChoice: "required", allowTransientPlanRetry: true },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AllRoutesFailedError);
    const failures = (failure as AllRoutesFailedError).failures;
    expect(failures.some((entry) => entry.provider === "gemini" && entry.class === "billing")).toBe(true);
    expect(failures.some((entry) => entry.provider === "openrouter" && entry.class === "rate_limited")).toBe(true);
    expect(failures.some((entry) => entry.provider === "cloudflare" && entry.class === "server_error")).toBe(true);
    expect(callsTo("generativelanguage")).toHaveLength(1);
    expect(callsTo("cloudflare")).toHaveLength(1);
  });

  it("sends required tool choice to Cloudflare and parses a structured file write", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "test-cf-token");
    vi.stubEnv("CLOUDFLARE_AI_MODEL", "@cf/mistralai/mistral-small-3.1-24b-instruct");
    mockFetch.mockResolvedValueOnce(makeSuccessResponse(
      "@cf/mistralai/mistral-small-3.1-24b-instruct",
      "",
      [{
        id: "write1234", type: "function",
        function: { name: "write_file", arguments: '{"path":"index.html","content":"updated"}' },
      }],
    ));

    const result = await callLLMWithTools(
      "Build a website",
      [{ role: "user", content: "Write index.html" }],
      [WRITE_TOOL], { toolChoice: "required" },
    );

    expect(result.provider).toBe("cloudflare");
    expect(result.toolCalls).toMatchObject([{ toolId: "write_file", inputs: { path: "index.html", content: "updated" } }]);
    expect(lastBodyFor("cloudflare").tool_choice).toBe("required");
  });
  it("uses Gemini direct first when its credential is present", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValueOnce(makeGeminiSuccessResponse("Hello from Gemini."));

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      [],
    );

    expect(result.text).toBe("Hello from Gemini.");
    expect(result.provider).toBe("gemini");
    expect(callsTo("generativelanguage")).toHaveLength(1);
    expect(callsTo("openrouter")).toHaveLength(0);
  });

  it("falls back from Gemini to OpenRouter free on a provider failure", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(500, "Internal error"))
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "OR free response."));

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      [],
    );

    expect(result.text).toBe("OR free response.");
    expect(result.provider).toBe("openrouter");
    // The Basic route uses only the free router/model list — never a paid slug.
    expect(lastBodyFor("openrouter").model).toMatch(/:free$|^openrouter\/free$/);
  });

  it("skips providers with missing credentials entirely", async () => {
    // Only Groq configured — Gemini/OR/Mistral must not be attempted at all.
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(makeSuccessResponse("llama-3.3-70b-versatile", "Groq says hi."));

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      [],
    );

    expect(result.provider).toBe("groq");
    expect(callsTo("generativelanguage")).toHaveLength(0);
    expect(callsTo("openrouter")).toHaveLength(0);
    expect(callsTo("groq")).toHaveLength(1);
  });

  it("never calls OpenRouter at all when no OpenRouter key exists", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValueOnce(makeGeminiSuccessResponse("Gemini only."));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
    expect(callsTo("openrouter")).toHaveLength(0);
  });
});

describe("callLLMWithTools — Gemini tool-choice mapping", () => {
  // Regression: attemptGemini silently dropped req.toolChoice — no
  // toolConfig.functionCallingConfig was ever sent, so a "required" first
  // step degraded to AUTO and gemini-2.5-flash could close the turn in
  // prose (first-turn toolCalls:[] on execution-required Studio runs).
  it("maps toolChoice 'required' to functionCallingConfig mode ANY", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValueOnce(
      makeGeminiSuccessResponse("", [{ name: "write_file", args: { path: "index.html" } }]),
    );

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "build it" }],
      [WRITE_TOOL],
      { toolChoice: "required" },
    );

    const body = lastBodyFor("generativelanguage");
    const toolConfig = body.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined;
    expect(toolConfig?.functionCallingConfig?.mode).toBe("ANY");
    expect(result.toolCalls).toHaveLength(1);
  });

  it("maps toolChoice 'none' to mode NONE and 'auto' to mode AUTO", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiSuccessResponse("no calls"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("auto reply"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL], { toolChoice: "none" });
    let body = lastBodyFor("generativelanguage");
    expect((body.toolConfig as { functionCallingConfig?: { mode?: string } })?.functionCallingConfig?.mode).toBe("NONE");

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL], { toolChoice: "auto" });
    body = lastBodyFor("generativelanguage");
    expect((body.toolConfig as { functionCallingConfig?: { mode?: string } })?.functionCallingConfig?.mode).toBe("AUTO");
  });

  it("omits toolConfig when toolChoice is unset or no tools are offered", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiSuccessResponse("plain"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("plain again"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(lastBodyFor("generativelanguage").toolConfig).toBeUndefined();

    // No tools offered → 'required' cannot be honored; nothing is claimed.
    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [], { toolChoice: "required" });
    const body = lastBodyFor("generativelanguage");
    expect(body.tools).toBeUndefined();
    expect(body.toolConfig).toBeUndefined();
  });

  // Regression: gemini-2.5-flash empty-completes with
  // finishReason=MALFORMED_FUNCTION_CALL on mode:ANY with large tool sets
  // (production 2026-11-02 — every build request). The retry must re-issue
  // once with mode:AUTO; a prose-only retry still fails over honestly.
  it("retries once with mode AUTO on MALFORMED_FUNCTION_CALL for required toolChoice", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
        }),
        text: async () => "",
      })
      .mockResolvedValueOnce(
        makeGeminiSuccessResponse("", [{ name: "write_file", args: { path: "index.html", content: "<h1>x</h1>" } }]),
      );

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "build it" }],
      [WRITE_TOOL],
      { toolChoice: "required" },
    );

    const geminiCalls = callsTo("generativelanguage");
    expect(geminiCalls).toHaveLength(2);
    const secondBody = JSON.parse((geminiCalls[1][1] as { body: string }).body);
    expect(
      (secondBody.toolConfig as { functionCallingConfig?: { mode?: string } })?.functionCallingConfig?.mode,
    ).toBe("AUTO");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.toolId).toBe("write_file");
  });

  it("does not retry on other empty-completions for required toolChoice", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }],
      }),
      text: async () => "",
    });

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "build it" }], [WRITE_TOOL], { toolChoice: "required" }),
    ).rejects.toThrow();
    // The AUTO retry is specific to MALFORMED_FUNCTION_CALL — a MAX_TOKENS
    // empty completion must fail over without any mode:AUTO re-issue.
    for (const call of callsTo("generativelanguage")) {
      const body = JSON.parse((call[1] as { body: string }).body);
      expect(
        (body.toolConfig as { functionCallingConfig?: { mode?: string } })?.functionCallingConfig?.mode,
      ).not.toBe("AUTO");
    }
  });
});

describe("V2 structured execution output limits", () => {
  const oneCall = { id: "finish-call", type: "function",
    function: { name: "write_file", arguments: '{"path":"index.html","content":"saved"}' } };

  it("rejects a native call even if its JSON parsed when the provider hit its output limit", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    const clipped = {
      ...makeSuccessResponse("clipped", ""),
      json: async () => ({ choices: [{ finish_reason: "length",
        message: { content: "", tool_calls: [oneCall] } }] }),
    };
    mockFetch.mockResolvedValueOnce(clipped)
      .mockResolvedValueOnce(makeSuccessResponse("fallback", "", [{ ...oneCall, id: "good-call" }]));
    const observed: Array<{ class: string }> = [];
    const transcript = [
      { role: "user" as const, content: "task for alpha" },
      buildAssistantToolCallMessage([{ toolCallId: "prior-read", toolId: "read_file", inputs: { path: "index.html" } }], ""),
      { role: "tool" as const, tool_call_id: "prior-read", content: "existing alpha file" },
    ];
    const result = await callLLMWithTools("binding alpha", transcript, [WRITE_TOOL],
      { onRouteAttempts: (attempts) => observed.push(...attempts) });
    expect(result.toolCalls.map((call) => call.toolCallId)).toEqual(["good-call"]);
    expect(observed.map((attempt) => attempt.class)).toEqual(["tool_call_parse_failed"]);
    const hits = callsTo("openrouter");
    expect(hits).toHaveLength(2);
    const firstBody = JSON.parse((hits[0][1] as { body: string }).body);
    expect(lastBodyFor("openrouter").messages).toEqual(firstBody.messages);
    expect(JSON.stringify(firstBody.messages)).toContain("existing alpha file");
  });

  it("fails over when a capped native write has JSON but no file contents", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    const filesWrite = { ...WRITE_TOOL, id: "files.write" };
    mockFetch.mockResolvedValueOnce({
      ...makeSuccessResponse("clipped", ""),
      json: async () => ({ usage: { completion_tokens: 8192 }, choices: [
        { finish_reason: "tool_calls", message: { content: "", tool_calls: [
          { ...oneCall, function: { name: "files_write", arguments: '{"path":"index.html"}' } },
        ] } },
      ] }),
    }).mockResolvedValueOnce(makeSuccessResponse("fallback", "", [
      { ...oneCall, id: "good-call", function: { ...oneCall.function, name: "files_write" } },
    ]));
    const result = await callLLMWithTools("sys", [{ role: "user", content: "build" }],
      [filesWrite], { maxTokens: 4096, fileGenerationBudget: true });
    expect(result.toolCalls).toMatchObject([{ toolCallId: "good-call", inputs: { content: "saved" } }]);
    const bodies = callsTo("openrouter").map((hit) => JSON.parse((hit[1] as { body: string }).body));
    expect(bodies.map((body) => body.max_tokens)).toEqual([8192, 4096]);
  });

  it("rejects an entire native batch when one call has malformed JSON", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValue(makeSuccessResponse("invalid", "", [
      oneCall, { ...oneCall, id: "broken-call", function: { name: "write_file", arguments: '{"path":' } },
    ]));
    const error = await callLLMWithTools("sys", [{ role: "user", content: "build" }], [WRITE_TOOL])
      .catch((err) => err);
    expect(error).toBeInstanceOf(AllRoutesFailedError);
    expect(error.failures.length).toBeGreaterThan(0);
    expect(error.failures.every((attempt: { class: string }) => attempt.class === "tool_call_parse_failed")).toBe(true);
  });

  // 2026-12-17: a malformed/incomplete recovered call (broken JSON, a
  // missing argument) is the model's own output-formatting mistake, the
  // same bounded-retry shape bad_response already gets — not evidence
  // the model can't do this at all. On the local-only lane this failure
  // class previously cooled the sole eligible model on its FIRST such
  // slip, guaranteeing the very next agent-loop step zero attemptable
  // routes (verified live, qualification attempt 10).
  it("retries a malformed tool call in place on the SAME model before failing over", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(makeSuccessResponse("llama-3.3-70b-versatile", "", [
        { ...oneCall, function: { name: "write_file", arguments: '{"path":' } },
      ]))
      .mockResolvedValueOnce(makeSuccessResponse("llama-3.3-70b-versatile", "", [
        { ...oneCall, id: "good-call" },
      ]));
    const result = await callLLMWithTools("sys", [{ role: "user", content: "build" }], [WRITE_TOOL]);
    expect(result.toolCalls.map((call) => call.toolCallId)).toEqual(["good-call"]);
    const hits = callsTo("groq");
    expect(hits).toHaveLength(2);
    // Same model both times — a fail-over to a DIFFERENT model would
    // defeat the point (the model never gets the clean second shot).
    const bodies = hits.map((hit) => JSON.parse((hit[1] as { body: string }).body));
    expect(bodies[0].model).toBe(bodies[1].model);
  });

  it("does not retry in place when the parse failure is output-limit/budget-exhausted (handled by its own escalation retry)", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    const filesWrite = { ...WRITE_TOOL, id: "files.write" };
    mockFetch.mockResolvedValueOnce({
      ...makeSuccessResponse("clipped", ""),
      json: async () => ({ usage: { completion_tokens: 8192 }, choices: [
        { finish_reason: "tool_calls", message: { content: "", tool_calls: [
          { ...oneCall, function: { name: "files_write", arguments: '{"path":"index.html"}' } },
        ] } },
      ] }),
    }).mockResolvedValueOnce(makeSuccessResponse("fallback", "", [
      { ...oneCall, id: "good-call", function: { ...oneCall.function, name: "files_write" } },
    ]));
    const result = await callLLMWithTools("sys", [{ role: "user", content: "build" }],
      [filesWrite], { maxTokens: 4096, fileGenerationBudget: true });
    expect(result.toolCalls).toMatchObject([{ toolCallId: "good-call" }]);
    // The existing escalate-then-reset retry already handles this
    // sub-case (max_tokens drops 8192 -> 4096) — confirming it still
    // runs unshadowed by the new in-place retry above.
    const bodies = callsTo("openrouter").map((hit) => JSON.parse((hit[1] as { body: string }).body));
    expect(bodies.map((body) => body.max_tokens)).toEqual([8192, 4096]);
  });

  // 2026-12-17: live qualification attempt 13 — the in-place retry above
  // used its one free attempt, that retry ALSO failed, and the generic
  // model-scope cooldown benched the sole local-only route before the
  // agent loop's own separate, already-bounded corrective-message retry
  // (isPureToolCallParseFailure, agent-loop-v2.ts) got a turn with a
  // fresh model call. This failure class must never cool the model down,
  // not just skip the in-place retry once.
  it("does not cool the model down even after the in-place retry itself fails", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    _resetProviderHealthForTests();
    mockFetch.mockResolvedValue(makeSuccessResponse("llama-3.3-70b-versatile", "", [
      { ...oneCall, function: { name: "write_file", arguments: '{"path":' } },
    ]));
    const error = await callLLMWithTools("sys", [{ role: "user", content: "build" }], [WRITE_TOOL])
      .catch((err) => err);
    expect(error).toBeInstanceOf(AllRoutesFailedError);
    expect(error.failures.every((attempt: { class: string }) => attempt.class === "tool_call_parse_failed")).toBe(true);
    // Every groq model this run tried — the route's default candidates,
    // not just one — must come out of it uncooled.
    for (const attempt of error.failures as Array<{ model: string }>) {
      expect(isModelCoolingDown("groq", attempt.model)).toBe(false);
    }
  });

  it("gives Gemini generation steps a larger budget, then retries a partial reply once with changed parameters", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValueOnce({
      ...makeGeminiRawResponse([]),
      json: async () => ({ candidates: [{ finishReason: "MAX_TOKENS",
        content: { parts: [{ functionCall: { name: "write_file", args: { path: "incomplete.html" } } }] } }] }),
    }).mockResolvedValueOnce(makeGeminiSuccessResponse("", [
      { name: "write_file", args: { path: "index.html", content: "complete" } },
    ]));
    const result = await callLLMWithTools("sys", [{ role: "user", content: "build" }], [WRITE_TOOL],
      { maxTokens: 4096, fileGenerationBudget: true });
    expect(result.toolCalls).toMatchObject([{ inputs: { path: "index.html", content: "complete" } }]);
    const bodies = callsTo("generativelanguage").map((hit) =>
      JSON.parse((hit[1] as { body: string }).body));
    expect(bodies.map((b) => b.generationConfig.maxOutputTokens)).toEqual([8192, 16384]);
    expect(bodies.map((b) => b.generationConfig.thinkingConfig.thinkingBudget)).toEqual([1024, 1024]);
    expect(JSON.stringify(bodies[0].systemInstruction)).toContain("small exact patches");
  });
});

describe("callLLMWithTools — pseudo-tool text is never executable", () => {
  it("keeps inline function-looking text as text and produces no tool call", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        '##[1/1] inspect_project_files(project_id="project-1")',
      ),
    );

    const result = await callLLMWithTools("system", [{ role: "user", content: "inspect the project" }], [WRITE_TOOL]);

    expect(result.text).toContain("inspect_project_files");
    expect(result.toolCalls).toHaveLength(0);
  });
});

describe("callLLMWithTools — in-text tool_call markup never leaks", () => {
  it("recovers a fenced ```tool_call block naming a declared tool into a canonical call", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'Let me write that file.\n```tool_call\n{"tool":"write_file","inputs":{"path":"index.html"}}\n```',
      ),
    );

    // Safely-parseable invocation markup is normalized into the canonical
    // toolCalls array — executed through the same gateway as a native
    // structured call — and the raw markup is removed from the text.
    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.toolCalls[0].inputs).toEqual({ path: "index.html" });
    expect(result.text).toBe("Let me write that file.");
    expect(result.text).not.toContain("tool_call");
    expect(callsTo("groq").length).toBe(1);
  });

  it("recovers <tool_call> XML markup carrying call JSON", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'Done.\n<tool_call>{"name":"write_file","arguments":{"path":"a.txt"}}</tool_call>',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.toolCalls[0].inputs).toEqual({ path: "a.txt" });
    expect(result.text).toBe("Done.");
    expect(callsTo("groq").length).toBe(1);
  });

  it("fails over on antml-style <tool_call>name <arg_key>/<arg_value> markup", async () => {
    // The exact shape observed leaking into a production transcript:
    //   <tool_call>terminal <arg_key>command</arg_key> <arg_value>find …</arg_value></tool_call>
    // Arg structure alone marks invocation intent even when the tool name
    // is not declared — model-scope failure, sibling model recovers.
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse(
          "llama-3.3-70b-versatile",
          'Let me locate the file first. <tool_call>terminal <arg_key>command</arg_key> <arg_value>find /workspace -name "index.html"</arg_value></tool_call>',
        ),
      )
      .mockResolvedValueOnce(makeSuccessResponse("llama-3.1-8b-instant", "Located the file."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.text).toBe("Located the file.");
    expect(result.toolCalls).toHaveLength(0);
    expect(callsTo("groq").length).toBe(2);
  });

  it("strips an orphan </tool_call> close tag and stray arg tags", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'Value found: <arg_value>f79fae8d</arg_value></tool_call> — done.',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.text).not.toContain("arg_value");
    expect(result.text).not.toContain("tool_call");
    expect(result.text).toContain("Value found:");
    expect(result.text).toContain("done");
  });

  it("strips an unclosed trailing tool_call fence", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'Working on it.\n```tool_call\n{"tool":"write_file","inputs":',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.text).toBe("Working on it.");
    expect(result.toolCalls).toHaveLength(0);
  });

  it("strips a bare JSON tool object left mid-prose", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'Here you go {"tool": "write_file", "inputs": {"path": "x"}} — all set.',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.text).not.toContain('"tool"');
    expect(result.text).toContain("Here you go");
    expect(result.text).toContain("all set");
    expect(result.toolCalls).toHaveLength(0);
  });

  it("a completion that is only tool-call markup recovers into the canonical call", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        '```tool_call\n{"tool":"write_file","inputs":{"path":"a.txt"}}\n```',
      ),
    );

    // A markup-only completion that normalizes cleanly produces the call —
    // no failover, no leaked markup, no fake prose.
    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.text).toBe("");
  });

  it("leaves ordinary prose containing JSON untouched", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "llama-3.3-70b-versatile",
        'The object looks like {"name": "Alice", "age": 3} in the data file.',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.text).toBe('The object looks like {"name": "Alice", "age": 3} in the data file.');
    expect(result.toolCalls).toHaveLength(0);
  });
});

describe("callLLMWithTools — failure classification and failover", () => {
  it("402 on OpenRouter disables the provider — no second OR model is attempted", async () => {
    // This is the golden-run-34720866763 regression: an account-level 402
    // must NOT fan out across five more OpenRouter models.
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(500, "groq down"))
      .mockResolvedValueOnce(makeErrorResponse(402, "Insufficient credits"));

    await expect(callLLMWithTools("You are LiTT.", [{ role: "user", content: "Hello" }], [])).rejects.toThrow(AllRoutesFailedError);
    // Exactly ONE OpenRouter call — provider stopped at account level.
    expect(callsTo("openrouter")).toHaveLength(1);
    expect(getProviderHealth("openrouter").state).toBe("disabled");
  });

  it("401 marks the credential invalid and moves to another provider", async () => {
    // Groq is the first free lane now: its 401 disables Groq and the
    // chain moves on to Gemini.
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GROQ_API_KEY", "bad-groq-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(401, "Invalid API key"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("Gemini took over."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.provider).toBe("gemini");
    expect(callsTo("api.groq.com")).toHaveLength(1);
    expect(getProviderHealth("groq").state).toBe("disabled");
  });

  it("provider-level 403 disables the provider; model-level 403 tries the next model", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.stubEnv("MISTRAL_API_KEY", "test-mistral-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(403, "This model is not allowed"))
      .mockResolvedValueOnce(makeSuccessResponse("meta-llama/llama-3.3-70b-instruct:free", "Second OR model."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    // Model-scoped 403 → second OR model attempted and succeeded.
    expect(result.provider).toBe("openrouter");
    expect(callsTo("openrouter")).toHaveLength(2);
    expect(getProviderHealth("openrouter").state).toBe("healthy");
  });

  it("429 applies a cooldown and routes around without sleeping", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("MISTRAL_API_KEY", "test-mistral-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limited", { "retry-after": "30" }))
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limited", { "retry-after": "30" }))
      .mockResolvedValueOnce(makeSuccessResponse("mistral-small-latest", "Mistral handled it."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.provider).toBe("mistral");
    const health = getProviderHealth("groq");
    expect(health.state).toBe("cooldown");
    expect(health.cooldownUntil).toBeGreaterThan(Date.now() + 25_000);
    // Both Groq models were tried (per-model limits don't poison siblings),
    // then the provider stopped — no third call.
    expect(callsTo("groq")).toHaveLength(2);
  });

  it("a per-model 429 fails over to the provider's next candidate model", async () => {
    // OpenRouter :free limits are per-model — a 429 on nemotron must not
    // poison the other five free candidates behind the same key.
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limit exceeded: free-models-per-day"))
      .mockResolvedValueOnce(makeSuccessResponse("nvidia/nemotron-3-super-120b-a12b:free", "Second OR model handled it."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.provider).toBe("openrouter");
    expect(callsTo("openrouter")).toHaveLength(2);
    // The successful sibling clears the provider cooldown.
    expect(getProviderHealth("openrouter").state).toBe("healthy");
  });

  it("a rate-limited model is cooled individually so the next call skips it", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      // Call 1: first model 429s, second succeeds.
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limit exceeded"))
      .mockResolvedValueOnce(makeSuccessResponse("nvidia/nemotron-3-super-120b-a12b:free", "one"))
      // Call 2: the cooled first model is skipped — second model serves again.
      .mockResolvedValueOnce(makeSuccessResponse("nvidia/nemotron-3-super-120b-a12b:free", "two"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
    const second = await callLLMWithTools("sys", [{ role: "user", content: "hi again" }], []);

    expect(second.provider).toBe("openrouter");
    // 2 calls in run 1 (429 + success) + 1 call in run 2 (first model
    // skipped via model cooldown — NOT retried into the same limit).
    expect(callsTo("openrouter")).toHaveLength(3);
  });

  it("a cooled-down provider is skipped entirely on the next call", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("MISTRAL_API_KEY", "test-mistral-key");
    mockFetch
      // Both Groq candidates 429 (account-level limit) → provider cooldown.
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limited", { "retry-after": "30" }))
      .mockResolvedValueOnce(makeErrorResponse(429, "Rate limited", { "retry-after": "30" }))
      .mockResolvedValueOnce(makeSuccessResponse("mistral-small-latest", "one"))
      .mockResolvedValueOnce(makeSuccessResponse("mistral-small-latest", "two"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
    const second = await callLLMWithTools("sys", [{ role: "user", content: "hi again" }], []);

    expect(second.provider).toBe("mistral");
    // Still only the two first-call Groq attempts — cooldown persisted.
    expect(callsTo("groq")).toHaveLength(2);
  });

  it("concurrent requests share the provider cooldown — a later call never re-probes the failed provider", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("MISTRAL_API_KEY", "test-mistral-key");
    // Implementation-based mock: fetch order interleaves nondeterministically
    // across the two concurrent calls, so route by URL, not call sequence.
    mockFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes("groq")) {
        return makeErrorResponse(429, "Rate limited", { "retry-after": "30" });
      }
      return makeSuccessResponse("mistral-small-latest", "ok");
    });

    const [r1, r2] = await Promise.all([
      callLLMWithTools("sys", [{ role: "user", content: "one" }], []),
      callLLMWithTools("sys", [{ role: "user", content: "two" }], []),
    ]);
    expect(r1.provider).toBe("mistral");
    expect(r2.provider).toBe("mistral");

    // Both concurrent calls recorded groq failures; the provider is now in
    // cooldown, so the next call must not spend a single fetch on it.
    const groqAttempts = callsTo("groq").length;
    expect(groqAttempts).toBeGreaterThan(0);
    const third = await callLLMWithTools("sys", [{ role: "user", content: "three" }], []);
    expect(third.provider).toBe("mistral");
    expect(callsTo("groq")).toHaveLength(groqAttempts);
  });

  it("waits out a short all-route cooldown instead of failing the call", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    // The golden-run follow-up shape: the only credentialed route is inside
    // a transient 429 cooldown left over from the build seconds earlier.
    recordProviderFailure("groq", {
      class: "rate_limited",
      scope: "provider",
      retryAfterMs: 400,
      message: "rate limited",
    });
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse("llama-3.3-70b-versatile", "after cooldown"),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.provider).toBe("groq");
    expect(result.text).toBe("after cooldown");
    expect(callsTo("groq")).toHaveLength(1);
  });

  it("still fails fast when the only route's cooldown exceeds the wait ceiling", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    // Provider-stated daily-quota waits (hours) must not hold a run open.
    recordProviderFailure("groq", {
      class: "rate_limited",
      scope: "provider",
      retryAfterMs: 24 * 60 * 60_000,
      message: "daily quota exhausted",
    });

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], []),
    ).rejects.toThrow(AllRoutesFailedError);
    expect(callsTo("groq")).toHaveLength(0);
  });

  it("a hanging provider attempt times out and the next provider continues", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GEMINI_TIMEOUT_MS", "30000");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockImplementationOnce(() => new Promise(() => {})) // Gemini hangs
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "OR picked it up."));

    vi.useFakeTimers();
    try {
      const promise = callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      await vi.advanceTimersByTimeAsync(30_000 + 1);
      const result = await promise;

      expect(result.provider).toBe("openrouter");
      expect(callsTo("generativelanguage")).toHaveLength(1);
      expect(getProviderHealth("gemini").state).toBe("degraded");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a thrown network error falls through to the next provider", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockRejectedValueOnce(new Error("fetch failed: connection refused"))
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "Network fallback."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
    expect(result.text).toBe("Network fallback.");
  });

  it("a provider-scope failure never retries more models behind the same provider", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "Server error"));

    await expect(callLLMWithTools("sys", [{ role: "user", content: "hi" }], []))
      .rejects.toThrow(AllRoutesFailedError);
    // One OR attempt only — a 500 is provider-scope.
    expect(callsTo("openrouter")).toHaveLength(1);
  });
});

describe("callLLMWithTools — canonical model routing", () => {
  it("a 404 on the primary model is model_unavailable: the next model in the same provider is attempted", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(404, "model not found"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("Gemini fallback model answered."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.text).toBe("Gemini fallback model answered.");
    expect(result.provider).toBe("gemini");
    // A 404 is model-scope: the provider is NOT disabled, its next candidate
    // model is tried (gemini-flash-latest → gemini-2.5-flash).
    const geminiCalls = callsTo("generativelanguage");
    expect(geminiCalls).toHaveLength(2);
    expect(String(geminiCalls[0][0])).toContain("gemini-flash-latest");
    expect(String(geminiCalls[1][0])).toContain("gemini-2.5-flash");
    expect(callsTo("openrouter")).toHaveLength(0);
  });

  it("a 503 from the primary provider is server_error: the next provider is tried", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(503, "Service unavailable"))
      .mockResolvedValueOnce(makeSuccessResponse("qwen/qwen3.8-27b:free", "OR fallback response."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);

    expect(result.text).toBe("OR fallback response.");
    expect(result.provider).toBe("openrouter");
    // A 503 is provider-scope: no second model behind Gemini, the router
    // moves straight on to OpenRouter.
    expect(callsTo("generativelanguage")).toHaveLength(1);
    expect(callsTo("openrouter")).toHaveLength(1);
  });

  it("terminates when all routes fail — exactly one attempt per provider on provider-scope failures", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "down"));

    const plan = planBasicRoutes({ tools: false, coding: false, vision: false }, {});

    try {
      await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      // Bounded: a 500 is provider-scope, so each provider is attempted
      // exactly once — the loop cannot spin.
      expect(mockFetch.mock.calls.length).toBe(plan.providers.length);
      const e = err as AllRoutesFailedError;
      expect(e.failures).toHaveLength(plan.providers.length);
      expect(e.failures.every((f) => f.class === "server_error")).toBe(true);
      expect(e.userMessage).toMatch(/free/i);
    }
  });

  it("model-scope failures try each model exactly once — total attempts bounded by the plan", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    // 404 is model-scope: every candidate model is tried once, then the
    // chain terminates — no retries, no loops.
    mockFetch.mockResolvedValue(makeErrorResponse(404, "model not found"));

    const plan = planBasicRoutes({ tools: false, coding: false, vision: false }, {});
    const plannedAttempts = plan.providers.reduce((n, p) => n + p.models.length, 0);
    expect(plannedAttempts).toBeGreaterThan(1);

    try {
      await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      // Every planned model attempted exactly once — the attempt count is
      // bounded by the route plan, never by an unbounded retry loop.
      expect(mockFetch.mock.calls.length).toBe(plannedAttempts);
      const e = err as AllRoutesFailedError;
      expect(e.failures).toHaveLength(plannedAttempts);
      expect(e.failures.every((f) => f.class === "model_unavailable")).toBe(true);
      expect(e.userMessage).toMatch(/free/i);
    }
  });
});

describe("callLLMWithTools — empty provider payloads", () => {
  it("a well-formed empty completion is a bad_response model failure that fails over", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      // All three Gemini ladder models return candidates with no text and
      // no calls. Each gets its single bounded bad_response retry before
      // failover.
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeGeminiRawResponse([]))
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "Recovered."));

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
    );

    expect(result.text).toBe("Recovered.");
    expect(result.provider).toBe("openrouter");
    expect(callsTo("generativelanguage")).toHaveLength(6);
  });

  it("an OpenAI-compatible empty completion (no content, no tool_calls) advances to the next model", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", ""))
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "Second model answered."));

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
    );

    expect(result.text).toBe("Second model answered.");
    expect(callsTo("openrouter")).toHaveLength(2);
  });

  it("when every route returns empty payloads the call throws AllRoutesFailedError classified bad_response", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    // Groq has two candidate models — both return empty completions.
    mockFetch.mockResolvedValue(makeSuccessResponse("openai/gpt-oss-120b", ""));

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
    ).catch((e) => e);

    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect(err.failures.length).toBeGreaterThan(0);
    expect(err.failures.every((f: { class: string }) => f.class === "bad_response")).toBe(true);
    expect(err.userMessage).toMatch(/free: \w+/i);
    // Nothing reported success — no fake text.
    expect(err.failures.every((f: { message: string }) => /empty completion/.test(f.message))).toBe(true);
  });
});

// Production evidence: a model answered with literal
//   <tool_call>terminal<arg_key>command</arg_key>…</tool_call>
// which was persisted as assistant prose while the run reported
// `completed` — no tool executed.
const PRODUCTION_MARKUP =
  "I need to read the current `index.html` to find the exact `</title>` line. Let me inspect the file first.\n" +
  "<tool_call>terminal\n<arg_key>command</arg_key>\n<arg_value>cat -n index.html</arg_value>" +
  "<arg_key>project_id</arg_key>\n<arg_value>f79fae8d-62f5-405d-b933-3d49a58acc61</arg_value>\n</tool_call>";

describe("callLLMWithTools — text-format tool-call markup (P0-B)", () => {
  it("fails over to a sibling model when the first model emits <tool_call> markup", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    // First OpenRouter model returns text-format markup; the sibling model
    // returns a proper structured tool call.
    mockFetch
      .mockResolvedValueOnce(makeSuccessResponse("m1", PRODUCTION_MARKUP))
      .mockResolvedValueOnce(
        makeSuccessResponse("m2", "", [
          { id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"x"}' } },
        ]),
      );

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "read the file" }],
      [WRITE_TOOL],
    );

    // The structured call from the SECOND model wins — markup never
    // becomes the response text.
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.text).not.toContain("<tool_call>");
    expect(callsTo("openrouter").length).toBe(2);
  });

  it("throws AllRoutesFailedError classified tool_call_parse_failed when every route emits markup", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValue(makeSuccessResponse("any", PRODUCTION_MARKUP));

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [WRITE_TOOL],
    ).catch((e) => e);

    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect(err.failures.length).toBeGreaterThan(0);
    expect(err.failures.every((f: { class: string }) => f.class === "tool_call_parse_failed")).toBe(true);
    // No tool executed and no markup was returned as text — the error is
    // the truthful terminal state, not a fake completion.
    expect(err.userMessage).toMatch(/free: \w+/i);
  });

  it("classifies markup on the Gemini adapter the same way", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValue(makeGeminiSuccessResponse(PRODUCTION_MARKUP));

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [WRITE_TOOL],
    ).catch((e) => e);

    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect(err.failures[0].class).toBe("tool_call_parse_failed");
  });

  it("does not fail over on prose that merely quotes tool markup", async () => {
    // Quoted markup without invocation intent is not a protocol failure —
    // the response returns normally (the hygiene stripper still removes
    // the markup itself so it never reaches the transcript verbatim).
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValue(
      makeSuccessResponse(
        "any",
        "Models sometimes emit `<tool_call>example</tool_call>` instead of structured calls — yours is fine.",
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.toolCalls).toHaveLength(0);
    expect(result.text).toContain("yours is fine");
    expect(callsTo("groq").length).toBe(1); // no failover — single call
  });
});

describe("callLLMWithTools — intent-free envelope markup (P0-C)", () => {
  // Production 2026-09-16: after an approval resume, the model emitted
  // prose wrapped around an intent-free <dots_function_call> envelope
  // (`<dots_function_call>find ./src -type d</dots_function_call>`) — no
  // tool id, no arg structure, so the intent detector stays silent. The
  // old behavior accepted that as a final answer with zero tool calls:
  // the run "completed", the launch flow burned its one reprompt on the
  // same dead end, and the user got TOOL_EXECUTION_UNAVAILABLE. The
  // envelope is still a text-format tool attempt — it must fail over,
  // never become a zero-call final answer.
  const JUNK_ENVELOPE =
    "I'll create the directory structure now.\n" +
    "<dots_function_call>find ./src -type d</dots_function_call>\n" +
    "Let me verify it was created.";

  it("fails over when a model emits an intent-free <dots_function_call> envelope amid prose", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    // First OpenRouter model emits the junk envelope; the sibling model
    // returns a proper structured tool call.
    mockFetch
      .mockResolvedValueOnce(makeSuccessResponse("m1", JUNK_ENVELOPE))
      .mockResolvedValueOnce(
        makeSuccessResponse("m2", "", [
          { id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"x"}' } },
        ]),
      );

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "create the directory" }],
      [WRITE_TOOL],
    );

    // The structured call from the SECOND model wins — the junk envelope
    // never becomes a zero-tool-call final answer.
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.text).not.toContain("dots_function_call");
    expect(callsTo("openrouter").length).toBe(2);
  });

  it("throws AllRoutesFailedError classified tool_call_parse_failed when every route emits intent-free envelopes", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValue(makeSuccessResponse("any", JUNK_ENVELOPE));

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [WRITE_TOOL],
    ).catch((e) => e);

    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect(err.failures.length).toBeGreaterThan(0);
    expect(err.failures.every((f: { class: string }) => f.class === "tool_call_parse_failed")).toBe(true);
    // The error is the truthful terminal state — not a fake completion
    // with "nothing was executed".
    expect(err.userMessage).toMatch(/free: \w+/i);
  });

  it("does not fail over when native structured calls accompany an intent-free envelope", async () => {
    // A healthy response that happens to contain envelope-shaped text
    // alongside real tool calls still executes — only the zero-call case
    // is a protocol failure.
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "m1",
        "Working on it.\n<dots_function_call>find ./src</dots_function_call>",
        [
          { id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"x"}' } },
        ],
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.text).not.toContain("dots_function_call");
    expect(callsTo("groq").length).toBe(1); // no failover — single call
  });
});

describe("callLLMWithTools — canonical text-call recovery (P0-B)", () => {
  // A toolset that includes terminal.execute so the production payload's
  // bare `terminal` name resolves to a real registered tool.
  const TERMINAL_TOOL = {
    id: "terminal.execute",
    description: "Execute a terminal command",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, projectId: { type: "string" } },
      required: ["command", "projectId"],
    },
  };
  const STRICT_WRITE = {
    id: "files.write",
    description: "Write a file",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" }, path: { type: "string" }, content: { type: "string" } },
      required: ["projectId", "path", "content"],
    },
  };

  it("recovers the exact production <tool_call> antml payload into terminal.execute", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(makeSuccessResponse("m1", PRODUCTION_MARKUP));

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "read the file" }],
      [TERMINAL_TOOL],
    );

    // `terminal` resolves to terminal.execute; `project_id` normalizes to
    // the declared `projectId`; the markup is gone from the text and the
    // call enters the canonical toolCalls array for gateway execution.
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("terminal.execute");
    expect(result.toolCalls[0].inputs).toEqual({
      command: "cat -n index.html",
      projectId: "f79fae8d-62f5-405d-b933-3d49a58acc61",
    });
    expect(result.text).not.toContain("<tool_call>");
    expect(result.text).not.toContain("arg_key");
    expect(result.text).toContain("Let me inspect the file first.");
    expect(result.finishReason).toBe("tool_calls");
    expect(callsTo("groq").length).toBe(1); // no failover — recovered in place
  });

  it("recovers <invoke name>…<parameter> envelopes", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "m1",
        'Writing it now. <invoke name="files.write"><parameter name="projectId">p1</parameter><parameter name="path">a.txt</parameter><parameter name="content">hello</parameter></invoke>',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("files.write");
    expect(result.toolCalls[0].inputs).toEqual({ projectId: "p1", path: "a.txt", content: "hello" });
    expect(result.text).toBe("Writing it now.");
  });

  it("recovers <dots_function_call> envelopes", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "m1",
        '<dots_function_call>{"name":"terminal.execute","arguments":{"command":"ls","projectId":"p1"}}</dots_function_call>',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [TERMINAL_TOOL]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("terminal.execute");
    expect(result.toolCalls[0].inputs.command).toBe("ls");
  });

  it("recovers a bare JSON envelope as the whole completion", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse("m1", '{"tool":"files.write","inputs":{"projectId":"p1","path":"b.txt","content":"x"}}'),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("files.write");
    expect(result.text).toBe("");
  });

  it("a native call plus an identical text duplicate executes exactly once", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "m1",
        '```tool_call\n{"tool":"files.write","inputs":{"projectId":"p1","path":"a.txt","content":"x"}}\n```',
        [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "files.write",
              arguments: '{"projectId":"p1","path":"a.txt","content":"x"}',
            },
          },
        ],
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.text).not.toContain("tool_call");
  });

  it("repeated identical text calls collapse to one execution", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse(
        "m1",
        '<tool_call>{"name":"files.write","arguments":{"projectId":"p1","path":"a.txt","content":"x"}}</tool_call>\n' +
          '<tool_call>{"name":"files.write","arguments":{"projectId":"p1","path":"a.txt","content":"x"}}</tool_call>',
      ),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.toolCalls).toHaveLength(1);
  });

  it("fails over on a ```tool_call fence whose JSON is malformed", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse("m1", '```tool_call\n{"tool":"files.write","inputs":{"path":\n```'),
      )
      .mockResolvedValueOnce(makeSuccessResponse("m2", "Clean answer."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.text).toBe("Clean answer.");
    expect(result.toolCalls).toHaveLength(0);
    expect(callsTo("groq").length).toBe(2);
  });

  it("fails over on a truncated envelope", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse("m1", 'Reading it. <tool_call>files.read\n<arg_key>path</arg_key>'),
      )
      .mockResolvedValueOnce(makeSuccessResponse("m2", "Read it directly."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.text).toBe("Read it directly.");
    expect(result.toolCalls).toHaveLength(0);
    expect(callsTo("groq").length).toBe(2);
  });

  it("fails over on an envelope naming an unregistered tool", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse("m1", '<tool_call>{"name":"system.wipe","arguments":{"target":"all"}}</tool_call>'),
      )
      .mockResolvedValueOnce(makeSuccessResponse("m2", "Cannot do that."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.text).toBe("Cannot do that.");
    expect(result.toolCalls).toHaveLength(0);
    expect(callsTo("groq").length).toBe(2);
  });

  it("fails over when a recovered call is missing required arguments", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse("m1", '<tool_call>{"name":"files.write","arguments":{"projectId":"p1","path":"a.txt"}}</tool_call>'),
      )
      .mockResolvedValueOnce(makeSuccessResponse("m2", "Need more detail."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    // `content` is required — the partial call never executes.
    expect(result.text).toBe("Need more detail.");
    expect(result.toolCalls).toHaveLength(0);
  });

  it("fails over when a recovered argument is an unresolved template", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch
      .mockResolvedValueOnce(
        makeSuccessResponse(
          "m1",
          '<tool_call>{"name":"files.write","arguments":{"projectId":"p1","path":"<path>","content":"x"}}</tool_call>',
        ),
      )
      .mockResolvedValueOnce(makeSuccessResponse("m2", "Used a real path instead."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.text).toBe("Used a real path instead.");
    expect(result.toolCalls).toHaveLength(0);
  });

  it("leaves ordinary non-tool JSON untouched", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse("m1", '{"name": "Alice", "age": 3}'),
    );

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [STRICT_WRITE]);

    expect(result.text).toBe('{"name": "Alice", "age": 3}');
    expect(result.toolCalls).toHaveLength(0);
  });
});

describe("callLLMWithTools — deadline and abort", () => {
  it("does not start any provider call when the shared deadline is already exhausted", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValue(makeGeminiSuccessResponse("Never used."));

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], [], { deadlineMs: Date.now() - 1 }),
    ).rejects.toThrow(AgentBudgetExhaustedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("the whole chain shares one absolute deadline — a short budget stops it early", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GEMINI_TIMEOUT_MS", "30000");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockImplementation(() => new Promise(() => {})); // every call hangs

    vi.useFakeTimers();
    try {
      const promise = callLLMWithTools(
        "sys",
        [{ role: "user", content: "hi" }],
        [],
        { deadlineMs: Date.now() + 5_000 },
      );
      const assertion = expect(promise).rejects.toThrow(AgentBudgetExhaustedError);
      await vi.runAllTimersAsync();
      await assertion;
      // Only the first attempt ran — the budget died before any fallback.
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects immediately when the upstream signal is already aborted", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    const controller = new AbortController();
    controller.abort();

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], [], { signal: controller.signal }),
    ).rejects.toThrow(/aborted by upstream/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("an upstream abort mid-request stops the entire chain", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      mockFetch.mockImplementation(() => new Promise(() => {}));

      const promise = callLLMWithTools(
        "sys",
        [{ role: "user", content: "hi" }],
        [],
        { signal: controller.signal },
      );
      const assertion = expect(promise).rejects.toThrow(/aborted by upstream/);

      await vi.advanceTimersByTimeAsync(5_000);
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);

      await assertion;
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("callLLMWithTools — Ollama local route", () => {
  it("completes via Ollama when every cloud provider is unavailable", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["llama3.1:8b", "phi3:mini"]);

    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(500, "Gemini down"))
      .mockResolvedValueOnce(makeErrorResponse(402, "OpenRouter out of credits"))
      // /api/ps — nothing loaded yet → cold start required
      .mockResolvedValueOnce(makeOllamaPsResponse([]))
      // /api/generate — warm load completes
      .mockResolvedValueOnce(makeOllamaWarmResponse())
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "Local model handled it."));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    expect(result.provider).toBe("ollama");
    expect(result.text).toBe("Local model handled it.");
    // The Ollama call went to the OpenAI-compatible local endpoint with the
    // tool-capable model picked from the probe.
    const ollamaCalls = callsTo("localhost:11434/v1/chat/completions");
    expect(ollamaCalls).toHaveLength(1);
    expect(lastBodyFor("11434/v1/chat/completions").model).toBe("llama3.1:8b");
  });

  it("warms a cold model via /api/generate with keep_alive before inference", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse([]))
      .mockResolvedValueOnce(makeOllamaWarmResponse())
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "warm ok"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");

    const warmCalls = callsTo("11434/api/generate");
    expect(warmCalls).toHaveLength(1);
    const warmBody = JSON.parse((warmCalls[0][1] as { body: string }).body);
    expect(warmBody.model).toBe("llama3.1:8b");
    expect(warmBody.keep_alive).toBeTruthy();
    expect(warmBody.stream).toBe(false);
    // Warm ran before the inference call.
    expect(mockFetch.mock.invocationCallOrder[mockFetch.mock.calls.indexOf(warmCalls[0])]).toBeLessThan(
      mockFetch.mock.invocationCallOrder[
        mockFetch.mock.calls.indexOf(callsTo("11434/v1/chat/completions")[0])
      ],
    );
  });

  it("skips the warm load when /api/ps already has the model resident", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "already hot"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(callsTo("11434/api/generate")).toHaveLength(0);
    expect(callsTo("11434/v1/chat/completions")).toHaveLength(1);
  });

  // 2026-12-16: timing-race regression. The shared 45s per-attempt cap
  // (meant so a cloud fallback settles inside the route handler's 90s
  // turn) was also silently clamping Ollama's own 150-300s provider-def
  // timeout — wasting an attempt's entire budget on a doomed timeout
  // before a retry got a fair shot, then racing the route's deadline.
  // LITT_LOCAL_ONLY raises the per-attempt cap so real local CPU
  // generation has room to finish — started at 150s, then raised to
  // 220s after a live build measured 166.3s and still got cut off.
  it("LITT_LOCAL_ONLY raises Ollama's per-attempt cap to 220s, not the cloud 45s default", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_ONLY", "1");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);
    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"])) // already resident, no warm call
      .mockImplementation(() => new Promise(() => {})); // the chat-completion call hangs

    vi.useFakeTimers();
    try {
      const promise = callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
      const assertion = expect(promise).rejects.toThrow();

      // Past the old 45s cloud cap AND the measured 166.3s build need:
      // must NOT have aborted yet under local-only.
      await vi.advanceTimersByTimeAsync(180_000);
      expect(callsTo("11434/v1/chat/completions")).toHaveLength(1);

      // Past the new 220s local cap: now it aborts.
      await vi.advanceTimersByTimeAsync(50_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("without LITT_LOCAL_ONLY, Ollama keeps the shared cloud-speed 45s per-attempt cap", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_ONLY", "");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);
    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockImplementation(() => new Promise(() => {}));

    vi.useFakeTimers();
    try {
      const promise = callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
      const assertion = expect(promise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(50_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses the warm mark across attempts instead of re-loading", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse([]))
      .mockResolvedValueOnce(makeOllamaWarmResponse())
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "one"))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "two"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    await callLLMWithTools("sys", [{ role: "user", content: "hi again" }], [WRITE_TOOL]);

    // Second attempt found the warm mark — no second ps/generate round-trip.
    expect(callsTo("11434/api/generate")).toHaveLength(1);
    expect(callsTo("11434/api/ps")).toHaveLength(1);
    expect(callsTo("11434/v1/chat/completions")).toHaveLength(2);
  });

  it("prefers the smallest tool-capable model over a larger one", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => [
      { name: "llama3.1:70b", sizeBytes: 40_000_000_000, families: ["llama"] },
      { name: "llama3.1:8b", sizeBytes: 4_000_000_000, families: ["llama"] },
    ]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "small ok"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(lastBodyFor("11434/v1/chat/completions").model).toBe("llama3.1:8b");
  });

  it("treats validated litt-* builder builds as tool-capable", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    // A custom Modelfile name (litt-builder) matches the shared
    // tool-capable tag regex even though it is not a stock model name.
    _setOllamaProbeForTests(async () => [
      { name: "litt-builder:8k", sizeBytes: 1_300_000_000, families: ["qwen3"] },
    ]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["litt-builder:8k"]))
      .mockResolvedValueOnce(makeSuccessResponse("litt-builder:8k", "litt build ok"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(lastBodyFor("11434/v1/chat/completions").model).toBe("litt-builder:8k");
  });

  it("does not auto-pick litt-hermes-fast reasoning builds for the tool lane", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    // litt-hermes-fast emits reasoning-only output under the real Studio
    // prompt (proven: zero tool calls) — it is excluded from tool-capable
    // candidates even though it remains reachable via explicit pin.
    _setOllamaProbeForTests(async () => [
      { name: "litt-hermes-fast:8k", sizeBytes: 1_300_000_000, families: ["qwen3"] },
    ]);

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [WRITE_TOOL],
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AllRoutesFailedError);
  });

  it("honours the OLLAMA_MODEL override without touching warm/probe order", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("OLLAMA_MODEL", "litt-tools:4k");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["litt-tools:4k"]))
      .mockResolvedValueOnce(makeSuccessResponse("litt-tools:4k", "override ok"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(lastBodyFor("11434/v1/chat/completions").model).toBe("litt-tools:4k");
  });

  it("sends think:false to reasoning-family builds so tool calls are not stalled", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    // Pinned explicitly — litt-hermes-fast is never auto-picked for tools.
    vi.stubEnv("OLLAMA_MODEL", "litt-hermes-fast:8k");
    _setOllamaProbeForTests(async () => [
      { name: "litt-hermes-fast:8k", sizeBytes: 1_300_000_000, families: ["qwen3"] },
    ]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["litt-hermes-fast:8k"]))
      .mockResolvedValueOnce(makeSuccessResponse("litt-hermes-fast:8k", "direct answer"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    // The litt-* builds are qwen3 reasoning models — without think:false the
    // completion burns the budget on `reasoning` and `content` stays empty.
    expect(lastBodyFor("11434/v1/chat/completions").think).toBe(false);
  });

  it("does not send think:false to non-reasoning local models", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => [
      { name: "llama3.1:8b", sizeBytes: 4_000_000_000, families: ["llama"] },
    ]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "plain"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(lastBodyFor("11434/v1/chat/completions").think).toBeUndefined();
  });

  it("prefers the smaller context tag between equal-rank candidates", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => [
      { name: "litt-hermes:64k", sizeBytes: 2_500_000_000, families: ["qwen3"] },
      { name: "litt-hermes:32k", sizeBytes: 2_500_000_000, families: ["qwen3"] },
    ]);

    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["litt-hermes:32k"]))
      .mockResolvedValueOnce(makeSuccessResponse("litt-hermes:32k", "small ctx ok"));

    const result = await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);
    expect(result.provider).toBe("ollama");
    expect(lastBodyFor("11434/v1/chat/completions").model).toBe("litt-hermes:32k");
  });

  it("bounds the cold load by OLLAMA_LOAD_TIMEOUT_MS, not the inference timeout", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("OLLAMA_LOAD_TIMEOUT_MS", "25");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    mockFetch.mockImplementation((url) => {
      const u = String(url);
      if (u.includes("/api/ps")) return Promise.resolve(makeOllamaPsResponse([]));
      if (u.includes("/api/generate")) return new Promise(() => {}); // cold load hangs
      return Promise.resolve(makeSuccessResponse("llama3.1:8b", "unreachable"));
    });

    const err = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [WRITE_TOOL],
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect(callsTo("11434/api/generate")).toHaveLength(1);
    // Inference was never attempted — the load died first.
    expect(callsTo("11434/v1/chat/completions")).toHaveLength(0);
    const failure = (err as AllRoutesFailedError).failures.find(
      (f) => f.provider === "ollama",
    );
    expect(failure?.class).toBe("timeout");
  });

  it("serializes concurrent cold loads — only one /api/generate fires", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);

    let psCalls = 0;
    let releaseWarm!: () => void;
    const warmGate = new Promise<void>((r) => {
      releaseWarm = r;
    });
    mockFetch.mockImplementation((url) => {
      const u = String(url);
      if (u.includes("/api/ps")) {
        psCalls += 1;
        // Only the load-serialized second caller observes a resident model —
        // the first checked before the warm completed.
        return Promise.resolve(makeOllamaPsResponse(psCalls > 1 ? ["llama3.1:8b"] : []));
      }
      if (u.includes("/api/generate")) {
        return warmGate.then(() => makeOllamaWarmResponse());
      }
      return Promise.resolve(makeSuccessResponse("llama3.1:8b", "ok"));
    });

    const p1 = callLLMWithTools("sys", [{ role: "user", content: "one" }], [WRITE_TOOL]);
    const p2 = callLLMWithTools("sys", [{ role: "user", content: "two" }], [WRITE_TOOL]);
    await new Promise((r) => setTimeout(r, 50));
    releaseWarm();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.provider).toBe("ollama");
    expect(r2.provider).toBe("ollama");
    expect(callsTo("11434/api/generate")).toHaveLength(1);
    expect(callsTo("11434/v1/chat/completions")).toHaveLength(2);
  });

  // 2026-12-17: prompt-budget audit. The local/small lane's system
  // prompt already teaches tool usage as a fenced ```tool_call``` text
  // block ("this model has no native tool channel") — sending the full
  // native `tools` JSON schema array too was pure duplication, and a
  // real measured contributor to a live build's prompt (8588-17535
  // tokens) exceeding a small model's context window.
  it("omits the native tools schema for Ollama under LITT_LOCAL_SMALL (text-taught instead)", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_SMALL", "1");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);
    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "ok"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    const body = lastBodyFor("11434/v1/chat/completions");
    expect(body.tools).toBeUndefined();
  });

  it("still sends the native tools schema for Ollama when LITT_LOCAL_SMALL is off", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("LITT_LOCAL_SMALL", "");
    _setOllamaProbeForTests(async () => ["llama3.1:8b"]);
    mockFetch
      .mockResolvedValueOnce(makeOllamaPsResponse(["llama3.1:8b"]))
      .mockResolvedValueOnce(makeSuccessResponse("llama3.1:8b", "ok"));

    await callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]);

    const body = lastBodyFor("11434/v1/chat/completions");
    expect(Array.isArray(body.tools)).toBe(true);
    expect((body.tools as unknown[]).length).toBeGreaterThan(0);
  });

  // 2026-12-17: model-aware context budgeting, fail-fast half. A prompt
  // that already exceeds the model's own window is a guaranteed Ollama
  // 400 — a live run measured 13.4s wasted paying for exactly that round
  // trip. Known before any network call now.
  it("fails fast on a context-exceeding prompt without ever calling Ollama", async () => {
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    vi.stubEnv("OLLAMA_MODEL", "litt-test:1k"); // 1024-token context via the :Nk tag
    _setOllamaProbeForTests(async () => ["litt-test:1k"]);
    mockFetch.mockResolvedValueOnce(makeOllamaPsResponse(["litt-test:1k"]));

    const hugeSystemPrompt = "x".repeat(6_000); // ~1500 tokens, already over the 1024 window
    try {
      await callLLMWithTools(hugeSystemPrompt, [{ role: "user", content: "hi" }], [WRITE_TOOL]);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      const e = err as AllRoutesFailedError;
      expect(e.failures.some((f) => f.class === "model_unavailable" && f.provider === "ollama")).toBe(true);
    }
    // No fetch call reached Ollama at all — the fail-fast check runs
    // before any network attempt, not after a rejected response.
    expect(callsTo("11434/v1/chat/completions")).toHaveLength(0);
  });

  it("skips Ollama when no tool-capable local model is loaded", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "");
    vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11434");
    _setOllamaProbeForTests(async () => ["gemma2:2b"]); // not tool-capable

    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(402, "Groq credits"))
      .mockResolvedValueOnce(makeSuccessResponse("x", "unreachable"));

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], [WRITE_TOOL]),
    ).rejects.toThrow(AllRoutesFailedError);
    // Ollama never got a chat call — probe found no tool-capable model.
    expect(callsTo("localhost:11434/v1")).toHaveLength(0);
  });
});

describe("callLLMWithTools — BYOK", () => {
  it("uses a user-supplied OpenAI key only when explicitly provided", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(402, "credits"))
      .mockResolvedValueOnce(makeSuccessResponse("gpt-4o", "BYOK handled it."));

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      { userApiKey: "sk-user-provided-key", byokProvider: "openai" },
    );

    expect(result.provider).toBe("byok");
    const byokCall = callsTo("api.openai.com")[0];
    expect(byokCall).toBeDefined();
    const headers = (byokCall[1] as { headers: Record<string, string> }).headers;
    expect(headers.Authorization).toBe("Bearer sk-user-provided-key");
  });

  it("never touches a paid user route without a user key", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(402, "credits"));

    await expect(callLLMWithTools("sys", [{ role: "user", content: "hi" }], []))
      .rejects.toThrow(AllRoutesFailedError);
    expect(callsTo("api.openai.com")).toHaveLength(0);
  });
});

describe("callLLMWithTools — exhaustion and privacy", () => {
  it("throws AllRoutesFailedError with structured per-attempt failures", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "down"));

    try {
      await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      const e = err as AllRoutesFailedError;
      expect(e.message).toMatch(/All model routes failed\./);
      expect(e.failures.length).toBeGreaterThanOrEqual(2);
      expect(e.failures.map((f) => f.provider)).toContain("gemini");
      expect(e.failures.map((f) => f.provider)).toContain("openrouter");
      expect(e.userMessage).toMatch(/free/i);
    }
  });

  it("deterministic compose fallback triggers when every model fails on a build request", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "down"));
    const composeTool = {
      id: "site.compose",
      description: "Compose Site",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: [] },
    };
    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "Please fix the build error and finish this dog grooming site, keep it blue. Do not publish." }],
      [composeTool],
    );
    expect(result.provider).toBe("deterministic");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolId).toBe("site.compose");
    const inputs = result.toolCalls[0].inputs as { title: string; theme: string; sections: unknown[] };
    expect(inputs.title).toBe("Spring Lake Dog Grooming");
    expect(inputs.theme).toBe("ocean");
    expect(inputs.sections.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(inputs)).not.toContain("placeholder.svg");
  });

  // 2026-12-17: remaining-budget regression. The fallback above used to
  // engage unconditionally — a live run measured it firing with no time
  // left to actually execute the resulting write, so the run still had
  // no real deliverable despite a "successful" synthesized plan. It must
  // now refuse to hand back a plan it knows cannot be carried out.
  it("skips the deterministic compose fallback when too little execution budget remains", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "down"));
    const composeTool = {
      id: "site.compose",
      description: "Compose Site",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: [] },
    };
    // A prior tool-role message skips the EARLY "precomputed" shortcut
    // (instant, no attempts made — a different code path entirely, for
    // the very first turn's UX) so this actually exercises the LATE,
    // budget-gated fallback after every real attempt has failed.
    await expect(
      callLLMWithTools(
        "sys",
        [
          { role: "user", content: "Please fix the build error and finish this dog grooming site, keep it blue. Do not publish." },
          { role: "tool", content: "site.compose invalid plan: sections[0].kind is required", tool_call_id: "tc-1" },
        ],
        [composeTool],
        { deadlineMs: Date.now() + 5_000 }, // well under the 20s write-execution reserve
      ),
    ).rejects.toThrow(AllRoutesFailedError);
  });

  it("throws AllRoutesFailedError without any fetch when no provider is eligible", async () => {
    // No keys at all, ollama disabled.
    try {
      await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AllRoutesFailedError);
      const e = err as AllRoutesFailedError;
      expect(e.failures).toHaveLength(0);
      expect(e.excluded.length).toBeGreaterThan(0);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("never leaks secret values into thrown errors", async () => {
    vi.stubEnv("GEMINI_API_KEY", "gemini-SECRET-9f8e7d");
    vi.stubEnv("OPENROUTER_API_KEY", "or-SECRET-a1b2c3");
    vi.stubEnv("GROQ_API_KEY", "groq-SECRET-z9y8");
    mockFetch.mockResolvedValue(
      makeErrorResponse(401, "invalid credential sk-leaked123 Bearer abc"),
    );

    try {
      await callLLMWithTools("sys", [{ role: "user", content: "hi" }], []);
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain("gemini-SECRET-9f8e7d");
      expect(msg).not.toContain("or-SECRET-a1b2c3");
      expect(msg).not.toContain("groq-SECRET-z9y8");
      expect(msg).not.toContain("sk-leaked123");
      expect(msg).not.toContain("Bearer abc");
    }
  });

  it("parses tool calls from an OpenAI-compatible response", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(
      makeSuccessResponse("llama-3.3-70b-versatile", "Let me write that.", [
        {
          id: "call_123",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({ path: "test.txt", content: "hello" }),
          },
        },
      ]),
    );

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "Write test.txt" }],
      [WRITE_TOOL],
    );

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].toolCallId).toBe("call_123");
    expect(result.toolCalls[0].toolId).toBe("write_file");
    expect(result.toolCalls[0].inputs).toEqual({ path: "test.txt", content: "hello" });
    expect(result.responseShape).toMatchObject({
      contentType: "string",
      messageKeys: ["content", "tool_calls"],
      toolCalls: [{
        name: "write_file",
        idPresent: true,
        argumentsJsonValid: true,
        argumentKeys: ["path", "content"],
      }],
    });
  });
});

describe("cross-provider transcript round-trip", () => {
  it("a tool call from Gemini and its result feed correctly into OpenRouter", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");

    // Turn 1: Gemini emits a functionCall.
    mockFetch.mockResolvedValueOnce(
      makeGeminiSuccessResponse("I will write the file.", [
        { name: "write_file", args: { path: "test.txt", content: "hi" } },
      ]),
    );
    const first = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "write test.txt" }],
      [WRITE_TOOL],
    );
    expect(first.provider).toBe("gemini");
    expect(first.toolCalls[0].toolId).toBe("write_file");
    const toolCallId = first.toolCalls[0].toolCallId;

    // Agent executes the tool, records the result in the shared transcript.
    const transcript = [
      { role: "user" as const, content: "write test.txt" },
      buildAssistantToolCallMessage(first.toolCalls, first.text, first.rawParts),
      buildToolResultMessage({
        toolCallId,
        toolId: "write_file",
        result: { path: "test.txt", written: true },
        success: true,
      }),
    ];

    // Turn 2: Gemini is now down (degraded/disabled) → OpenRouter continues
    // with the SAME transcript including the completed tool result.
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(500, "Gemini exploded"))
      .mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "File written."));

    const second = await callLLMWithTools("sys", transcript, [WRITE_TOOL]);
    expect(second.provider).toBe("openrouter");

    // The OpenRouter request must carry the assistant tool_calls and the
    // tool result with the same correlation id.
    const body = lastBodyFor("openrouter");
    const messages = body.messages as Array<Record<string, unknown>>;
    const assistantMsg = messages.find((m) => m.role === "assistant");
    const toolMsg = messages.find((m) => m.role === "tool");
    expect(assistantMsg!.tool_calls).toEqual([
      {
        id: toolCallId,
        type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path: "test.txt", content: "hi" }) },
      },
    ]);
    expect(toolMsg!.tool_call_id).toBe(toolCallId);
    expect(toolMsg!.content).toContain("test.txt");
    // No Gemini-specific parts leak into the OpenRouter wire payload.
    for (const m of messages) expect(m.parts).toBeUndefined();
  });
});

describe("Gemini conversation history round-trip", () => {
  it("preserves thoughtSignature from one Gemini turn to the next", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    const firstParts: GeminiPart[] = [
      { text: "I will create the file." },
      { functionCall: { id: "call_abc", name: "write_file", args: { path: "test.txt" } }, thoughtSignature: "sig_model_1" },
    ];
    const tools = [WRITE_TOOL];

    mockFetch.mockResolvedValueOnce(makeGeminiRawResponse(firstParts));
    const firstResult = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      tools,
    );
    expect(firstResult.rawParts).toEqual(firstParts);

    const assistantMessage = buildAssistantToolCallMessage(firstResult.toolCalls, firstResult.text, firstResult.rawParts);
    const toolResult = buildToolResultMessage({ toolCallId: firstResult.toolCalls[0].toolCallId, toolId: firstResult.toolCalls[0].toolId, result: { ok: true }, success: true });
    const nextMessages = [
      { role: "user" as const, content: "Now commit that file" },
      { role: "assistant" as const, content: assistantMessage.content, parts: assistantMessage.parts },
      toolResult,
    ];

    const secondParts: GeminiPart[] = [{ text: "Done." }];
    mockFetch.mockResolvedValueOnce(makeGeminiRawResponse(secondParts));
    await callLLMWithTools("You are LiTT.", nextMessages, tools);

    const body = lastBodyFor("generativelanguage");
    type GeminiContent = { role: string; parts?: GeminiPart[] };
    const assistantContent = (body.contents as GeminiContent[]).find((c) => c.role === "model");
    const toolResultContent = (body.contents as GeminiContent[]).find((c) => c.role === "user" && c.parts?.some((p: GeminiPart) => p.functionResponse));

    expect(assistantContent?.parts).toEqual(firstParts);
    expect(toolResultContent?.parts).toEqual([
      { functionResponse: { name: "write_file", response: { ok: true } } },
    ]);
    for (const c of body.contents as GeminiContent[]) {
      expect((c as Record<string, unknown>).tool_calls).toBeUndefined();
      expect((c as Record<string, unknown>).tool_call_id).toBeUndefined();
    }
  });
});

describe("OpenRouter conversation history round-trip", () => {
  it("preserves assistant tool_calls and tool result tool_call_id in the next request", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    const toolCallId = "call_test_123";
    const toolInputs = { path: "test.txt", content: "hello" };
    mockFetch.mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "I will write the file.", [
      { id: toolCallId, type: "function", function: { name: "write_file", arguments: JSON.stringify(toolInputs) } },
    ]));

    const firstResult = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Write a file" }],
      [WRITE_TOOL],
    );

    expect(firstResult.toolCalls).toEqual([
      { toolCallId, toolId: "write_file", inputs: toolInputs },
    ]);

    const assistantMessage = buildAssistantToolCallMessage(firstResult.toolCalls, firstResult.text, firstResult.rawParts);
    const toolResult = buildToolResultMessage({ toolCallId, toolId: "write_file", result: { ok: true }, success: true });
    const nextMessages = [
      { role: "user" as const, content: "Now continue" },
      assistantMessage,
      toolResult,
    ];

    mockFetch.mockResolvedValueOnce(makeSuccessResponse("openrouter/free", "Done."));
    await callLLMWithTools("You are LiTT.", nextMessages, []);

    const body = lastBodyFor("openrouter");
    const messages = body.messages as Array<Record<string, unknown>>;
    const assistantMsg = messages.find((m) => m.role === "assistant");
    const toolMsg = messages.find((m) => m.role === "tool");

    expect(assistantMsg!.tool_calls).toEqual([
      { id: toolCallId, type: "function", function: { name: "write_file", arguments: JSON.stringify(toolInputs) } },
    ]);
    expect(toolMsg!.tool_call_id).toBe(toolCallId);
    expect(toolMsg!.content).toBe(JSON.stringify({ ok: true }));
    for (const m of messages) {
      expect(m.parts).toBeUndefined();
    }
  });
});

describe("buildToolResultMessage", () => {
  it("produces an OpenAI-compatible tool message and a Gemini functionResponse part", () => {
    const result = buildToolResultMessage({ toolCallId: "call_1", toolId: "project.scan", result: { found: 1 }, success: true });
    expect(result.role).toBe("tool");
    expect(result.tool_call_id).toBe("call_1");
    expect(result.content).toBe(JSON.stringify({ found: 1 }));
    expect(result.parts).toEqual([
      { functionResponse: { name: "project_scan", response: { found: 1 } } },
    ]);
  });

  it("redacts inline data: payloads so the model cannot re-emit a truncated copy", () => {
    // Free media providers return generated assets as huge data: URLs. A
    // model that re-emits a clipped copy into project.insert_asset writes a
    // corrupt file — so the model-facing message must never carry the blob.
    const dataUrl = `data:image/jpeg;base64,${"A".repeat(60_000)}`;
    const toolResult = {
      success: true,
      downloadUrl: dataUrl,
      sitePath: "/assets/images/hero-abc.jpeg",
      nested: { markdown: `![hero](${dataUrl})`, note: "short" },
    };
    const msg = buildToolResultMessage({
      toolCallId: "call_1",
      toolId: "image.generate",
      result: toolResult,
      success: true,
    });

    expect(msg.content).not.toContain("AAAA");
    expect(msg.content).toContain("inline data payload omitted");
    expect(msg.content).toContain("/assets/images/hero-abc.jpeg");
    const response = (msg.parts?.[0] as { functionResponse: { response: Record<string, unknown> } })
      .functionResponse.response;
    expect(response.downloadUrl).toContain("inline data payload omitted");
    expect((response.nested as Record<string, unknown>).markdown).toContain(
      "inline data payload omitted",
    );
    // The original result object is untouched — storage/UI keep real bytes.
    expect(toolResult.downloadUrl).toBe(dataUrl);
  });

  it("leaves short data: strings and non-data values untouched", () => {
    const msg = buildToolResultMessage({
      toolCallId: "call_1",
      toolId: "image.generate",
      result: { downloadUrl: "data:,tiny", sitePath: "/x.png" },
      success: true,
    });
    expect(msg.content).toBe(JSON.stringify({ downloadUrl: "data:,tiny", sitePath: "/x.png" }));
  });
});

describe("buildAssistantToolCallMessage — envelope hygiene", () => {
  it("strips tool-call envelope markup from replayed raw text parts", () => {
    const msg = buildAssistantToolCallMessage(
      [{ toolId: "files.mkdir", toolCallId: "tc-1", inputs: { path: "x" } }],
      "Creating the directory.",
      [
        { text: "Let me check.\n<dots_function_call>find ./src -type d</dots_function_call>\nDone." },
        { functionCall: { name: "files_mkdir", args: { path: "x" } } },
      ],
    );
    const parts = msg.parts ?? [];
    expect(parts).toHaveLength(2);
    // The envelope is gone from the replayed text…
    expect((parts[0] as { text: string }).text).not.toContain("dots_function_call");
    expect((parts[0] as { text: string }).text).toContain("Let me check.");
    // …native functionCall parts pass through untouched.
    expect(parts[1]).toEqual({ functionCall: { name: "files_mkdir", args: { path: "x" } } });
  });

  it("leaves text parts without envelopes byte-identical", () => {
    const raw = "Just a normal explanation with trailing space. ";
    const msg = buildAssistantToolCallMessage([], raw, [{ text: raw }]);
    expect((msg.parts?.[0] as { text: string }).text).toBe(raw);
  });

  it("handles missing rawParts", () => {
    const msg = buildAssistantToolCallMessage([], "hi", undefined);
    expect(msg.parts).toBeUndefined();
    expect(msg.content).toBe("hi");
  });
});

describe("callLLMWithTools — per-model rate limits", () => {
  it("a 429 on the primary Gemini model cools only that model and tries the next rung", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(429, "Quota exceeded for gemini-flash-latest"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("Lite served."));

    const result = await callLLMWithTools(
      "You are LiTT.",
      [{ role: "user", content: "Hello" }],
      [],
    );

    expect(result.text).toBe("Lite served.");
    const calls = callsTo("generativelanguage");
    expect(calls).toHaveLength(2);
    // Second attempt went to the lite rung behind flash-latest.
    expect(String(calls[1][0])).toContain("gemini-2.5-flash-lite");
    // The PROVIDER stays healthy — a sibling quota pool served the call.
    expect(getProviderHealth("gemini").state).toBe("healthy");
  });

  it("a 429 on the LAST Gemini model cools the provider (all quota pools saturated)", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch
      .mockResolvedValueOnce(makeGeminiErrorResponse(429, "quota"))
      .mockResolvedValueOnce(makeGeminiErrorResponse(429, "quota"))
      .mockResolvedValueOnce(makeGeminiErrorResponse(429, "quota"));

    await expect(
      callLLMWithTools("You are LiTT.", [{ role: "user", content: "Hello" }], []),
    ).rejects.toThrow(AllRoutesFailedError);

    // 3 model rungs + one bounded in-place 429 retry on the last model
    // (no Retry-After header still gets a backoff retry), then cooldown.
    expect(callsTo("generativelanguage")).toHaveLength(4);
    expect(getProviderHealth("gemini").state).toBe("cooldown");
  });
});

describe("callLLMWithTools — per-request token ceiling", () => {
  it("attempts Groq with clamped output when prompt fits but declared output exceeds ceiling", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");

    mockFetch.mockResolvedValueOnce(makeSuccessResponse("openai/gpt-oss-120b", "summary ok"));
    const result = await callLLMWithTools("x".repeat(20_000), [{ role: "user", content: "hi" }], []);
    expect(result.provider).toBe("groq");
    expect(callsTo("api.groq.com")).toHaveLength(1);
    expect(getProviderHealth("groq").state).toBe("healthy");
  });

  it("still attempts Groq when the request fits the ceiling", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValueOnce(makeSuccessResponse("openai/gpt-oss-120b", "ok"));

    const result = await callLLMWithTools(
      "short prompt",
      [{ role: "user", content: "hi" }],
      [],
      { maxTokens: 512 },
    );

    expect(result.provider).toBe("groq");
    expect(callsTo("api.groq.com")).toHaveLength(1);
  });

  it("GROQ_REQUEST_TOKEN_CEILING re-admits large requests on a paid tier", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("GROQ_REQUEST_TOKEN_CEILING", "100000");
    mockFetch.mockResolvedValueOnce(makeSuccessResponse("openai/gpt-oss-120b", "ok"));

    const result = await callLLMWithTools(
      "x".repeat(20_000),
      [{ role: "user", content: "hi" }],
      [],
    );

    expect(result.provider).toBe("groq");
    expect(callsTo("api.groq.com")).toHaveLength(1);
  });
});

describe("callLLMWithTools — bounded whole-plan transient retry", () => {
  it("re-runs the plan once when every attempt fails transiently and the caller opted in", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    // Pass 1: provider-scope 500. Pass 2 (after the 2s pause): Gemini
    // recovered — degraded providers stay eligible, just ranked lower.
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(500, "upstream boom"))
      .mockResolvedValueOnce(makeGeminiSuccessResponse("recovered after retry"));

    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      { allowTransientPlanRetry: true },
    );

    expect(result.text).toBe("recovered after retry");
    expect(callsTo("generativelanguage")).toHaveLength(2);
  });

  it("does not retry without the opt-in flag (strict single-pass callers)", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValue(makeErrorResponse(500, "upstream boom"));

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], []),
    ).rejects.toThrow(AllRoutesFailedError);
    expect(callsTo("generativelanguage")).toHaveLength(1);
  });

  it("never retries permanent failures even when opted in", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    // 401 auth_invalid disables the provider — a credential problem is
    // not a transient storm and must not burn a second pass.
    mockFetch.mockResolvedValue(makeErrorResponse(401, "Invalid API key"));

    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], [], {
        allowTransientPlanRetry: true,
      }),
    ).rejects.toThrow(AllRoutesFailedError);
    expect(callsTo("generativelanguage")).toHaveLength(1);
  });
});

describe("callLLMWithTools — route honesty (exclusions + plan reporting)", () => {
  it("records a Groq ceiling skip as an exclusion, not an attempt failure", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");

    const err = await callLLMWithTools(
      "x".repeat(40_000),
      [{ role: "user", content: "hi" }],
      [],
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AllRoutesFailedError);
    const failed = err as AllRoutesFailedError;
    // Groq was never attempted — the record must say EXCLUDED with the
    // ceiling reason, not list it as a failed attempt.
    expect(failed.failures.some((f) => f.provider === "groq")).toBe(false);
    expect(
      failed.excluded.some(
        (e) =>
          e.provider === "groq" &&
          e.reason.includes("request_exceeds_route_token_ceiling"),
      ),
    ).toBe(true);
    expect(callsTo("api.groq.com")).toHaveLength(0);
  });

  it("reports the computed route plan via onRoutePlan, exclusions included", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    mockFetch.mockResolvedValue(makeGeminiSuccessResponse("ok"));
    const onRoutePlan = vi.fn();

    const result = await callLLMWithTools(
      "x".repeat(40_000),
      [{ role: "user", content: "hi" }],
      [],
      { onRoutePlan },
    );

    expect(result.provider).toBe("gemini");
    expect(onRoutePlan).toHaveBeenCalledTimes(1);
    const summary = onRoutePlan.mock.calls[0][0] as {
      routes: Array<{ provider: string; models: string[] }>;
      excluded: Array<{ provider: string; reason: string }>;
      estimatedRequestTokens: number;
    };
    expect(summary.routes.map((r) => r.provider)).toContain("gemini");
    expect(summary.routes.map((r) => r.provider)).toContain("groq");
    expect(
      summary.excluded.some(
        (e) =>
          e.provider === "groq" &&
          e.reason.includes("request_exceeds_route_token_ceiling"),
      ),
    ).toBe(true);
    expect(summary.estimatedRequestTokens).toBeGreaterThan(8_000);
  });

  it("still reports the plan when zero routes are eligible", async () => {
    const onRoutePlan = vi.fn();
    await expect(
      callLLMWithTools("sys", [{ role: "user", content: "hi" }], [], { onRoutePlan }),
    ).rejects.toThrow(AllRoutesFailedError);
    expect(onRoutePlan).toHaveBeenCalledTimes(1);
    const summary = onRoutePlan.mock.calls[0][0] as {
      routes: unknown[];
      excluded: Array<{ provider: string; reason: string }>;
    };
    expect(summary.routes).toHaveLength(0);
    expect(summary.excluded.length).toBeGreaterThan(0);
  });

  it("a throwing onRoutePlan observer never breaks the call", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    mockFetch.mockResolvedValue(makeGeminiSuccessResponse("ok"));
    const result = await callLLMWithTools(
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      {
        onRoutePlan: () => {
          throw new Error("observer boom");
        },
      },
    );
    expect(result.text).toBe("ok");
  });
});
