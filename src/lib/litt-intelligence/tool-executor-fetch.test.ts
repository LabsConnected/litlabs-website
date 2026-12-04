import { describe, it, expect } from "vitest";
import {
  detectToolIntent,
  detectWebFetchIntent,
  extractFetchUrl,
} from "./tool-executor";

/**
 * Intent-detection tests for the web_fetch tool added alongside the
 * keyless web-search fallback. The Studio chat realtime path only runs
 * a tool when an intent matches, and it previously had NO way to fetch
 * a URL the user named — the model was left to (honestly) say it could
 * not browse.
 */

describe("extractFetchUrl", () => {
  it("extracts a URL and trims trailing sentence punctuation", () => {
    expect(extractFetchUrl("read https://example.com/docs, please")).toBe(
      "https://example.com/docs",
    );
  });

  it("returns null when there is no URL", () => {
    expect(extractFetchUrl("what is the latest news")).toBeNull();
  });
});

describe("detectWebFetchIntent", () => {
  it("fires for an explicit read/fetch request naming a URL", () => {
    expect(detectWebFetchIntent("read https://example.com/page and tell me what it says")).toBe(true);
    expect(detectWebFetchIntent("fetch https://example.com/api/status")).toBe(true);
    expect(detectWebFetchIntent("summarize https://example.com/blog/post")).toBe(true);
  });

  it("fires for a bare URL", () => {
    expect(detectWebFetchIntent("https://example.com/page")).toBe(true);
  });

  it("does not fire when a URL is merely mentioned without a fetch verb", () => {
    expect(detectWebFetchIntent("my site https://example.com has a bug in the header component")).toBe(false);
  });

  it("does not fire without a URL", () => {
    expect(detectWebFetchIntent("read me the latest headlines")).toBe(false);
  });
});

describe("detectToolIntent routing", () => {
  it("routes URL fetch requests to web_fetch before web_search", () => {
    expect(detectToolIntent("open https://example.com and check the latest version"))?.toEqual({
      tool: "web_fetch",
    });
  });

  it("still routes keyword searches to web_search", () => {
    expect(detectToolIntent("search for the latest news about LiTT"))?.toEqual({
      tool: "web_search",
    });
  });

  it("does not fire the fast path for plain factual questions (Defect A revision)", () => {
    // The production incident question: no search keywords at all.
    // The pinned executor contract (tests/litt-intelligence-tool-executor)
    // is that general-knowledge questions are NOT pre-empted by the
    // deterministic fast path — they belong to the agent lanes, and
    // weather follow-ups keep the weather route. The Defect A failure
    // was never the missing fast-path firing: it was a lane reply
    // that only NARRATED a lookup and still settled as completed.
    // That is fixed by the prose tool-intent completion guard, which
    // executes the ANNOUNCED search for real — not by firing a search
    // the user never asked for.
    expect(detectToolIntent("What is the capital of France?")).toBeNull();
    expect(detectToolIntent("How much does a Tesla Model 3 cost?")).toBeNull();
    expect(detectToolIntent("Who wrote the novel Dune?")).toBeNull();
  });

  it("does not reroute assistant-directed or workspace questions to web_search", () => {
    expect(detectToolIntent("Can you build me a website?")).toBeNull();
    expect(detectToolIntent("What is the bug in this function?")).toBeNull();
    expect(detectToolIntent("Why is my site not loading?")).toBeNull();
    expect(detectToolIntent("How do I center a div?")).toBeNull();
  });
});
