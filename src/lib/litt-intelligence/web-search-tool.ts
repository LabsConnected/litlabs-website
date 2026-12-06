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

/** Shape of @litt/agent-core's webSearch result (WebSearchResult). */
interface CoreWebSearchResult {
  query: string;
  answer: string | null;
  abstract: string | null;
  abstractSource: string | null;
  abstractUrl: string | null;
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

  const answer = result.answer ? cleanSearchText(result.answer) : "";
  const abstract = result.abstract ? cleanSearchText(result.abstract) : "";
  const liteResults = (result.results ?? []).filter((r) => r.title);

  // (1) Lead with the best direct answer available: the Instant
  // Answer and the abstract when the payload carries them (the old
  // shape showed both), otherwise the top lite hit's snippet trimmed
  // to a complete sentence. Before this, a lite-only result (the
  // common case for practical queries) opened with the "Sources:"
  // header and read as a raw dump.
  const leadParts = [answer, abstract].filter(
    (part, i, all) => part && all.indexOf(part) === i,
  );
  if (leadParts.length === 0) {
    const topSnippet = liteResults.find((r) => r.snippet)?.snippet;
    if (topSnippet) leadParts.push(trimToAnswerLead(topSnippet));
  }
  for (const part of leadParts) {
    if (lines.length > 0) lines.push("");
    lines.push(part);
  }

  // (2) Sources: the abstract's source, related topics, and lite hits
  // in one list, deduplicated by URL.
  const sources: Array<{
    title: string;
    snippet?: string;
    url?: string | null;
  }> = [];
  const seen = new Set<string>();
  const pushSource = (s: (typeof sources)[number]) => {
    if (s.url) {
      if (seen.has(s.url)) return;
      seen.add(s.url);
    }
    sources.push(s);
  };
  if (abstract && result.abstractUrl) {
    pushSource({
      title: cleanSearchText(result.abstractSource ?? "source"),
      url: result.abstractUrl,
    });
  }
  for (const topic of result.relatedTopics) {
    pushSource({ title: cleanSearchText(topic.text), url: topic.url });
  }
  for (const r of liteResults) {
    pushSource({
      title: cleanSearchText(r.title),
      snippet: r.snippet ? trimToAnswerLead(r.snippet, 200) : undefined,
      url: r.url,
    });
  }

  if (sources.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Sources:");
    for (const s of sources.slice(0, 5)) {
      const snippet = s.snippet ? ` — ${s.snippet}` : "";
      lines.push(
        s.url ? `• ${s.title}${snippet} (${s.url})` : `• ${s.title}${snippet}`,
      );
    }
    lines.push("");
    lines.push(searchProvenanceLine(fetchedAt));
  }

  if (lines.length === 0) {
    return `I searched the web for "${result.query}" but found no instant answer or sources to cite. Try rephrasing the question or naming a specific site.`;
  }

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
    return executeCoreWebSearch(ctx, query);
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

    return { success: true, data: result, formatted, provider: "brave_search" };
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
      return fallback;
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
 * Fetch a URL's content via the registry's SSRF-safe `web.fetch` tool
 * (agent-core safeFetch). Used by the chat realtime path when the user
 * asks LiTT to read a specific page.
 */
export async function executeWebFetch(
  ctx: UserContext,
  url: string,
): Promise<WebFetchToolResponse> {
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
    const content = (fetched.content ?? "").trim();
    const clipped =
      content.length > WEB_FETCH_MAX_CHARS
        ? `${content.slice(0, WEB_FETCH_MAX_CHARS)}\n… [truncated]`
        : content;

    await recordToolCall(ctx.userId, {
      capabilityId: "web.fetch",
      provider: "agent_core_safe_fetch",
      action: "web.fetch",
      success: true,
      inputSummary: { url },
      outputSummary: { status: fetched.status, chars: content.length },
    });

    return {
      success: true,
      provider: "agent_core_safe_fetch",
      formatted: content
        ? `Content from ${fetched.url} (HTTP ${fetched.status}):\n\n${clipped}`
        : `I fetched ${fetched.url} (HTTP ${fetched.status}) but it returned no readable text content.`,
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
