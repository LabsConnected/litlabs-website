import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetBrainContextCacheForTests,
  getBrainContextText,
} from "./brain-context";

const WEBHOOK_URL =
  "https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader";

function okResponse(body: string): Response {
  return new Response(body, { status: 200 });
}

describe("getBrainContextText", () => {
  beforeEach(() => {
    __resetBrainContextCacheForTests();
    delete process.env.LITT_BRAIN_KEY;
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
  });

  it("unwraps a JSON envelope carrying the Brain text", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () =>
      okResponse(JSON.stringify({ text: "Envelope brain text." })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBe("Envelope brain text.");
  });

  it("returns null (does not throw) when the webhook returns non-200", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(
      async () => new Response("Forbidden", { status: 403 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
  });

  it("returns null (does not throw) when the fetch rejects / times out", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
  });

  it("returns null when the webhook answers with an empty body", async () => {
    process.env.LITT_BRAIN_KEY = "test-key-value";
    const fetchMock = vi.fn(async () => okResponse("   "));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBrainContextText()).resolves.toBeNull();
  });
});
