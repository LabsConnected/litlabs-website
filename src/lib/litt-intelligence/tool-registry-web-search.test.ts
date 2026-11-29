/**
 * Registry `web.search` handler — Brave-first regression tests.
 *
 * Production evidence (2026-11-28): the V2 loop's web.search handler
 * delegated ONLY to @litt/agent-core's keyless DuckDuckGo search, which
 * returned a truthful empty result (via:"none") for a practical query
 * while BRAVE_SEARCH_API_KEY was configured — and the model then told
 * the user web search was unavailable. The handler must use the Brave
 * provider when the key is configured, and keep the keyless agent-core
 * search as the fallback (no key, or Brave failure).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const braveState = {
  available: true,
  fail: false,
  results: [
    {
      title: "Detroit Lions Official Site",
      url: "https://www.detroitlions.com",
      description: "The official source for Detroit Lions news and scores.",
    },
  ],
};

vi.mock("./web-search-provider", () => ({
  isWebSearchAvailable: () => braveState.available,
  searchWeb: async (query: string) => {
    if (braveState.fail) throw new Error("Web search failed: 500");
    return { query, fetchedAt: 1, results: braveState.results };
  },
}));

const coreState = vi.hoisted(() => ({ fail: false }));
const coreSearch = vi.hoisted(() =>
  vi.fn(async (query: string) => {
    if (coreState.fail) throw new Error("Web search failed (status 503)");
    return {
      query,
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      results: [],
      via: "none" as const,
      empty: true,
    };
  }),
);

vi.mock("@litt/agent-core", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, webSearch: coreSearch };
});

import { toolRegistry } from "./tool-registry";

async function runSearch(query: string) {
  const res = await toolRegistry.execute(
    "web.search",
    { query },
    { hasApproval: true, availableCapabilities: ["web_search"] },
  );
  if (!res.ok) return res;
  // The registry wraps the lazy handler's own { ok, result } return —
  // the pre-existing convention for these handlers. Unwrap one level.
  return { ok: true as const, result: (res.result as { result: unknown }).result };
}

describe("registry web.search handler", () => {
  beforeEach(() => {
    braveState.available = true;
    braveState.fail = false;
    coreState.fail = false;
    coreSearch.mockClear();
  });

  it("uses Brave when configured and maps results into the shared shape", async () => {
    const res = await runSearch("Detroit Lions score");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const result = res.result as {
      via: string;
      empty: boolean;
      results: Array<{ title: string; url: string; snippet: string }>;
    };
    expect(result.via).toBe("brave");
    expect(result.empty).toBe(false);
    expect(result.results).toEqual([
      {
        title: "Detroit Lions Official Site",
        url: "https://www.detroitlions.com",
        snippet: "The official source for Detroit Lions news and scores.",
      },
    ]);
    expect(coreSearch).not.toHaveBeenCalled();
  });

  it("falls back to the keyless search when Brave throws — and keeps the Brave failure visible", async () => {
    braveState.fail = true;
    const res = await runSearch("Detroit Lions score");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const result = res.result as { via: string; empty: boolean; braveError?: string };
    expect(result.via).toBe("none");
    expect(result.empty).toBe(true);
    // The production lesson: a swallowed Brave failure is
    // indistinguishable from "Brave never ran". The fallback result
    // must carry the exact Brave error.
    expect(result.braveError).toContain("500");
    expect(coreSearch).toHaveBeenCalledTimes(1);
  });

  it("names both failures when Brave and the keyless search both fail", async () => {
    braveState.fail = true;
    coreState.fail = true;
    const res = await runSearch("Detroit Lions score");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("Brave");
    expect(res.error).toContain("500");
    expect(res.error).toContain("503");
  });

  it("uses the keyless search directly when no Brave key is configured", async () => {
    braveState.available = false;
    const res = await runSearch("Detroit Lions score");
    expect(res.ok).toBe(true);
    expect(coreSearch).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing query", async () => {
    const res = await toolRegistry.execute(
      "web.search",
      {},
      { hasApproval: true, availableCapabilities: ["web_search"] },
    );
    expect(res.ok).toBe(false);
  });
});
