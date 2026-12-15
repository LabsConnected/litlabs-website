/**
 * LiTT Web Search Provider — Brave Search API
 *
 * Fetches real web search results from the Brave Search API.
 * Requires BRAVE_SEARCH_API_KEY environment variable.
 *
 * Capability: web.search
 */

import "server-only";
import { cleanSearchText, trimToAnswerLead, searchProvenanceLine } from "./search-text";

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";

export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
  age?: string | null;
  /** Topic-true picture for this result, when the provider carries
   *  one (Brave thumbnail / DuckDuckGo heading image / relevance-
   *  gated Openverse fallback). https only. */
  imageUrl?: string;
  imageAlt?: string;
  imageCredit?: string;
}

export interface WebSearchResponse {
  results: WebSearchResult[];
  query: string;
  fetchedAt: number;
}

function getApiKey(): string | null {
  return process.env.BRAVE_SEARCH_API_KEY ?? null;
}

export function isWebSearchAvailable(): boolean {
  return getApiKey() !== null;
}

export async function searchWeb(
  query: string,
  count = 5,
): Promise<WebSearchResponse> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error("Web search is not configured. Set BRAVE_SEARCH_API_KEY.");
  }

  const params = new URLSearchParams({
    q: query,
    count: String(Math.min(count, 20)),
    country: "us",
    safesearch: "moderate",
  });

  const resp = await fetch(`${BRAVE_SEARCH_URL}?${params}`, {
    signal: AbortSignal.timeout(10000),
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  });

  if (!resp.ok) {
    // Keep the provider's own explanation for server-side diagnostics
    // (tool-call audit records), never for user-facing text: the thrown
    // message stays status-only, the body rides along as `detail`.
    const detail = await resp.text().catch(() => "");
    const err = new Error(`Web search failed: ${resp.status}`) as Error & {
      detail?: string;
    };
    if (detail) {
      err.detail = detail.slice(0, 300);
    }
    throw err;
  }

  const data = (await resp.json()) as {
    web?: {
      results?: Array<{
        title?: string;
        url?: string;
        description?: string;
        age?: string | null;
        thumbnail?: { src?: string; original?: string } | null;
      }>;
    };
  };

  // Clean at the mapping: Brave titles/descriptions carry highlight
  // markup (<strong> around matched terms) and entities. Stripping
  // here means every consumer — the chat formatter AND the registry's
  // structured web.search payload — gets tag-free text. The payload
  // shape is unchanged; only the text content is cleaned.
  const results: WebSearchResult[] = (data.web?.results ?? [])
    .filter((r) => r.title && r.url)
    .map((r) => {
      const thumb = r.thumbnail?.original ?? r.thumbnail?.src;
      const imageUrl =
        typeof thumb === "string" && thumb.startsWith("https://")
          ? thumb
          : undefined;
      let host = "";
      try {
        host = new URL(r.url!).hostname.replace(/^www\./, "");
      } catch {
        host = "";
      }
      return {
        title: cleanSearchText(r.title!),
        url: r.url!,
        description: cleanSearchText(r.description ?? ""),
        age: r.age ?? null,
        ...(imageUrl
          ? {
              imageUrl,
              imageAlt: cleanSearchText(r.title!),
              imageCredit: host || "Web search result",
            }
          : {}),
      };
    })
    .filter((r) => r.title.length > 0)
    .slice(0, count);

  return {
    results,
    query,
    fetchedAt: Date.now(),
  };
}

export function formatSearchResults(
  response: WebSearchResponse,
  maxResults = 5,
): string {
  if (response.results.length === 0) {
    return `I searched for "${response.query}" but didn't find any results.`;
  }

  // Clean here too, not only at the searchWeb mapping: a caller can
  // hand this formatter a response built elsewhere, and no raw tag may
  // survive into chat regardless of caller.
  const shown = response.results.slice(0, maxResults).map((r) => ({
    title: cleanSearchText(r.title),
    url: r.url,
    description: cleanSearchText(r.description),
  }));

  const lines: string[] = [];

  // Answer first, in full: lead with the top result's snippet, then
  // the next results' detail as plain bullets. No inline URLs and no
  // "Sources:" dump in the prose — the sources channel renders the
  // clean linked list (and the picture) under the answer, so raw
  // URLs in the text only duplicate it as clutter (Larry, 2026-12-11:
  // "full detail", not a snippet dump).
  const lead = shown.find((r) => r.description)?.description;
  if (lead) {
    lines.push(trimToAnswerLead(lead, 600));
  } else {
    // Title-only results must still answer with something real — the
    // titles themselves (2026-12-12: empty answer over Bare Title).
    for (const r of shown.slice(0, 3)) lines.push(`• ${r.title}`);
  }
  const detail = shown
    .filter((r) => r.description && r.description !== lead)
    .slice(0, 3);
  if (detail.length > 0) {
    if (lines.length > 0) lines.push("");
    for (const r of detail) {
      lines.push(`• ${r.title} — ${trimToAnswerLead(r.description, 240)}`);
    }
  }

  lines.push("");
  lines.push(searchProvenanceLine(response.fetchedAt));

  return lines.join("\n");
}
