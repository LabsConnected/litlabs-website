import { describe, it, expect, vi, beforeEach } from "vitest";
import type { UserContext } from "./user-context";

/**
 * Regression tests for the chat realtime web path:
 *
 * The in-Studio agent answered "Not yet. I can't browse the web right
 * now" because executeWebSearch reported "not available" whenever the
 * optional BRAVE_SEARCH_API_KEY was unset — even though the codebase's
 * canonical web tools (tool registry → @litt/agent-core, DuckDuckGo +
 * SSRF-safe fetch) need no key. These tests pin the keyless fallback
 * and the URL fetch helper.
 */

const mocks = vi.hoisted(() => ({
  braveAvailable: true,
  braveSearch: vi.fn(),
  registryExecute: vi.fn(),
}));

vi.mock("./web-search-provider", () => ({
  isWebSearchAvailable: () => mocks.braveAvailable,
  searchWeb: (query: string) => mocks.braveSearch(query),
  formatSearchResults: (r: { results: unknown[] }) =>
    `brave formatted (${r.results.length} results)`,
}));

vi.mock("./permission-gate", () => ({
  checkPermission: () => ({ allowed: true }),
  recordToolCall: vi.fn(async () => {}),
}));

vi.mock("./tool-registry", () => ({
  toolRegistry: {
    execute: (id: string, inputs: Record<string, unknown>, opts: unknown) =>
      mocks.registryExecute(id, inputs, opts),
  },
}));

vi.mock("./capabilities", () => ({
  resolveAvailableCapabilities: () => ["web_search", "image_generation"],
}));

import { executeWebSearch, executeWebFetch, formatCoreSearchResults } from "./web-search-tool";
import { recordToolCall } from "./permission-gate";

const recordToolCallMock = vi.mocked(recordToolCall);

const ctx = { userId: "user-1", capabilities: {} } as unknown as UserContext;

const CORE_RESULT = {
  query: "what is litlabs",
  answer: null,
  abstract: "LiTTree LabStudios builds LiTT, an AI project operator.",
  abstractSource: "LiTTree LabStudios",
  abstractUrl: "https://litlabs.net",
  relatedTopics: [{ text: "LiTT Studio overview", url: "https://litlabs.net/studio" }],
  empty: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.braveAvailable = true;
});

describe("executeWebSearch", { timeout: 30000 }, () => {
  it("uses Brave when the API key is configured", async () => {
    mocks.braveSearch.mockResolvedValue({ query: "q", fetchedAt: 0, results: [{ title: "t", url: "u", description: "d" }] });

    const res = await executeWebSearch(ctx, "q");

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.provider).toBe("brave_search");
      expect(res.formatted).toContain("brave formatted");
    }
    expect(mocks.registryExecute).not.toHaveBeenCalled();
  });

  it("falls back to the keyless agent-core search when no Brave key is configured", async () => {
    mocks.braveAvailable = false;
    // The real registry contract: execute() returns the handler's own
    // envelope ({ ok, result }) as its result — the payload is nested.
    mocks.registryExecute.mockResolvedValue({ ok: true, result: { ok: true, result: CORE_RESULT } });

    const res = await executeWebSearch(ctx, "what is litlabs");

    expect(mocks.braveSearch).not.toHaveBeenCalled();
    expect(mocks.registryExecute).toHaveBeenCalledWith(
      "web.search",
      { query: "what is litlabs" },
      expect.objectContaining({ availableCapabilities: expect.arrayContaining(["web_search"]) }),
    );
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.provider).toBe("duckduckgo");
      // Clean prose (Larry, 2026-12-11): no raw URLs inline — the
      // sources channel carries the linked list under the answer.
      expect(res.formatted).not.toContain("https://");
      expect(res.formatted).toContain("Live web search");
      expect(res.data.results.map((r) => r.url)).toContain("https://litlabs.net");
    }
  });

  it("surfaces the registry error honestly when the keyless search fails", async () => {
    mocks.braveAvailable = false;
    mocks.registryExecute.mockResolvedValue({ ok: false, error: "Tool \"web.search\" is disabled" });

    const res = await executeWebSearch(ctx, "anything");

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toContain("disabled");
  });

  it("falls back to the keyless search when Brave is configured but fails", async () => {
    // Regression (production, 2026-11-29): Brave answered HTTP 422 and
    // the chat path dead-ended on the raw error — "Web search failed:
    // 422" — because the keyless fallback only ran when NO key was
    // configured. A failing key must degrade, not die.
    mocks.braveSearch.mockRejectedValue(new Error("Web search failed: 422"));
    mocks.registryExecute.mockResolvedValue({ ok: true, result: { ok: true, result: CORE_RESULT } });

    const res = await executeWebSearch(ctx, "what is litlabs");

    expect(mocks.registryExecute).toHaveBeenCalledWith(
      "web.search",
      { query: "what is litlabs" },
      expect.objectContaining({ availableCapabilities: expect.arrayContaining(["web_search"]) }),
    );
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.provider).toBe("duckduckgo");
      expect(res.formatted).not.toContain("https://");
      expect(res.data.results.map((r) => r.url)).toContain("https://litlabs.net");
    }
  });

  it("returns the lite-endpoint hits when Brave fails and Instant Answers has nothing", async () => {
    // Regression (production, 2026-11-29, post-#1156 deploy): the chat
    // proof asked for Grand Haven State Park's phone number. Brave
    // answered 422; the keyless fallback DID run, but the chat consumer
    // read relatedTopics off the registry envelope instead of the
    // payload and crashed — "the fallback search also failed: Cannot
    // read properties of undefined (reading 'length')" — and even a
    // clean read would have dropped the lite hits, which are the only
    // results practical queries get. Pin both: envelope unwrapped,
    // lite hits formatted AND present in data.results.
    mocks.braveSearch.mockRejectedValue(new Error("Web search failed: 422"));
    mocks.registryExecute.mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        result: {
          query: "Grand Haven State Park phone number",
          answer: null,
          abstract: null,
          abstractSource: null,
          abstractUrl: null,
          relatedTopics: [],
          results: [
            {
              title: "Grand Haven State Park - Michigan DNR",
              url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
              snippet: "Phone: 616-847-1309. 1001 S Harbor Dr, Grand Haven, MI 49417.",
            },
          ],
          via: "lite",
          empty: false,
        },
      },
    });

    const res = await executeWebSearch(ctx, "Grand Haven State Park phone number");

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.provider).toBe("duckduckgo");
      expect(res.data.results.map((r) => r.title)).toContain("Grand Haven State Park - Michigan DNR");
      expect(res.formatted).toContain("616-847-1309");
      expect(res.data.results.length).toBeGreaterThan(0);
      expect(res.data.results[0].url).toContain("michigan.gov");
    }
  });

  it("reports a combined failure when Brave fails and the fallback finds nothing", async () => {
    mocks.braveSearch.mockRejectedValue(new Error("Web search failed: 422"));
    mocks.registryExecute.mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        result: { ...CORE_RESULT, answer: null, abstract: null, abstractSource: null, abstractUrl: null, relatedTopics: [], results: [], empty: true },
      },
    });

    const res = await executeWebSearch(ctx, "obscure query");

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error).toContain("422");
      expect(res.error).toContain("no results");
    }
  });

  it("reports a combined failure when Brave and the fallback both fail", async () => {
    mocks.braveSearch.mockRejectedValue(new Error("Web search failed: 422"));
    mocks.registryExecute.mockResolvedValue({ ok: false, error: "Tool \"web.search\" is disabled" });

    const res = await executeWebSearch(ctx, "anything");

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error).toContain("422");
      expect(res.error).toContain("disabled");
    }
  });
});

describe("executeWebSearch — fallback audit record", { timeout: 30000 }, () => {
  it("audits which sub-source answered and the lite result count", async () => {
    mocks.braveAvailable = false;
    mocks.registryExecute.mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        result: {
          query: "Grand Haven State Park phone number",
          answer: null,
          abstract: null,
          abstractSource: null,
          abstractUrl: null,
          relatedTopics: [],
          results: [
            {
              title: "Grand Haven State Park - Michigan DNR",
              url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
              snippet: "Phone: 616-847-1309.",
            },
          ],
          via: "lite",
          empty: false,
          liteError: null,
        },
      },
    });

    const res = await executeWebSearch(ctx, "Grand Haven State Park phone number");

    expect(res.success).toBe(true);
    expect(recordToolCallMock).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        capabilityId: "web.search",
        provider: "duckduckgo",
        outputSummary: expect.objectContaining({
          via: "lite",
          liteResultCount: 1,
          resultCount: 1,
          empty: false,
        }),
      }),
    );
    const summary = recordToolCallMock.mock.calls.at(-1)?.[1]?.outputSummary as Record<string, unknown>;
    expect(summary).not.toHaveProperty("liteError");
  });

  it("audits the lite failure reason when the fallback comes back empty", async () => {
    // Regression (production, 2026-11-29): staging's challenged lite
    // searches audited as success/resultCount:0 — indistinguishable
    // from an honest zero-result search. The audit must carry the
    // sub-source and the lite failure reason.
    mocks.braveAvailable = false;
    mocks.registryExecute.mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        result: {
          query: "Grand Haven State Park phone number",
          answer: null,
          abstract: null,
          abstractSource: null,
          abstractUrl: null,
          relatedTopics: [],
          results: [],
          via: "none",
          empty: true,
          liteError: "Lite search blocked by DuckDuckGo bot-check challenge (status 202)",
        },
      },
    });

    const res = await executeWebSearch(ctx, "Grand Haven State Park phone number");

    expect(res.success).toBe(true);
    if (res.success) expect(res.formatted).toContain("found no instant answer");
    expect(recordToolCallMock).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        capabilityId: "web.search",
        provider: "duckduckgo",
        outputSummary: expect.objectContaining({
          via: "none",
          liteResultCount: 0,
          resultCount: 0,
          empty: true,
          liteError: expect.stringContaining("bot-check challenge"),
        }),
      }),
    );
  });
});

describe("executeWebFetch", () => {
  it("fetches page content through the registry's SSRF-safe web.fetch", async () => {
    // Same envelope contract as web.search: the payload is nested one
    // level inside the handler's { ok, result } return. (Before the
    // unwrap, every chat web.fetch read `content` off the envelope and
    // reported "no readable text" for every page.)
    mocks.registryExecute.mockResolvedValue({
      ok: true,
      result: {
        ok: true,
        result: {
          url: "https://example.com/page",
          status: 200,
          ok: true,
          contentType: "text/html",
          content: "Hello from the page",
          truncated: false,
        },
      },
    });

    const res = await executeWebFetch(ctx, "https://example.com/page");

    expect(mocks.registryExecute).toHaveBeenCalledWith(
      "web.fetch",
      { url: "https://example.com/page" },
      expect.objectContaining({ availableCapabilities: expect.arrayContaining(["web_search"]) }),
    );
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.formatted).toContain("https://example.com/page");
      expect(res.formatted).toContain("Hello from the page");
    }
  });

  it("returns the honest error when the fetch is blocked", async () => {
    mocks.registryExecute.mockResolvedValue({ ok: false, error: "blocked: private IP" });

    const res = await executeWebFetch(ctx, "https://169.254.169.254/latest");

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toContain("blocked");
  });
});

describe("formatCoreSearchResults", () => {
  it("shows lite-endpoint hits as sources when Instant Answers has nothing", () => {
    const text = formatCoreSearchResults({
      query: "Grand Haven State Park phone number",
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      results: [
        {
          title: "Grand Haven State Park - Michigan DNR",
          url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
          snippet: "Phone: 616-847-1309.",
        },
      ],
      empty: false,
    });
    expect(text).not.toContain("Sources:");
    expect(text).not.toContain("https://");
    expect(text).toContain("616-847-1309");
    expect(text).not.toContain("found no instant answer");
  });

  it("leads with the top lite snippet as the answer when Instant Answers has nothing", () => {
    // Presentation tranche (2026-11-29): a lite-only result used to
    // open with the "Sources:" header and read as a raw dump. The
    // snippet IS the answer — it goes first.
    const text = formatCoreSearchResults({
      query: "Grand Haven State Park phone number",
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      results: [
        {
          title: "Grand Haven State Park - Michigan DNR",
          url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
          snippet: "Phone: 616-847-1309. 1001 S Harbor Dr, Grand Haven, MI 49417.",
        },
      ],
      empty: false,
    });
    expect(text.startsWith("Phone: 616-847-1309.")).toBe(true);
    expect(text.indexOf("Phone: 616-847-1309.")).toBeLessThan(text.indexOf("Live web search"));
  });

  it("strips raw HTML and decodes entities from lite titles and snippets", () => {
    const text = formatCoreSearchResults({
      query: "Grand Haven State Park phone number",
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      results: [
        {
          title: "<strong>Grand Haven</strong> State Park",
          url: "https://www.michigan.gov/dnr/places/state-parks/grand-haven",
          snippet: "Call <strong>(616) 847-1309</strong> &amp; ask about &quot;hours&quot;.",
        },
      ],
      empty: false,
    });
    expect(text).not.toContain("<strong>");
    expect(text).not.toContain("</strong>");
    expect(text).not.toContain("&amp;");
    expect(text).not.toContain("&quot;");
    expect(text).toContain("(616) 847-1309");
    // Title lives in the sources channel list, not duplicated in prose.
    expect(text).not.toContain("https://");
  });

  it("leads with the abstract when the payload carries one, and cleans it", () => {
    const text = formatCoreSearchResults({
      query: "what is litlabs",
      answer: null,
      abstract: "LiTTree LabStudios builds <strong>LiTT</strong>, an AI project operator.",
      abstractSource: "LiTTree LabStudios",
      abstractUrl: "https://litlabs.net",
      relatedTopics: [{ text: "LiTT Studio overview", url: "https://litlabs.net/studio" }],
      empty: false,
    });
    expect(text.startsWith("LiTTree LabStudios builds LiTT, an AI project operator.")).toBe(true);
    expect(text).not.toContain("<strong>");
    expect(text).not.toContain("Sources:");
    expect(text).not.toContain("https://");
    expect(text).toContain("LiTT Studio overview");
    expect(text).toContain("Live web search");
  });

  it("leads with the Instant Answer when the payload carries one", () => {
    const text = formatCoreSearchResults({
      query: "what is 2 + 2",
      answer: "4",
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      empty: false,
    });
    expect(text.startsWith("4")).toBe(true);
  });

  it("reports an honest empty state instead of inventing results", () => {
    const text = formatCoreSearchResults({
      query: "obscure query",
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      empty: true,
    });
    expect(text).toContain("found no instant answer");
  });
});
