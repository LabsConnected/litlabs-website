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
 */

const BRAIN_WEBHOOK_URL =
  "https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader";
const BRAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const BRAIN_FETCH_TIMEOUT_MS = 4000;
// The Brain core is intentionally short (a few thousand characters in
// practice); the cap only guards against a runaway response.
const BRAIN_MAX_CHARS = 20000;

let cache: { text: string; fetchedAt: number } | null = null;

/** Test-only hook: clear the in-memory Brain cache between cases. */
export function __resetBrainContextCacheForTests(): void {
  cache = null;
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
        for (const field of ["text", "brain", "content", "output", "data"]) {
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
  if (!key) return null;

  if (cache && now - cache.fetchedAt < BRAIN_CACHE_TTL_MS) {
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
    if (!response.ok) return null;
    const text = extractBrainText(await response.text());
    if (!text) return null;
    cache = { text, fetchedAt: now };
    return text;
  } catch {
    return null;
  }
}
