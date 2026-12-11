/**
 * render-cache — the memoization must be invisible.
 *
 * A cache in the render path is only safe if a hit is byte-identical to a
 * fresh parse. These tests compare cached output against the uncached
 * parser for plain lines, fenced code (state threaded through the key),
 * and changing fence state on the same text.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { markdownLine } from "../lib/markdown.js";
import { cachedMarkdownLine, markdownCacheStats, resetMarkdownCache } from "../ink/render-cache.js";

beforeEach(() => {
  resetMarkdownCache();
});

describe("cached markdown segments equal a fresh parse", () => {
  const cases: Array<[string, boolean, string | undefined]> = [
    ["plain text", false, undefined],
    ["**bold** and `code`", false, undefined],
    ["const x = 'literal';", true, "ts"],
    ["- a list item", false, undefined],
    ["```ts", false, undefined],
  ];

  it("matches markdownLine on every case", () => {
    for (const [line, inCode, lang] of cases) {
      const fresh = markdownLine(line, inCode, lang);
      const cached = cachedMarkdownLine(line, inCode, lang);
      expect(cached).toEqual(fresh);
      // Second call is a cache hit and still identical.
      expect(cachedMarkdownLine(line, inCode, lang)).toEqual(fresh);
    }
  });

  it("keys on fence state, so the same text parses differently inside a fence", () => {
    const outside = cachedMarkdownLine("**not bold**", false, undefined);
    const inside = cachedMarkdownLine("**not bold**", true, "ts");
    expect(inside).toEqual(markdownLine("**not bold**", true, "ts"));
    expect(inside).not.toEqual(outside);
  });

  it("reports hits once a line repeats (the streaming-frame case)", () => {
    const body = Array.from({ length: 40 }, (_, i) => `line ${i} with **bold**`);
    for (const line of body) cachedMarkdownLine(line, false, undefined);
    const firstPass = markdownCacheStats();
    expect(firstPass.misses).toBe(40);
    expect(firstPass.hits).toBe(0);

    // Frame 2: the first 39 lines are unchanged, one new line arrives.
    for (const line of [...body.slice(0, 39), "line 40 with **bold**"]) {
      cachedMarkdownLine(line, false, undefined);
    }
    const secondPass = markdownCacheStats();
    expect(secondPass.hits).toBe(39);
    expect(secondPass.misses).toBe(41);
  });
});
