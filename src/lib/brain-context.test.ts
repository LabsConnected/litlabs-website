import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetBrainContextCacheForTests,
  getBrainContextText,
  fitBrainBlock,
  trimBrainFromPrompt,
  trimBrainForToolRequest,
  estimatePromptTokens,
  V2_ESTIMATE_SAFETY_FACTOR,
} from "./brain-context";

const WEBHOOK_URL =
  "https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader";

function okResponse(body: string): Response {
  return new Response(body, { status: 200 });
}

type LogSpy = ReturnType<typeof vi.spyOn>;

function parsedLines(spy: LogSpy): Record<string, unknown>[] {
  return spy.mock.calls.map(
    (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
  );
}

function allLogOutput(errorSpy: LogSpy): string {
  return errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
}

describe("getBrainContextText", () => {
  let errorSpy: LogSpy;

  beforeEach(() => {
    __resetBrainContextCacheForTests();
    delete process.env.LITT_BRAIN_KEY;
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.LITT_BRAIN_KEY;
    __resetBrainContextCacheForTests();
  });

  it("returns null and never fetches when LITT_BRAIN_KEY is unset", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    // Proof signal: one error line naming the key_unset category.
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "key_unset" },
    ]);
  });

  it("returns the Brain text on success and sends the key as the header", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => okResponse("Brain says: be kind."));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText(1_000)).resolves.toBe(
      "Brain says: be kind.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(WEBHOOK_URL);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-LiTT-Brain-Key"]).toBe(
      "test-key-value",
    );
    // Proof signal: one error line with the char count and cache flag —
    // and the logs carry neither the Brain text nor the key value.
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Brain says: be kind.".length,
        cacheHit: false,
      },
    ]);
    const logs = allLogOutput(errorSpy);
    expect(logs).not.toContain("Brain says: be kind.");
    expect(logs).not.toContain("test-key-value");
  });

  it("serves the second call from cache within the window (no refetch)", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => okResponse("Cached brain text."));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText(1_000)).resolves.toBe(
      "Cached brain text.",
    );
    // Four minutes later: still inside the ~5 minute cache window.
    await expect(getBrainContextText(1_000 + 4 * 60 * 1000)).resolves.toBe(
      "Cached brain text.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Both calls log the proof signal; the second is marked as a cache hit.
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Cached brain text.".length,
        cacheHit: false,
      },
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Cached brain text.".length,
        cacheHit: true,
      },
    ]);
  });

  it("refetches after the cache window expires", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okResponse("First brain."))
      .mockResolvedValueOnce(okResponse("Second brain."));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText(1_000)).resolves.toBe("First brain.");
    // Six minutes later: past the ~5 minute cache window.
    await expect(getBrainContextText(1_000 + 6 * 60 * 1000)).resolves.toBe(
      "Second brain.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Both were fresh fetches — no cache-hit lines.
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "First brain.".length,
        cacheHit: false,
      },
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Second brain.".length,
        cacheHit: false,
      },
    ]);
  });

  it("unwraps a JSON envelope carrying the Brain text", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () =>
      okResponse(JSON.stringify({ text: "Envelope brain text." })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBe("Envelope brain text.");
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Envelope brain text.".length,
        cacheHit: false,
      },
    ]);
    expect(allLogOutput(errorSpy)).not.toContain(
      "Envelope brain text.",
    );
  });

  it("returns null (does not throw) when the webhook returns non-200", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(
      async () => new Response("Forbidden", { status: 403 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    // Proof signal: http_error category with the status code only —
    // never the response body, never the key.
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "http_error", status: 403 },
    ]);
    const logs = allLogOutput(errorSpy);
    expect(logs).not.toContain("Forbidden");
    expect(logs).not.toContain("test-key-value");
  });

  it("returns null (does not throw) when the fetch rejects / times out", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "timeout" },
    ]);
    expect(allLogOutput(errorSpy)).not.toContain("test-key-value");
  });

  it("logs the fetch_error category when the fetch rejects for another reason", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "fetch_error" },
    ]);
    const logs = allLogOutput(errorSpy);
    expect(logs).not.toContain("socket hang up");
    expect(logs).not.toContain("test-key-value");
  });

  it("unwraps the n8n Brain Reader envelope (systemPromptPrefix)", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    // The live n8n Brain Reader webhook answers with this exact shape.
    const fetchMock = vi.fn(async () =>
      okResponse(
        JSON.stringify({
          systemPromptPrefix: "Brain prefix text.",
          brainChars: 18,
          source: "litt-brain-reader",
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBe("Brain prefix text.");
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Brain prefix text.".length,
        cacheHit: false,
      },
    ]);
    expect(allLogOutput(errorSpy)).not.toContain(
      "Brain prefix text.",
    );
  });

  it("unwraps the snake_case system_prompt_prefix envelope key", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () =>
      okResponse(JSON.stringify({ system_prompt_prefix: "Snake brain." })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBe("Snake brain.");
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Snake brain.".length,
        cacheHit: false,
      },
    ]);
  });

  it("still unwraps the other existing envelope keys", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () =>
      okResponse(JSON.stringify({ content: "Content-key brain." })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBe("Content-key brain.");
    expect(parsedLines(errorSpy)).toEqual([
      {
        message: "brain_context_loaded",
        event: "brain_context_loaded",
        chars: "Content-key brain.".length,
        cacheHit: false,
      },
    ]);
  });

  it("returns null with reason empty when the envelope has no known key", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () =>
      okResponse(JSON.stringify({ somethingElse: "not brain text" })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "empty" },
    ]);
    expect(allLogOutput(errorSpy)).not.toContain("not brain text");
  });

  it("returns null when the webhook answers with an empty body", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => okResponse("   "));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
    expect(parsedLines(errorSpy)).toEqual([
      { message: "brain_context_unavailable", event: "brain_context_unavailable", reason: "empty" },
    ]);
  });
});

describe("fitBrainBlock", () => {
  it("trims brain block to free-lane budget", () => {
    const out = fitBrainBlock("x".repeat(20000), 20000);
    expect(20000 + out.length).toBeLessThanOrEqual(Math.floor(7400*4/1.2));
  });
  it("keeps block when base alone busts ceiling (trimming cannot admit Groq)", () => {
    // Round 3: base over budget -> Groq skips either way; Brain is
    // for the larger lanes that carry the turn. Never starve them.
    expect(fitBrainBlock("x".repeat(100), 999999)).toBe("x".repeat(100));
  });
  it("drops brain when base fits hard Groq admission but not target", () => {
    // Round 4: base 30,000 chars V2 = 7,500 est. tokens: over the
    // 7,400 target, under 8,000-256 hard admission. Dropping Brain
    // admits Groq with clamped output; keeping it skips the lane.
    expect(fitBrainBlock("B".repeat(6000), 30000, 7400, V2_ESTIMATE_SAFETY_FACTOR)).toBe("");
    // Base beyond hard admission (30,976 chars): Groq impossible
    // either way, larger lanes keep the context.
    expect(fitBrainBlock("B".repeat(6000), 32000, 7400, V2_ESTIMATE_SAFETY_FACTOR)).toHaveLength(6000);
    // V1 estimator: hard chars = floor(7744*4/1.2) = 25,813.
    expect(fitBrainBlock("B".repeat(6000), 25000)).toBe("");
    expect(fitBrainBlock("B".repeat(6000), 26000)).toHaveLength(6000);
  });
  it("V2 estimator (chars/4 flat) keeps brain V1 factor would trim", () => {
    // Base 23,000 + brain 2,000 = 25,000 chars. V2 guard: 6,250 est.
    // tokens, fits. V1 factor caps at 24,666 chars, trims to 1,666.
    expect(fitBrainBlock("B".repeat(2000), 23000, 7400, V2_ESTIMATE_SAFETY_FACTOR)).toHaveLength(2000);
    expect(fitBrainBlock("B".repeat(2000), 23000)).toHaveLength(1666);
    // Greptile example: 19,000 base + 5,000 inspection fits whole.
    expect(estimatePromptTokens(24000)).toBeLessThanOrEqual(7400);
  });
});

describe("trimBrainFromPrompt (complete assembled request)", () => {
  it("shrinks brain block after inspection enrichment pushes over budget", () => {
    const brain = "B".repeat(6000);
    const prompt = brain + "x".repeat(20000); // enriched final prompt
    const out = trimBrainFromPrompt(prompt, brain);
    expect(estimatePromptTokens(out.length)).toBeLessThanOrEqual(7400);
    expect(out.endsWith("x".repeat(20000))).toBe(true);
  });
  it("keeps brain when base alone exceeds budget, keeps user text", () => {
    // Round 3: dropping Brain cannot admit Groq when the base alone
    // busts the ceiling; larger lanes still get the context.
    const brain = "B".repeat(1000);
    const prompt = brain + "User: hello" + "y".repeat(30000);
    const out = trimBrainFromPrompt(prompt, brain);
    expect(out.startsWith(brain + "User: hello")).toBe(true);
  });
  it("keeps brain context on a V1-sized request Groq can carry", () => {
    // 18,000-char base + 2,000-char brain fits the 7,400 budget with
    // no V2 reserve charged against it (PR #1378 review).
    expect(fitBrainBlock("B".repeat(2000), 18000)).toHaveLength(2000);
    // 19,000 base + 5,000 inspection = 7,200 est. tokens: fits.
    expect(estimatePromptTokens(24000)).toBeLessThanOrEqual(7400);
  });
  it("caps inspection block when files.read pushes over budget", () => {
    const brain = "B".repeat(500);
    const prompt = brain + "x".repeat(19000) +
      "\n=== LiTT AUTO-INSPECTION RESULTS ===\n" + "f".repeat(8000) +
      "\nUser: what does it do?";
    const out = trimBrainFromPrompt(prompt, brain);
    expect(estimatePromptTokens(out.length)).toBeLessThanOrEqual(7400);
    expect(out.endsWith("\nUser: what does it do?")).toBe(true);
  });
  it("leaves fitting prompts untouched", () => {
    const brain = "B".repeat(100);
    expect(trimBrainFromPrompt(brain + "hi", brain)).toBe(brain + "hi");
  });
});

describe("trimBrainForToolRequest (actual filtered V2 tools)", () => {
  const brain = "B".repeat(6000);
  const prompt = brain + "S".repeat(10000);
  it("trims brain so prompt+messages+actual tools fit the target", () => {
    // Non-brain 10k + messages/tools 12k = 22k base; target 29,600
    // chars leaves 7,600 — full brain fits, untouched.
    expect(trimBrainForToolRequest(prompt, brain, 12000)).toBe(prompt);
    // Actual tools larger: base 26k leaves 3,600 of brain.
    const out = trimBrainForToolRequest(prompt, brain, 16000);
    expect(out).toHaveLength(10000 + 3600);
    expect(out.endsWith("S".repeat(10000))).toBe(true);
  });
  it("drops brain when actual tools leave only clamped-output room", () => {
    // Base 10k + 20k = 30k: over target, under hard admission.
    expect(trimBrainForToolRequest(prompt, brain, 20000)).toBe("S".repeat(10000));
  });
  it("keeps brain when actual request busts hard admission anyway", () => {
    expect(trimBrainForToolRequest(prompt, brain, 25000)).toBe(prompt);
  });
  it("no-ops without a brain block in the prompt", () => {
    expect(trimBrainForToolRequest("hello", brain, 99999)).toBe("hello");
    expect(trimBrainForToolRequest(prompt, "", 99999)).toBe(prompt);
  });
});
