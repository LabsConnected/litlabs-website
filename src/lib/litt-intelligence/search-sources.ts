/**
 * Sources channel — deterministic executor branch (Round 2 diagnosis,
 * defect 2, 2026-12-03).
 *
 * The agent lane gets its sources from the loop's grounded evidence
 * (see `collectRunSources` in agent-loop-v2.ts). The lanes that answer
 * WITHOUT the loop — the classifier fast path and the V1 announced-
 * search recovery — hold a `ToolExecutionResult` instead, whose `raw`
 * payload for web_search is the web-search tool response
 * (`data.results[]` with title/url). This module maps that payload
 * into the same {title, url} sources shape so every lane populates
 * ONE channel with ONE shape.
 *
 * Sanitization matches the chat formatter (`formatSearchResults`):
 * titles run through `cleanSearchText` (Brave wraps matched terms in
 * <strong>…</strong>), entries without a URL are dropped, duplicates
 * collapse by URL, and the list caps at five — the same five the
 * grounded-evidence path surfaces.
 */

import { cleanSearchText } from "./search-text";
import type { ToolExecutionResult } from "./tool-executor";
import type { MessageSource } from "@/lib/studio/types";

/** Max sources carried on a message — parity with the agent lane. */
export const MAX_MESSAGE_SOURCES = 5;

export function sourcesFromToolResult(
  result: ToolExecutionResult | { executed: false },
): MessageSource[] {
  if (!result.executed || result.toolId !== "web_search") return [];
  const raw = (result as ToolExecutionResult).raw as
    | { success?: unknown; data?: { results?: unknown } }
    | undefined;
  if (!raw || raw.success !== true || !Array.isArray(raw.data?.results)) {
    return [];
  }
  const seen = new Set<string>();
  const sources: MessageSource[] = [];
  for (const entry of raw.data.results as Array<Record<string, unknown>>) {
    if (!entry || typeof entry !== "object") continue;
    const url = typeof entry.url === "string" ? entry.url : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title =
      typeof entry.title === "string" ? cleanSearchText(entry.title) : "";
    // Picture rides the same channel (Larry, 2026-12-11). https only,
    // alt/credit cleaned like titles — provider text never reaches
    // the transcript raw.
    const imageUrl =
      typeof entry.imageUrl === "string" &&
      entry.imageUrl.startsWith("https://")
        ? entry.imageUrl
        : undefined;
    sources.push({
      title: title || url,
      url,
      ...(imageUrl
        ? {
            imageUrl,
            imageAlt:
              typeof entry.imageAlt === "string"
                ? cleanSearchText(entry.imageAlt) || title || url
                : title || url,
            imageCredit:
              typeof entry.imageCredit === "string"
                ? cleanSearchText(entry.imageCredit)
                : undefined,
          }
        : {}),
    });
    if (sources.length >= MAX_MESSAGE_SOURCES) break;
  }
  return sources;
}
