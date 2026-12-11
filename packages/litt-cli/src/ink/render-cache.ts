/**
 * render-cache — bounded memoization for the transcript hot path.
 *
 * A streaming turn repaints at ~30 fps (cockpit-store's coalesced flush).
 * Each frame re-segments the message body's markdown to build the same
 * React elements for lines that did not change since the previous frame.
 * For a 40-line answer that is 40 parses per frame, ~1200 per second, of
 * which only the newest line is new.
 *
 * The cache is per-line and keyed by the parser's FULL input
 * (line + fence state + language), so a hit is byte-identical to a fresh
 * parse — fence state is threaded through the key rather than assumed.
 * Bounded (LRU-ish, oldest evicted first) so a long session cannot grow
 * memory without limit.
 *
 * Pure module, no React — covered by render-cache.test.ts.
 */

import { markdownLine, type MarkdownLineResult } from "../lib/markdown.js";

const MAX_ENTRIES = 4096;

const cache = new Map<string, MarkdownLineResult>();
let hits = 0;
let misses = 0;

function keyOf(line: string, inCode: boolean, lang: string | undefined): string {
  return `${inCode ? "1" : "0"}|${lang ?? ""}|${line}`;
}

/** markdownLine with a bounded per-line cache. */
export function cachedMarkdownLine(
  line: string,
  inCode: boolean,
  lang: string | undefined,
): MarkdownLineResult {
  const key = keyOf(line, inCode, lang);
  const hit = cache.get(key);
  if (hit !== undefined) {
    hits++;
    return hit;
  }
  misses++;
  const parsed = markdownLine(line, inCode, lang);
  if (cache.size >= MAX_ENTRIES) {
    // Map preserves insertion order: drop the oldest entry.
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, parsed);
  return parsed;
}

export interface RenderCacheStats {
  hits: number;
  misses: number;
  size: number;
}

export function markdownCacheStats(): RenderCacheStats {
  return { hits, misses, size: cache.size };
}

/** Test/maintenance hook — never called on the render path. */
export function resetMarkdownCache(): void {
  cache.clear();
  hits = 0;
  misses = 0;
}
