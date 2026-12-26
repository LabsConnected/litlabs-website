/**
 * LiTT Brain caller wiring (Studio chat).
 *
 * On each Studio chat turn the server fetches the current Brain text from
 * the n8n Brain Reader webhook and prepends it to that turn's system
 * context, so Studio answers from the one shared Brain.
 *
 * Fail-safe by design: if the LITT_BRAIN_KEY env var is unset, the fetch
 * fails, times out, or returns a non-200, this returns null and the turn
 * proceeds exactly as it did before this wiring existed — no user-visible
 * error, no retry, no paid fallback.
 *
 * The key is read only from the LITT_BRAIN_KEY environment variable at
 * runtime. It is never logged, persisted, or sent anywhere except as the
 * X-LiTT-Brain-Key header on this one webhook call.
 *
 * Proof signal: because the fallback is silent, each call logs one
 * structured line so the server logs can prove whether the Brain actually
 * answered — `brain_context_loaded` (character count + cache flag) on
 * success, or `brain_context_unavailable` with a reason category on
 * fallback. The Brain text itself and the key are never logged.
 */

const BRAIN_WEBHOOK_URL =
  "https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader";
const BRAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const BRAIN_FETCH_TIMEOUT_MS = 4000;
// Free-lane budget (2026-12-26 live failure): Groq free caps a request
// at 8,000 tokens; brain text at the old 20k-char cap pushed a Studio
// turn to an estimated 9,613 tokens, Groq 413'd, Gemini 401'd and
// OpenRouter-free 429'd — the whole turn died. Cap brain text hard and
// fit the assembled block to the remaining prompt budget.
const BRAIN_MAX_CHARS = 6000;

/**
 * Trim a brain block so baseChars + block fits the free-lane prompt
 * budget (estimated tokens, chars/4 × 1.2 safety, matching llm.ts).
 * Returns "" when no room — the turn proceeds without brain context
 * rather than failing every free provider.
 */
/**
 * Input budget: 8,000 free-lane ceiling minus an 800-token reply
 * allowance. The provider guard clamps declared output to whatever
 * room remains (floor 256), so reserving 1,500 dropped Brain context
 * from requests Groq could have carried (PR #1378 review).
 */
export const BRAIN_PROMPT_BUDGET_TOKENS = 7400;

/**
 * Lane estimators differ and the fit must match the guard that will
 * judge the request (round 3 budget audit):
 * - V1 (llm.ts groqMaxTokensForRequest): chars/4 x 1.2 safety.
 * - V2 (llm-tool-calling ceiling): chars/4, NO safety factor (the
 *   1.2 factor there applies only to context-window checks).
 * Charging V2 the V1 factor dropped Brain from requests Groq's V2
 * guard would have carried.
 */
export const V1_ESTIMATE_SAFETY_FACTOR = 1.2;
export const V2_ESTIMATE_SAFETY_FACTOR = 1.0;

/**
 * Round 4: NO fixed V2 tool reserve. The full catalog serializes to
 * ~38k chars — more than the whole free-lane target — so reserving it
 * made fitBrainBlock keep the full Brain block on every V2 turn, and
 * Groq then skipped turns whose ACTUAL filtered tool set (permissions,
 * health, run type) would have fit with Brain trimmed. The loop now
 * trims Brain against the serialized tools it really offers
 * (trimBrainForToolRequest below, called from agent-loop-v2).
 */

export function estimatePromptTokens(
  chars: number,
  safetyFactor = V1_ESTIMATE_SAFETY_FACTOR,
): number {
  return Math.ceil((chars / 4) * safetyFactor);
}

export function fitBrainBlock(
  block: string,
  baseChars: number,
  maxEstimatedTokens = BRAIN_PROMPT_BUDGET_TOKENS,
  safetyFactor = V1_ESTIMATE_SAFETY_FACTOR,
): string {
  if (!block) return "";
  const maxChars = Math.floor((maxEstimatedTokens * 4) / safetyFactor);
  if (baseChars + block.length <= maxChars) return block;
  if (baseChars < maxChars) return block.slice(0, maxChars - baseChars);
  // Base alone is over the reply-allowance target but may still be
  // ADMITTED by Groq: its guard clamps declared output to the room
  // left (floor 256 tokens), so dropping Brain entirely admits the
  // free lane whenever the base fits ceiling-minus-256. Free-first:
  // a Groq answer without Brain beats a skipped Groq turn.
  const ceiling = Number(process.env.GROQ_REQUEST_TOKEN_CEILING) || 8_000;
  const hardChars = Math.floor(((ceiling - 256) * 4) / safetyFactor);
  if (baseChars <= hardChars) return "";
  // Base alone busts even hard admission: Groq skips either way, so
  // keep Brain whole for the larger-context lanes carrying the turn.
  return block;
}

/**
 * Re-fit an ASSEMBLED prompt (V1 lane after auto-inspection results and
 * nudges are injected) by shrinking only the brain block inside it.
 * Counts the complete outgoing request, not the pre-inspection base.
 * If the prompt is over budget even without brain text, brain is dropped
 * entirely and the provider-layer guard owns the rest — never truncate
 * the user's message or history here.
 */
export function trimBrainFromPrompt(
  prompt: string,
  brainBlock: string,
  maxEstimatedTokens = BRAIN_PROMPT_BUDGET_TOKENS,
): string {
  const maxChars = Math.floor((maxEstimatedTokens * 4) / 1.2);
  if (prompt.length <= maxChars) return prompt;
  let out = prompt;
  if (brainBlock && out.includes(brainBlock)) {
    const fitted = fitBrainBlock(brainBlock, out.length - brainBlock.length, maxEstimatedTokens);
    out = out.replace(brainBlock, fitted);
  }
  if (out.length <= maxChars) return out;
  // Still over: the V1 auto-inspection block (files.read alone can add
  // 8,000 chars) landed after the initial fit. Cap THAT block — never
  // the user's message or history — so a request that fits the free
  // ceiling is not skipped by Groq (PR #1378 review).
  const marker = "=== LiTT AUTO-INSPECTION RESULTS";
  const start = out.indexOf(marker);
  if (start === -1) return out;
  const userIdx = out.indexOf("\nUser:", start);
  const end = userIdx === -1 ? out.length : userIdx;
  const excess = out.length - maxChars;
  const blockLen = end - start;
  const note = "\n[inspection results truncated to fit the free provider budget]\n";
  const keep = Math.max(0, blockLen - excess - note.length);
  const capped = out.slice(start, start + keep) + note;
  return out.slice(0, start) + capped + out.slice(end);
}

/**
 * Trim the Brain block inside a V2 system prompt against the ACTUAL
 * request the provider guard will judge: non-Brain prompt + messages
 * + the serialized tool definitions really offered this run (after
 * permission/health/run-type filtering in the loop). otherChars is
 * messages + serialized tools, counted by the caller exactly as
 * llm-tool-calling counts them (chars/4 flat).
 */
export function trimBrainForToolRequest(
  systemPrompt: string,
  brainBlock: string,
  otherChars: number,
): string {
  if (!brainBlock || !systemPrompt.includes(brainBlock)) return systemPrompt;
  const baseChars = systemPrompt.length - brainBlock.length + otherChars;
  const fitted = fitBrainBlock(
    brainBlock,
    baseChars,
    BRAIN_PROMPT_BUDGET_TOKENS,
    V2_ESTIMATE_SAFETY_FACTOR,
  );
  return systemPrompt.replace(brainBlock, fitted);
}

let cache: { text: string; fetchedAt: number } | null = null;

/** Test-only hook: clear the in-memory Brain cache between cases. */
export function __resetBrainContextCacheForTests(): void {
  cache = null;
}

type BrainFallbackReason =
  | "key_unset"
  | "timeout"
  | "http_error"
  | "empty"
  | "fetch_error";

/** Proof signal: the Brain answered. Metadata only — never the text. */
function logBrainLoaded(chars: number, cacheHit: boolean): void {
  console.error(
    JSON.stringify({
      message: "brain_context_loaded",
      event: "brain_context_loaded",
      chars,
      cacheHit,
    }),
  );
}

/** Proof signal: the Brain did not answer. Reason category only. */
function logBrainFallback(
  reason: BrainFallbackReason,
  status?: number,
): void {
  console.error(
    JSON.stringify({
      message: "brain_context_unavailable",
      event: "brain_context_unavailable",
      reason,
      ...(status !== undefined ? { status } : {}),
    }),
  );
}

function isTimeoutError(error: unknown): boolean {
  // Fetch aborts surface as DOMException, which is not an Error subclass
  // in every runtime — check the name on any object instead.
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function extractBrainText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // The webhook may answer with plain text or with a JSON envelope.
  // Accept both; never throw on an unexpected shape.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim() ? parsed.slice(0, BRAIN_MAX_CHARS) : null;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const field of [
          "systemPromptPrefix",
          "system_prompt_prefix",
          "text",
          "brain",
          "content",
          "output",
          "data",
        ]) {
          const value = record[field];
          if (typeof value === "string" && value.trim()) {
            return value.slice(0, BRAIN_MAX_CHARS);
          }
        }
      }
      // Unknown JSON shape: fall through and treat the raw body as text
      // only if it is not JSON-looking after all — otherwise bail out so
      // a malformed envelope never lands in the prompt verbatim.
      return null;
    } catch {
      return null;
    }
  }
  return trimmed.slice(0, BRAIN_MAX_CHARS);
}

/**
 * Return the current Brain text, or null when the Brain is unavailable
 * for any reason. Never throws.
 */
export async function getBrainContextText(
  now: number = Date.now(),
): Promise<string | null> {
  const key = process.env.LITT_BRAIN_KEY;
  if (!key) {
    logBrainFallback("key_unset");
    return null;
  }

  if (cache && now - cache.fetchedAt < BRAIN_CACHE_TTL_MS) {
    logBrainLoaded(cache.text.length, true);
    return cache.text;
  }

  try {
    const response = await fetch(BRAIN_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-LiTT-Brain-Key": key,
      },
      body: JSON.stringify({ source: "studio-chat" }),
      signal: AbortSignal.timeout(BRAIN_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      logBrainFallback("http_error", response.status);
      return null;
    }
    const text = extractBrainText(await response.text());
    if (!text) {
      logBrainFallback("empty");
      return null;
    }
    cache = { text, fetchedAt: now };
    logBrainLoaded(text.length, false);
    return text;
  } catch (error) {
    logBrainFallback(isTimeoutError(error) ? "timeout" : "fetch_error");
    return null;
  }
}
