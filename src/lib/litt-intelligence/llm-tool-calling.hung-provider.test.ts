// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetProviderHealthForTests } from "./provider-registry";
import { _resetModelRegistryForTests } from "./model-registry";

/**
 * Regression test 4 for the 2026-12-01 loop-protection acceptance
 * criteria: a HUNG provider must time out within the bounded
 * per-attempt time. Groq is the only configured route here and its
 * route timeout is the shared DEFAULT_ATTEMPT_TIMEOUT_MS (30s —
 * provider-registry.ts). The fetch never resolves; fake timers prove
 * the call stays pending just before the cap and settles (all-routes
 * failure, attempts recorded as timeouts) once every model's bounded
 * attempt has expired — the turn can never hang on a dead provider.
 */

const PROVIDER_ENVS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_AI_API_TOKEN",
  "CLOUDFLARE_AI_MODEL",
  "OLLAMA_BASE_URL",
  "OLLAMA_HOST",
  "OLLAMA_HOST_PC",
  "LITT_OLLAMA_URL",
  "OLLAMA_MODEL",
  "LITT_DISABLE_OLLAMA",
];

const SEARCH_TOOL = {
  id: "web.search",
  description: "Search the web.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
};

describe("callLLMWithTools — hung provider times out within the bounded attempt time", () => {
  beforeEach(() => {
    _resetProviderHealthForTests();
    _resetModelRegistryForTests();
    vi.unstubAllEnvs();
    for (const key of PROVIDER_ENVS) vi.stubEnv(key, "");
    // Groq as the ONLY eligible route (30s default attempt cap).
    vi.stubEnv("GROQ_API_KEY", "test-groq-key");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    _resetProviderHealthForTests();
    _resetModelRegistryForTests();
    vi.unstubAllEnvs();
  });

  it("a never-resolving provider fetch settles as a bounded timeout failure", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);

    const { callLLMWithTools } = await import("./llm-tool-calling");
    let settled = false;
    const pending = callLLMWithTools(
      "system prompt",
      [{ role: "user", content: "When was the Grand Haven lighthouse built?" }],
      [SEARCH_TOOL],
    );
    pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    // Just before the first model's 30s attempt cap: still pending —
    // the timeout is bounded, not instant.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).toBe(false);

    // Groq declares two models; each gets its own bounded 30s
    // attempt. After both expire the call must have settled.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(settled).toBe(true);
    await expect(pending).rejects.toThrow(/All model routes failed\. groq\//);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
