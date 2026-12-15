import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { searchWeb, formatSearchResults, type WebSearchResponse } from "./web-search-provider";

/**
 * Presentation-tranche tests for the Brave path (Larry tightening
 * directive, 2026-11-29): the production + staging search proofs
 * rendered Brave's highlight markup literally in chat and dumped raw
 * snippets under an echo of the user's full question. The formatter
 * must answer first, cite sources, and never leak a raw tag.
 */

const PARK_RESPONSE: WebSearchResponse = {
  query: "Grand Haven State Park phone number",
  fetchedAt: 0,
  results: [
    {
      title: "Grand Haven State Park - Michigan DNR",
      url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
      description:
        "Grand Haven State Park can be reached by phone at <strong>(616) 847-1309</strong>. " +
        "The park is at 1001 S Harbor Dr, Grand Haven, MI 49417 &amp; offers camping.",
    },
    {
      title: "Grand Haven State Park &lt; Campground &gt; Guide",
      url: "https://example.com/ghsp-guide",
      description: "Reserve campsites &quot;online&quot; &#39;today&#39;.",
    },
  ],
};

describe("formatSearchResults", () => {
  it("leads with a direct answer, then sources — no question echo, no raw tags", () => {
    const text = formatSearchResults(PARK_RESPONSE);

    // Answer first: the top snippet, cleaned, is the opening line.
    expect(text.startsWith("Grand Haven State Park can be reached by phone at (616) 847-1309.")).toBe(true);
    // The old header echoed the user's full question verbatim.
    expect(text).not.toContain("Here's what I found for");
    expect(text).not.toContain('"Grand Haven State Park phone number"');
    // No raw markup anywhere.
    expect(text).not.toContain("<strong>");
    expect(text).not.toContain("</strong>");
    expect(text).not.toContain("&amp;");
    expect(text).not.toContain("&quot;");
    // Larry 2026-12-11: clean linked sources render in the sources
    // channel under the answer; prose carries detail + provenance, no
    // raw URL dump.
    expect(text).not.toContain("Sources:");
    expect(text).not.toContain("https://www.michigan.gov");
    expect(text).toContain("Reserve campsites");
    expect(text).toContain("Live web search");
  });

  it("keeps the honest empty message unchanged", () => {
    const text = formatSearchResults({ query: "obscure query", fetchedAt: 0, results: [] });
    expect(text).toBe(`I searched for "obscure query" but didn't find any results.`);
  });

  it("omits the answer lead when no result carries a description", () => {
    const text = formatSearchResults({
      query: "q",
      fetchedAt: 0,
      results: [{ title: "Bare Title", url: "https://example.com", description: "" }],
    });
    expect(text).toContain("Bare Title");
    expect(text).toContain("Live web search");
  });
});

describe("searchWeb", () => {
  beforeEach(() => {
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("cleans highlight markup and entities at the provider mapping", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          web: {
            results: [
              {
                title: "<strong>Grand Haven</strong> State Park",
                url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
                description: "Phone: <strong>(616) 847-1309</strong> &amp; directions.",
                age: null,
              },
            ],
          },
        }),
      })),
    );

    const res = await searchWeb("Grand Haven State Park phone number");

    expect(res.results).toHaveLength(1);
    expect(res.results[0].title).toBe("Grand Haven State Park");
    expect(res.results[0].description).toBe("Phone: (616) 847-1309 & directions.");
  });
});
