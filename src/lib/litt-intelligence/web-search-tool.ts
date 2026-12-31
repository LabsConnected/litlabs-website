/**
 * LiTT Web Search Tool
 *
 * Combines user context, permission gate, and the web search providers
 * into a single callable tool — mirrors the weather-tool pattern.
 *
 * Provider order:
 *  1. Brave Search (web-search-provider) when BRAVE_SEARCH_API_KEY is set.
 *  2. The shared keyless implementation — the tool registry's `web.search`
 *     / `web.fetch` handlers, which delegate to @litt/agent-core
 *     (DuckDuckGo Instant Answers + SSRF-safe fetch). This is the ONE
 *     implementation the rest of the codebase standardized on
 *     (see capabilities.ts: "No API keys, no per-user wiring — always
 *     available wherever the loop runs"). Before this fallback existed,
 *     the chat realtime path silently returned "not executed" whenever
 *     the Brave key was absent, so the in-Studio agent had NO working
 *     web tool in chat at all and honestly answered that it could not
 *     browse — while the keyless tool sat registered but unreachable
 *     outside the V2 workspace loop.
 */

import "server-only";
import type { UserContext } from "./user-context";
import { checkPermission, recordToolCall } from "./permission-gate";
import {
  searchWeb,
  formatSearchResults,
  isWebSearchAvailable,
  type WebSearchResponse,
} from "./web-search-provider";
import { cleanSearchText, trimToAnswerLead, searchProvenanceLine } from "./search-text";

export type WebSearchToolResponse =
  | {
      success: true;
      data: WebSearchResponse;
      formatted: string;
      provider: "brave_search" | "duckduckgo";
    }
  | {
      success: false;
      error: string;
    };

export type WebFetchToolResponse =
  | {
      success: true;
      formatted: string;
      provider: "agent_core_safe_fetch";
    }
  | {
      success: false;
      error: string;
    };

/** Raw fetched page for structured extraction (never shown verbatim). */
export type WebFetchContentResponse =
  | {
      success: true;
      url: string;
      status: number;
      content: string;
      truncated: boolean;
      provider: "agent_core_safe_fetch";
    }
  | {
      success: false;
      error: string;
    };

/** Shape of @litt/agent-core's webSearch result (WebSearchResult). */
interface CoreWebSearchResult {
  query: string;
  answer: string | null;
  abstract: string | null;
  abstractSource: string | null;
  abstractUrl: string | null;
  /** Topic picture from the instant answer (absolute https), if any. */
  image?: string | null;
  imageAlt?: string | null;
  relatedTopics: Array<{ text: string; url?: string }>;
  /**
   * Lite-endpoint hits (title/snippet/URL) — populated when Instant
   * Answers returned nothing. For practical queries (a business's phone
   * number, hours, prices) these are usually the ONLY real results, so
   * they must reach the user, not be dropped at this boundary.
   */
  results?: Array<{ title: string; url?: string | null; snippet?: string | null }>;
  empty: boolean;
  /**
   * Which keyless sub-source produced the data: "instant" | "lite" |
   * "none" from agent-core ("brave" when the registry's own Brave-first
   * handler answered). Recorded in the audit summary.
   */
  via?: string;
  /**
   * Why the lite fallback produced nothing, when it ran and failed or
   * was challenged (bot-check page, network error, unparseable page).
   * Null/absent when lite was not attempted or returned results.
   * Recorded in the audit summary so an empty fallback is never
   * indistinguishable from a failed one in the logs.
   */
  liteError?: string | null;
}

/** Shape of @litt/agent-core's safeFetch result (SafeFetchResult). */
interface CoreSafeFetchResult {
  url: string;
  status: number;
  ok: boolean;
  contentType: string;
  content: string;
  truncated: boolean;
}

/**
 * Format the keyless (DuckDuckGo Instant Answers + lite) result for
 * direct display: a direct answer first, then a Sources list WITH
 * source URLs so the answer cites where it came from. All provider
 * text is cleaned — no raw HTML tag may survive into chat.
 */
export function formatCoreSearchResults(
  result: CoreWebSearchResult,
  fetchedAt: number = Date.now(),
): string {
  const lines: string[] = [];

  const queryTerms0 = result.query.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !["nearest","closest","near","search","find","the","for","and","with","tell","name","address","source"].includes(w));
  const relevant = (t: string) => !t || queryTerms0.length === 0 || queryTerms0.some((term) => t.toLowerCase().includes(term) || t.toLowerCase().includes(term.replace(/s$/, "")));
  const answerRaw = result.answer ? cleanSearchText(result.answer) : "";
  const abstractRaw = result.abstract ? cleanSearchText(result.abstract) : "";
  const answer = answerRaw;
  const abstract = abstractRaw;
  const queryTerms = result.query.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !["nearest","closest","near","search","find","the","for","and","with"].includes(w));
  const liteResults = (result.results ?? []).filter((r) => r.title)
    .map((r) => {
      const hay = `${r.title} ${r.snippet ?? ""} ${r.url ?? ""}`.toLowerCase();
      const score = queryTerms.filter((term) => hay.includes(term) || hay.includes(term.replace(/s$/, ""))).length;
      return { r, score };
    })
    .filter(({ score }) => queryTerms.length === 0 || score >= Math.min(2, queryTerms.length))
    .sort((a, b) => b.score - a.score)
    .map(({ r }) => r);

  // Full-detail conversational answer (Larry, 2026-12-11): the direct
  // answer and abstract in full, then supporting detail as plain
  // bullets. No inline URLs and no "Sources:" dump in the prose —
  // the sources channel renders the clean linked list and the
  // picture under the answer; raw URLs here only duplicate it.
  const leadParts = [answer, abstract].filter(
    (part, i, all) => part && all.indexOf(part) === i,
  );
  if (leadParts.length === 0) {
    const topSnippet = liteResults.find((r) => r.snippet)?.snippet;
    if (topSnippet) leadParts.push(trimToAnswerLead(topSnippet, 600));
  }
  for (const part of leadParts) {
    if (lines.length > 0) lines.push("");
    lines.push(part);
  }

  const detail: string[] = [];
  const seenDetail = new Set<string>(leadParts);
  for (const topic of result.relatedTopics) {
    const text = cleanSearchText(topic.text);
    if (!text || seenDetail.has(text)) continue;
    seenDetail.add(text);
    detail.push(text);
  }
  for (const r of liteResults) {
    const snippet = r.snippet ? trimToAnswerLead(r.snippet, 240) : "";
    if (!snippet || seenDetail.has(snippet)) continue;
    // The lead already carried the top snippet; do not repeat it.
    if (leadParts.some((part) => part.includes(snippet.slice(0, 60)))) continue;
    seenDetail.add(snippet);
    detail.push(`${cleanSearchText(r.title)} — ${snippet}`);
  }
  if (detail.length > 0) {
    if (lines.length > 0) lines.push("");
    for (const line of detail.slice(0, 3)) lines.push(`• ${line}`);
  }

  // Title-only results are still real sources (Bing captions can
  // parse empty) — list them instead of claiming nothing was found
  // (2026-12-12 empty-lookup defect).
  if (lines.length === 0 && liteResults.length > 0) {
    lines.push(`Here's what I found for "${result.query}":`);
    for (const r of liteResults.slice(0, 5)) lines.push(`• ${cleanSearchText(r.title)}`);
  }
  if (lines.length === 0) {
    return `I searched the web for "${result.query}" but found no instant answer or sources to cite. Try rephrasing the question or naming a specific site.`;
  }

  lines.push("");
  lines.push(searchProvenanceLine(fetchedAt));
  return lines.join("\n");
}

/**
 * Execute a registry realtime-internet tool (`web.search` / `web.fetch`)
 * through the canonical ToolRegistry — the same lazy-import pattern the
 * V1 agent loop uses (agent-loop.ts) to avoid an import cycle. The
 * registry enforces the tool's declared capabilities; the resolver is
 * the single source of truth for what this deployment can satisfy.
 */
async function executeRegistryWebTool(
  toolId: "web.search" | "web.fetch",
  inputs: Record<string, unknown>,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const [{ toolRegistry }, { resolveAvailableCapabilities }] = await Promise.all([
    import("./tool-registry"),
    import("./capabilities"),
  ]);
  return toolRegistry.execute(toolId, inputs, {
    hasApproval: true, // read-only tools auto-approve (agent-loop.ts precedent)
    availableCapabilities: resolveAvailableCapabilities(),
  });
}

/**
 * The registry's execute() returns the handler's own return value as its
 * `result` — and the web handlers return an envelope ({ ok, result }).
 * Consumers here need the payload, so unwrap exactly one envelope level.
 * A payload that is not an envelope passes through unchanged (the
 * SafeFetch payload itself carries `ok` but no `result` key, so it can
 * never be mistaken for an envelope and double-unwrapped).
 *
 * Production 2026-11-29: without this, the chat fallback read
 * `relatedTopics` off the envelope — undefined — and crashed on
 * `.length`, so a Brave 422 became a dead end ("the fallback search
 * also failed: Cannot read properties of undefined") even though the
 * keyless search underneath had succeeded.
 */
function unwrapRegistryPayload(result: unknown): unknown {
  if (
    result &&
    typeof result === "object" &&
    (result as { ok?: unknown }).ok === true &&
    "result" in result
  ) {
    return (result as { result: unknown }).result;
  }
  return result;
}

/** Keyless web search via the shared @litt/agent-core implementation. */
async function executeCoreWebSearch(
  ctx: UserContext,
  query: string,
): Promise<WebSearchToolResponse> {
  try {
    const res = await executeRegistryWebTool("web.search", { query });
    if (!res.ok) {
      await recordToolCall(ctx.userId, {
        capabilityId: "web.search",
        provider: "duckduckgo",
        action: "web.search",
        success: false,
        inputSummary: { query },
        outputSummary: { error: res.error },
      });
      return { success: false, error: res.error };
    }

    const core = unwrapRegistryPayload(res.result) as CoreWebSearchResult;
    const fetchedAt = Date.now();
    const formatted = formatCoreSearchResults(core, fetchedAt);

    await recordToolCall(ctx.userId, {
      capabilityId: "web.search",
      provider: "duckduckgo",
      action: "web.search",
      success: true,
      inputSummary: { query },
      outputSummary: {
        resultCount:
          core.relatedTopics.length +
          (core.abstract ? 1 : 0) +
          (core.results?.length ?? 0),
        // Which sub-source answered, and — when the fallback came back
        // empty because lite failed or was challenged — the reason.
        // Before this, staging's failed searches audited as
        // success/resultCount:0, indistinguishable from an honest
        // zero-result search (production evidence, 2026-11-29).
        via: core.via ?? "unknown",
        liteResultCount: core.results?.length ?? 0,
        empty: core.empty,
        ...(core.liteError ? { liteError: core.liteError } : {}),
      },
    });

    // Adapt to the Brave-shaped data contract existing callers read.
    const data: WebSearchResponse = {
      query,
      fetchedAt,
      results: [
        ...(core.abstract
          ? [
              {
                title: core.abstractSource ?? "Web result",
                url: core.abstractUrl ?? "",
                description: core.abstract,
                ...(core.image && core.image.startsWith("https://")
                  ? {
                      imageUrl: core.image,
                      imageAlt: core.imageAlt ?? core.abstractSource ?? "Web result",
                      imageCredit: core.abstractSource ?? "Web search result",
                    }
                  : {}),
              },
            ]
          : []),
        ...core.relatedTopics.map((t) => ({
          title: t.text.slice(0, 120),
          url: t.url ?? "",
          description: t.text,
        })),
        ...(core.results ?? []).map((r) => ({
          title: r.title,
          url: r.url ?? "",
          description: r.snippet ?? "",
        })),
      ],
    };

    return { success: true, data, formatted, provider: "duckduckgo" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Web search failed";
    await recordToolCall(ctx.userId, {
      capabilityId: "web.search",
      provider: "duckduckgo",
      action: "web.search",
      success: false,
      inputSummary: { query },
      outputSummary: { error: message },
    });
    return { success: false, error: message };
  }
}

/**
 * Picture for the answer (Larry, 2026-12-11): when no search result
 * carries an image, resolve one topic-true picture through the
 * existing free, relevance-gated image chain (Pexels free tier when
 * keyed, otherwise keyless Openverse — FR-093 gate applies) and
 * attach it to the first result. LoremFlickr/Pollinations are
 * excluded: a lookup picture must be a real, scored photograph,
 * never generated or keyword-agnostic. Best-effort: any failure
 * leaves the text answer exactly as it was.
 */
async function ensureAnswerImage(
  response: WebSearchToolResponse,
): Promise<WebSearchToolResponse> {
  if (!response.success) return response;
  const results = response.data.results;
  if (results.length === 0 || results.some((r) => r.imageUrl)) return response;
  const target = results.find((r) => r.url) ?? results[0];
  if (!target) return response;
  try {
    const { resolveSlotImage } = await import("@/lib/site-enrich/resolver");
    const seed = [...response.data.query].reduce(
      (acc, ch) => (acc * 31 + ch.charCodeAt(0)) | 0,
      7,
    );
    const resolved = await resolveSlotImage(
      response.data.query,
      seed,
      AbortSignal.timeout(8_000),
      undefined,
      new Set(["loremflickr", "pollinations", "picsum"]),
    );
    if (resolved && resolved.url.startsWith("https://")) {
      target.imageUrl = resolved.url;
      target.imageAlt = cleanSearchText(response.data.query);
      target.imageCredit = resolved.attribution ?? resolved.provider;
    }
  } catch {
    // Picture is best-effort; the answer stands without it.
  }
  return response;
}

export async function executeWebSearch(
  ctx: UserContext,
  query: string,
): Promise<WebSearchToolResponse> {
  const perm = checkPermission(ctx, "web.search");
  if (!perm.allowed) {
    return { success: false, error: perm.message };
  }

  // Keyless fallback FIRST-CLASS: when no Brave key is configured, use
  // the shared agent-core search instead of reporting search unavailable.
  if (!isWebSearchAvailable()) {
    return ensureAnswerImage(await executeCoreWebSearch(ctx, query));
  }

  try {
    const result = await searchWeb(query);
    const formatted = formatSearchResults(result);

    await recordToolCall(ctx.userId, {
      capabilityId: "web.search",
      provider: "brave_search",
      action: "web.search",
      success: true,
      inputSummary: { query },
      outputSummary: { resultCount: result.results.length },
    });

    return ensureAnswerImage({ success: true, data: result, formatted, provider: "brave_search" });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Web search failed";
    const detail = (err as { detail?: unknown } | null)?.detail;
    await recordToolCall(ctx.userId, {
      capabilityId: "web.search",
      provider: "brave_search",
      action: "web.search",
      success: false,
      inputSummary: { query },
      outputSummary: {
        error: message,
        ...(typeof detail === "string" && detail
          ? { detail: detail.slice(0, 300) }
          : {}),
        fallback: "duckduckgo",
      },
    });

    // Fallback parity with the registry web.search path (PR #1150): a
    // configured-but-failing Brave must degrade to the keyless search,
    // not dead-end the chat. Before this, a rejected Brave key made
    // chat search strictly worse than having no key at all — the user
    // saw the raw provider error and nothing else.
    const fallback = await executeCoreWebSearch(ctx, query);
    if (fallback.success && fallback.data.results.length > 0) {
      return ensureAnswerImage(fallback);
    }
    const fallbackNote = fallback.success
      ? "the fallback search returned no results"
      : `the fallback search also failed: ${fallback.error}`;
    return { success: false, error: `${message}; ${fallbackNote}` };
  }
}

/** Max characters of fetched page content returned to chat. */
const WEB_FETCH_MAX_CHARS = 6000;

/**
 * Fetch a URL's raw content via the registry's SSRF-safe `web.fetch`
 * tool (agent-core safeFetch: scheme/host/DNS validation, redirect
 * re-validation, timeout and size caps). Structured extraction
 * callers (official store-page hours) need the page itself, not the
 * chat-clipped rendering below.
 */
export async function executeWebFetchContent(
  ctx: UserContext,
  url: string,
): Promise<WebFetchContentResponse> {
  const perm = checkPermission(ctx, "web.fetch");
  if (!perm.allowed) {
    return { success: false, error: perm.message };
  }

  try {
    const res = await executeRegistryWebTool("web.fetch", { url });
    if (!res.ok) {
      await recordToolCall(ctx.userId, {
        capabilityId: "web.fetch",
        provider: "agent_core_safe_fetch",
        action: "web.fetch",
        success: false,
        inputSummary: { url },
        outputSummary: { error: res.error },
      });
      return { success: false, error: res.error };
    }

    const fetched = unwrapRegistryPayload(res.result) as CoreSafeFetchResult;
    const content = fetched.content ?? "";

    await recordToolCall(ctx.userId, {
      capabilityId: "web.fetch",
      provider: "agent_core_safe_fetch",
      action: "web.fetch",
      success: fetched.ok !== false,
      inputSummary: { url },
      outputSummary: { status: fetched.status, chars: content.length },
    });

    if (fetched.ok === false) {
      return {
        success: false,
        error: `Fetch returned HTTP ${fetched.status}`,
      };
    }
    return {
      success: true,
      url: fetched.url || url,
      status: fetched.status,
      content,
      truncated: Boolean(fetched.truncated),
      provider: "agent_core_safe_fetch",
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Web fetch failed";
    await recordToolCall(ctx.userId, {
      capabilityId: "web.fetch",
      provider: "agent_core_safe_fetch",
      action: "web.fetch",
      success: false,
      inputSummary: { url },
      outputSummary: { error: message },
    });
    return { success: false, error: message };
  }
}

/**
 * Fetch a URL's content for chat display. Used by the chat realtime
 * path when the user asks LiTT to read a specific page.
 */
export async function executeWebFetch(
  ctx: UserContext,
  url: string,
): Promise<WebFetchToolResponse> {
  const fetched = await executeWebFetchContent(ctx, url);
  if (!fetched.success) return fetched;
  const content = fetched.content.trim();
  const clipped =
    content.length > WEB_FETCH_MAX_CHARS
      ? `${content.slice(0, WEB_FETCH_MAX_CHARS)}\n… [truncated]`
      : content;
  return {
    success: true,
    provider: "agent_core_safe_fetch",
    formatted: content
      ? `Content from ${fetched.url} (HTTP ${fetched.status}):\n\n${clipped}`
      : `I fetched ${fetched.url} (HTTP ${fetched.status}) but it returned no readable text content.`,
  };
}
