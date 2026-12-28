// @vitest-environment node
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { streamText, AllProvidersEmptyError } from "./llm";
import type { ModelCategory } from "./llm";

/**
 * Provider-level abort coverage — proves an explicit execution abort
 * reaches the REAL provider operation (the fetch's AbortSignal and the
 * response stream reader), not just the caller's await. This is what
 * makes V1 Stop true cancellation rather than a detached Promise.race.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("streamText — OpenRouter tool-less vision fallback", () => {
  it("uses the existing free vision model's image_url format without honoring a paid override", async () => {
    vi.stubEnv("GEMINI_DISABLED", "true");
    vi.stubEnv("OPENROUTER_API_KEY", "test-or-key");
    vi.stubEnv("LITT_LOCAL_ONLY", "");
    vi.resetModules();
    try {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) =>
        new Response('data: {"choices":[{"delta":{"content":"A red cup."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      vi.stubGlobal("fetch", fetchMock);
      const { streamText: underTest } = await import("./llm");
      const chunks: string[] = [];
      const result = await underTest("Describe it", (chunk) => chunks.push(chunk), {
        task: "vision", images: ["https://example.com/photo.png"],
        provider: "openai", allowLittPaidProviders: true,
        modelOverride: { "openrouter-vision": "paid-override" },
      });
      expect(result.provider).toBe("openrouter-vision");
      expect(chunks).toEqual(["A red cup."]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toContain("openrouter.ai");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: "google/gemma-4-31b-it:free",
        messages: [{ role: "user", content: [
          { type: "text", text: "Describe it" },
          { type: "image_url", image_url: { url: "https://example.com/photo.png" } },
        ] }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("streamText — provider abort propagation", () => {
  it("does not start any provider request when the signal is already aborted", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const ctrl = new AbortController();
    ctrl.abort(new Error("Cancelled by user"));

    await expect(
      streamText("hi", () => {}, {
        task: "chat",
        provider: "groq",
        signal: ctrl.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts the in-flight provider fetch while the request is pending", async () => {
    let capturedFetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          capturedFetchSignal = init?.signal ?? undefined;
          // Real fetch rejects with AbortError when its signal aborts.
          init?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                init.signal?.reason instanceof Error
                  ? init.signal.reason
                  : new DOMException("The operation was aborted.", "AbortError"),
              ),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const ctrl = new AbortController();
    const pending = streamText(
      "hi",
      () => {},
      { task: "chat", provider: "groq", signal: ctrl.signal },
    );

    // Wait for the provider fetch to be issued, then abort the execution.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    ctrl.abort(new Error("Cancelled by user"));

    // The run rejects with the abort — streamText must not swallow it or
    // retry another provider once the execution signal has fired.
    await expect(pending).rejects.toThrow("Cancelled by user");

    // The external execution abort propagated into the actual fetch's
    // AbortSignal — the underlying provider request really stopped.
    expect(capturedFetchSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels the provider response stream reader when aborted mid-read", async () => {
    let readerCancelled = false;
    const fetchMock = vi.fn(async () => {
      // A streaming body that never completes on its own — the reader
      // must be cancelled for the loop to exit.
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          readerCancelled = true;
        },
      });
      return new Response(body);
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctrl = new AbortController();
    const chunks: string[] = [];
    const pending = streamText(
      "hi",
      (c) => chunks.push(c),
      { task: "chat", provider: "groq", signal: ctrl.signal },
    );

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    ctrl.abort(new Error("Cancelled by user"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });

    // The response stream reader was torn down — token/cost consumption
    // stops, not just the local wait.
    expect(readerCancelled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an abort during streaming does not fail over to another provider", async () => {
    // Pin a multi-provider chain via litt-alias preference; the abort on
    // the first provider must surface immediately rather than retrying.
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          // emulate fetch rejecting on abort, like the real implementation
        },
        { once: true },
      );
      const body = new ReadableStream<Uint8Array>({});
      return new Response(body);
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctrl = new AbortController();
    const pending = streamText(
      "hi",
      () => {},
      {
        task: "chat",
        provider: "groq",
        category: "litt-alias",
        signal: ctrl.signal,
      },
    );

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    ctrl.abort(new Error("Cancelled by user"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // groq aborted → NO fallback to gemini/openrouter.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("streamText — empty provider responses", () => {
  /** OpenAI-compatible SSE body: role-only delta, then DONE — no content. */
  const emptySse = () =>
    new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  const contentSse = (text: string) =>
    new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );

  it("an empty stream from the only provider rejects as EMPTY_PROVIDER_RESPONSE, not a silent success", async () => {
    const fetchMock = vi.fn(async () => emptySse());
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      streamText("hi", () => {}, { task: "chat", provider: "groq" }),
    ).rejects.toMatchObject({ code: "EMPTY_PROVIDER_RESPONSE" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an empty stream fails over — the next provider's real content is used", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.groq.com")) return emptySse();
      if (u.includes("generativelanguage")) {
        // Gemini runs through the SDK over the same stubbed fetch — a 500
        // there is a normal provider failure continuing the chain.
        return new Response("unavailable", { status: 500 });
      }
      return contentSse("real answer");
    });
    vi.stubGlobal("fetch", fetchMock);

    const chunks: string[] = [];
    const result = await streamText(
      "hi",
      (c) => chunks.push(c),
      { task: "chat", provider: "groq", category: "litt-alias" },
    );

    expect(chunks.join("")).toBe("real answer");
    expect(result.provider).toBe("openrouter-free");
    expect(result.failover).toContain("groq");
  });

  it("when every attempted provider returns an empty stream the aggregate error names what was tried", async () => {
    const fetchMock = vi.fn(async () => emptySse());
    vi.stubGlobal("fetch", fetchMock);

    const err = await streamText("hi", () => {}, {
      task: "chat",
      provider: "groq",
    }).catch((e) => e);

    expect(err).toBeInstanceOf(AllProvidersEmptyError);
    expect(err.providers).toEqual(["groq"]);
    expect(err.message).toMatch(/empty responses/i);
  });
});

/**
 * P0 regression: entitled empty-provider-chain fallback.
 *
 * When the Studio model picker pins `provider: "gemini"` (category != "auto")
 * and GEMINI_DISABLED=true filters gemini out, the entitled-user branch of
 * defaultChain previously returned an EMPTY chain — zero provider attempts,
 * so the managed OpenAI fallback never fired. The fix drops the unhonorable
 * pin and routes through the full entitled chain (incl. LITT_PAID).
 *
 * These tests drive the PUBLIC generateText so the real defaultChain →
 * provider dispatch all execute; only the network boundary (fetch) is
 * mocked. llm.ts reads OPENAI_API_KEY once at module load, so the module
 * is re-imported under the stubbed env.
 */
describe("generateText — entitled pinned-provider-filtered-out fallback", () => {
  const OPENAI_HOST = "api.openai.com";

  function stubProviderFetch() {
    const fetchMock = vi.fn(async (url: unknown, _init?: RequestInit) => {
      if (String(url).includes(OPENAI_HOST)) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-test-1",
            object: "chat.completion",
            created: 1,
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "hello world" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Every free provider is down for this test.
      return new Response("upstream error", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function loadLlmUnderTestEnv() {
    vi.resetModules();
    return await import("./llm");
  }

  beforeEach(() => {
    vi.stubEnv("GEMINI_DISABLED", "true");
    vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("entitled + pin filtered out → managed OpenAI is attempted (not zero attempts)", async () => {
    const fetchMock = stubProviderFetch();
    const { generateText } = await loadLlmUnderTestEnv();

    const result = await generateText("hello", {
      task: "chat",
      provider: "gemini", // Studio picker pin (persisted gemini-2.5-flash)
      category: "advanced" as ModelCategory, // non-"auto", so the pin passes through (route casts body.category the same way)
      allowLittPaidProviders: true, // owner / premium entitlement
    });

    expect(result.provider).toBe("openai");
    expect(result.text).toBe("hello world");
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(OPENAI_HOST))).toBe(true);
  });

  it("unentitled → paid route is never attempted (negative control)", async () => {
    const fetchMock = stubProviderFetch();
    const { generateText } = await loadLlmUnderTestEnv();

    await expect(
      generateText("hello", {
        task: "chat",
        provider: "gemini",
        category: "advanced" as ModelCategory,
        allowLittPaidProviders: false,
      }),
    ).rejects.toThrow(/All LLM providers failed/);

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(OPENAI_HOST))).toBe(false);
  });
});

/**
 * P0 regression: local Ollama failover tail (Studio mission, 2026-10-30).
 *
 * With stale cloud credentials (OpenRouter 401 "User not found", Gemini
 * billing depleted, no Groq key) Studio runs bricked with "All LLM
 * streaming providers failed. Tried: gemini, groq, openrouter-free"
 * even while three healthy litt-hermes models sat loaded in local
 * Ollama. defaultChain now appends an "ollama" tail to the unprotected
 * chains — purely additive, still LAST in trust order, and skipped for
 * pinned providers / byok / vision / transcription.
 */
describe("streamText — local Ollama failover tail", () => {
  function ollamaTags(models: string[]) {
    return new Response(
      JSON.stringify({ models: models.map((m) => ({ name: m })) }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  function ollamaContentSse(parts: string[]) {
    const events = parts.map((part, i) =>
      `data: ${JSON.stringify({
        choices: [
          {
            delta: { content: part },
            finish_reason: i === parts.length - 1 ? "stop" : null,
          },
        ],
      })}\n\n`,
    );
    events.push("data: [DONE]\n\n");
    return new Response(events.join(""), { status: 200 });
  }

  /** Re-import llm.ts under dead-cloud env — llm.ts snapshots GEMINI/GROQ/
   *  OPENROUTER keys once at module load, exactly like the live incident. */
  async function loadLlmUnderDeadCloudEnv(extraEnv: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(extraEnv)) vi.stubEnv(key, value);
    vi.resetModules();
    return await import("./llm");
  }

  beforeEach(() => {
    // Cloud providers are all dead in this scenario, exactly like the
    // live incident: no usable key on any managed free tier.
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_DISABLED", "");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("dead cloud keys → the run completes on local Ollama instead of failing", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("/api/tags")) {
        return ollamaTags(["litt-hermes:16k", "litt-hermes-fast:8k", "litt-hermes-fast:32k"]);
      }
      if (u.includes("/v1/chat/completions")) {
        return ollamaContentSse(["local ", "hello"]);
      }
      return new Response("dead cloud", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv();
    const chunks: string[] = [];
    const result = await streamText("build me a page", (c) => chunks.push(c), { task: "chat" });

    expect(chunks.join("")).toBe("local hello");
    expect(result.provider).toBe("ollama");
    // litt-hermes-fast builds are excluded from auto-pick (reasoning-only
    // output, zero tool calls) — the non-thinking hermes build wins.
    expect(result.model).toBe("litt-hermes:16k");
    // Cloud attempts are recorded in failover order; the tail stayed LAST.
    expect(result.failover).toEqual(["groq", "gemini", "openrouter-free"]);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/api/tags"))).toBe(true);
    expect(urls.some((u) => u.includes("/v1/chat/completions"))).toBe(true);
  });

  it("LITT_DISABLE_OLLAMA=1 drops the tail — no local probe, truthful cloud-only failure", async () => {
    const fetchMock = vi.fn(async (_url: unknown) => new Response("cloud 500", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv({ LITT_DISABLE_OLLAMA: "1" });
    const err = await streamText("hi", () => {}, { task: "chat" }).catch((e) => e);
    expect(String(err.message)).toMatch(/All LLM streaming providers failed/i);
    expect(String(err.message)).not.toMatch(/ollama/i);
    expect(
      fetchMock.mock.calls.map((c) => String(c[0])).some((u) => u.includes("11434")),
    ).toBe(false);
  });

  it("a pinned provider is never extended with the ollama tail", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("/api/tags")) {
        return ollamaTags(["litt-hermes-fast:8k"]);
      }
      return new Response("dead", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv();
    await expect(
      streamText("hi", () => {}, { task: "chat", provider: "openrouter-free" }),
    ).rejects.toThrow(/All LLM streaming providers failed/i);
    // An explicit pin must not silently resolve elsewhere.
    expect(
      fetchMock.mock.calls.map((c) => String(c[0])).some((u) => u.includes("11434")),
    ).toBe(false);
  });

  it("vision and transcription tasks exclude the local tail", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("/api/tags")) {
        return ollamaTags(["litt-hermes-fast:8k"]);
      }
      return new Response("dead", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv();
    await expect(streamText("hi", () => {}, { task: "vision" })).rejects.toThrow();
    await expect(streamText("hi", () => {}, { task: "transcription" })).rejects.toThrow();
    expect(
      fetchMock.mock.calls.map((c) => String(c[0])).some((u) => u.includes("11434")),
    ).toBe(false);
  });

  it("local requests send keep_alive so models stay resident between steps", async () => {
    let chatBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/tags")) return ollamaTags(["litt-hermes-fast:8k"]);
      if (u.includes("/v1/chat/completions")) {
        chatBody = JSON.parse(String(init?.body ?? "{}"));
        return ollamaContentSse(["ok"]);
      }
      return new Response("dead cloud", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv({ OLLAMA_KEEP_ALIVE: "" });
    await streamText("hi", () => {}, { task: "chat" });
    // LiTT policy (ollamaKeepAliveSetting): the lightweight local lane unloads
    // 1m after last use so the small models stay thermally bounded.
    // (OLLAMA_KEEP_ALIVE stubbed empty here — the env override is honored.)
    expect(chatBody).not.toBeNull();
    expect(chatBody!.keep_alive).toBe("1m");
  });

  it("an explicit ollama/<tag> model override reaches Ollama as the bare tag", async () => {
    let chatBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/tags")) return ollamaTags(["litt-hermes:16k", "litt-hermes-fast:8k"]);
      if (u.includes("/v1/chat/completions")) {
        chatBody = JSON.parse(String(init?.body ?? "{}"));
        return ollamaContentSse(["ok"]);
      }
      return new Response("dead cloud", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { streamText } = await loadLlmUnderDeadCloudEnv();
    // The picker's "ollama/<tag>" id is a wire convention — the bare tag is
    // what Ollama's /api/tags actually reports.
    const result = await streamText("hi", () => {}, {
      task: "chat",
      modelOverride: { ollama: "ollama/litt-hermes:16k" },
    });
    expect(chatBody!.model).toBe("litt-hermes:16k");
    expect(result.model).toBe("litt-hermes:16k");
  });
});

describe("streamText — free-only order, 429 retry, named lane failures", () => {
  const contentSse = (text: string) =>
    new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );

  it("paid-denied auto chain tries Groq first, never OpenAI", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      urls.push(String(url));
      return contentSse("hey");
    }));
    const result = await streamText("hi", () => {}, {
      task: "chat", category: "auto", allowLittPaidProviders: false,
    });
    expect(result.provider).toBe("groq");
    expect(urls[0]).toContain("api.groq.com");
    expect(urls.join(" ")).not.toContain("api.openai.com");
  });

  it("retries the same lane once after a 429 with backoff, then succeeds", async () => {
    let groqCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      if (String(url).includes("api.groq.com")) {
        groqCalls++;
        if (groqCalls === 1) return new Response("rate limited", { status: 429 });
        return contentSse("back");
      }
      return contentSse("other lane");
    }));
    const chunks: string[] = [];
    const result = await streamText("hi", (c) => chunks.push(c), {
      task: "chat", category: "free", preferFree: true,
      allowLittPaidProviders: false, providerRetries: 1, providerRetryDelayMs: 1,
    });
    expect(result.provider).toBe("groq");
    expect(groqCalls).toBe(2);
    expect(chunks.join("")).toBe("back");
  });

  it("fails over to the next free provider when a lane's retries are exhausted, and answers", async () => {
    let groqCalls = 0;
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("api.groq.com")) {
        groqCalls++;
        return new Response("rate limited", { status: 429 });
      }
      if (u.includes("generativelanguage")) return new Response("gemini down", { status: 503 });
      if (u.includes("openrouter.ai")) return contentSse("Hey! All good here.");
      return new Response("down", { status: 503 });
    }));
    const chunks: string[] = [];
    const result = await streamText("hey what's up", (c) => chunks.push(c), {
      task: "chat", category: "free", preferFree: true,
      allowLittPaidProviders: false, providerRetries: 1, providerRetryDelayMs: 1,
    });
    expect(chunks.join("")).toBe("Hey! All good here.");
    expect(result.provider).toBe("openrouter-free");
    // Groq got exactly its bounded attempts (initial + one retry) — a
    // 429 moves down the chain; the limited lane is never hammered.
    expect(groqCalls).toBe(2);
    expect(result.failover).toContain("groq");
    // Owner free-only: no paid host was ever contacted.
    expect(urls.join(" ")).not.toContain("api.openai.com");
    expect(urls.join(" ")).not.toContain("api.anthropic.com");
  });

  it("all free lanes failing names each lane and status", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.groq.com")) return new Response("groq cap", { status: 429 });
      if (u.includes("generativelanguage")) return new Response("gemini down", { status: 503 });
      return new Response("openrouter cap", { status: 429 });
    }));
    const err = await streamText("hi", () => {}, {
      task: "chat", category: "free", preferFree: true, allowLittPaidProviders: false,
    }).catch((e) => e);
    expect(err.name).toBe("AllProvidersFailedError");
    // Ollama local tail is attempted last and named too — never hidden.
    expect(err.failures.map((f: { provider: string }) => f.provider)).toEqual([
      "groq", "gemini", "openrouter-free", "ollama",
    ]);
    expect(err.message).toContain("groq 429");
    expect(err.message).toContain("gemini 503");
    expect(err.message).toContain("openrouter-free 429");
  });
});

describe("free chain — Cloudflare Workers AI fallback", () => {
  function cloudflareSse(text: string) {
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200 },
    );
  }

  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "stale-groq-key");
    vi.stubEnv("OPENROUTER_API_KEY", "valid-or-key");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_DISABLED", "");
    vi.stubEnv("LITT_DISABLE_OLLAMA", "1");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct-123");
    vi.stubEnv("CLOUDFLARE_AI_API_TOKEN", "cf-test-token");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("streamText fails over to Cloudflare when Groq is 401 and OpenRouter free is 429", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("api.groq.com")) return new Response("invalid key", { status: 401 });
      if (u.includes("openrouter.ai")) return new Response("rate limited", { status: 429 });
      if (u.includes("api.cloudflare.com")) {
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer cf-test-token");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
          stream: true,
        });
        return cloudflareSse("Cloudflare answer");
      }
      return new Response("down", { status: 503 });
    }));
    vi.resetModules();
    const { streamText } = await import("./llm");
    const chunks: string[] = [];
    const result = await streamText("hi", (c) => chunks.push(c), { task: "chat", preferFree: true });
    expect(chunks.join("")).toBe("Cloudflare answer");
    expect(result.provider).toBe("cloudflare");
    expect(urls).toContain(
      "https://api.cloudflare.com/client/v4/accounts/acct-123/ai/v1/chat/completions",
    );
  });

  it("generateText can use Cloudflare directly and parses usage", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      choices: [{ message: { role: "assistant", content: "hello from cf" } }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    vi.resetModules();
    const { generateText } = await import("./llm");
    const result = await generateText("hi", { task: "chat", provider: "cloudflare" });
    expect(result.provider).toBe("cloudflare");
    expect(result.text).toBe("hello from cf");
    expect(result.usage).toEqual({ prompt: 3, completion: 4, total: 7 });
  });
});
