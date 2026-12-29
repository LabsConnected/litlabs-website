// @vitest-environment node
import { describe, expect, it } from "vitest";

/**
 * Sources channel — deterministic executor branch (Round 2 diagnosis,
 * defect 2, 2026-12-03). The classifier fast path and the announced-
 * search recovery answer from a `ToolExecutionResult` whose `raw`
 * payload is the web-search tool response (`data.results[]`). These
 * tests pin the extraction into the shared {title, url} sources shape:
 * Brave-shaped raw → cleaned/deduped/capped list; failure raw, non-
 * search tools, and web_fetch payloads → no sources.
 */

import { sourcesFromToolResult } from "./search-sources";
import type { ToolExecutionResult } from "./tool-executor";

function braveRawResult(): ToolExecutionResult {
  return {
    executed: true,
    toolId: "web_search",
    text: "formatted results",
    metadata: { provider: "brave" },
    raw: {
      success: true,
      data: {
        query: "capital of france",
        fetchedAt: "2026-12-03T00:00:00.000Z",
        results: [
          {
            title: "<strong>Paris</strong> — Capital of France",
            url: "https://example.org/paris-capital",
            description: "Paris is the capital of France.",
          },
          {
            title: "Paris — duplicate listing",
            url: "https://example.org/paris-capital",
            description: "Duplicate of the first result.",
          },
          {
            title: "",
            url: "https://example.org/untitled",
            description: "No title — the URL stands in as the label.",
          },
          {
            title: "No URL at all",
            url: "",
            description: "Cannot be linked — skipped.",
          },
        ],
      },
      formatted: "formatted results",
      provider: "brave",
    },
  } as unknown as ToolExecutionResult;
}

describe("sourcesFromToolResult", () => {
  it("maps a Brave-shaped web_search raw payload to cleaned, deduped sources", () => {
    expect(sourcesFromToolResult(braveRawResult())).toEqual([
      { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
      { title: "https://example.org/untitled", url: "https://example.org/untitled" },
    ]);
  });

  it("caps the list at five sources", () => {
    const result = braveRawResult();
    const raw = result.raw as { data: { results: Array<{ title: string; url: string; description: string }> } };
    raw.data.results = Array.from({ length: 8 }, (_, i) => ({
      title: `Result ${i + 1}`,
      url: `https://example.org/r${i + 1}`,
      description: "",
    }));
    const sources = sourcesFromToolResult(result);
    expect(sources).toHaveLength(5);
    expect(sources[4]).toEqual({ title: "Result 5", url: "https://example.org/r5" });
  });

  it("carries a validated https picture with credit, drops non-https", () => {
    const result = braveRawResult();
    const raw = result.raw as { data: { results: unknown[] } };
    raw.data.results = [
      {
        title: "Puppy",
        url: "https://en.wikipedia.org/wiki/Puppy",
        description: "A puppy is a juvenile dog.",
        imageUrl: "https://duckduckgo.com/i/a49fa21e.jpg",
        imageAlt: "Puppy",
        imageCredit: "Wikipedia",
      },
      {
        title: "Bad image",
        url: "https://example.org/bad",
        description: "",
        imageUrl: "http://example.org/x.jpg",
      },
    ];
    const sources = sourcesFromToolResult(result);
    expect(sources[0]).toEqual({
      title: "Puppy",
      url: "https://en.wikipedia.org/wiki/Puppy",
      imageUrl: "https://duckduckgo.com/i/a49fa21e.jpg",
      imageAlt: "Puppy",
      imageCredit: "Wikipedia",
    });
    expect(sources[1].imageUrl).toBeUndefined();
  });

  it("returns no sources for a failed search payload", () => {
    const result = {
      executed: true,
      toolId: "web_search",
      text: "search failed",
      metadata: {},
      raw: { success: false, error: "provider down" },
    } as unknown as ToolExecutionResult;
    expect(sourcesFromToolResult(result)).toEqual([]);
  });

  it("returns no sources for web_fetch results (no results array)", () => {
    const result = {
      executed: true,
      toolId: "web_fetch",
      text: "page text",
      metadata: {},
      raw: { success: true, data: { url: "https://example.org", content: "…" } },
    } as unknown as ToolExecutionResult;
    expect(sourcesFromToolResult(result)).toEqual([]);
  });

  it("collapses same-page variants so distinct sources keep their slots", () => {
    const result = braveRawResult();
    const raw = result.raw as { data: { results: unknown[] } };
    raw.data.results = [
      { title: "Official store", url: "https://www.bestbuy.com/store/muskegon", description: "" },
      { title: "Official with tracking", url: "https://bestbuy.com/store/muskegon/?utm_source=chat#hours", description: "" },
      { title: "Script link", url: "javascript:alert(1)", description: "" },
      { title: "Distinct page", url: "https://www.bestbuy.com/store/muskegon/geek-squad", description: "" },
      { title: "Distinct query", url: "https://example.org/search?q=hours", description: "" },
      { title: "Same query, tracking added", url: "https://example.org/search?utm_medium=x&q=hours", description: "" },
    ];
    expect(sourcesFromToolResult(result)).toEqual([
      { title: "Official store", url: "https://www.bestbuy.com/store/muskegon" },
      { title: "Distinct page", url: "https://www.bestbuy.com/store/muskegon/geek-squad" },
      { title: "Distinct query", url: "https://example.org/search?q=hours" },
    ]);
  });

  it("returns no sources for non-search tools and missing raw payloads", () => {
    const weather = {
      executed: true,
      toolId: "weather.current",
      text: "72°F and sunny",
      metadata: { provider: "open-meteo" },
    } as unknown as ToolExecutionResult;
    expect(sourcesFromToolResult(weather)).toEqual([]);
    expect(sourcesFromToolResult({ executed: false })).toEqual([]);
  });
});
