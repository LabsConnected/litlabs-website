/**
 * Simple-chat fast lane (Larry, 2026-12-15).
 *
 * A greeting or bare status check ("what's up", "are you working yet")
 * must never travel the full Studio path: heavy context building, the
 * whole conversation history, a 2,048-token output budget, and — for an
 * entitled OWNER — a paid-provider-first chain. That path failed live
 * three times in one day while the UI rotated build-stage text
 * ("Checking photos and sections…") for a message with no photos, no
 * sections, and no tools.
 *
 * This module only classifies and formats. The route sends the compact
 * prompt through the FREE fast chain (Groq → Gemini → OpenRouter free)
 * with paid providers explicitly denied, so a simple answer proves a
 * free lane is alive and can never silently spend.
 */

const SIMPLE_CHAT_PATTERNS: RegExp[] = [
  /^(hi|hii+|hello|hey|yo|sup|howdy)[!. ]*$/i,
  /^what'?s up[?!. ]*$/i,
  /^what is up[?!. ]*$/i,
  /^(are|r) you (working|there|awake|online|ready|good|ok|okay)( yet| now)?[?!. ]*$/i,
  /^you (there|working|awake|online|ready)[?!. ]*$/i,
  // Voice attention / transport checks (2026-12-18): a bare mic check is
  // a status check, not a task. Whole-message anchored like every shape
  // above, so a check-in with a command attached ("can you hear me? now
  // make the header blue") still misses and takes the normal path.
  /^(can|could) you (hear|see) me( now)?[?!. ]*$/i,
  /^are you (listening|hearing me)[?!. ]*$/i,
  /^(mic|mike) check[?!. ]*$/i,
  /^is this thing on[?!. ]*$/i,
  /^(good )?(morning|afternoon|evening)[!. ]*$/i,
  /^how are you( doing)?[?!. ]*$/i,
  /^(thanks|thank you|thx)[!. ]*$/i,
  /^(ok|okay|cool|nice|great|perfect|sounds good)[!. ]*$/i,
];

/**
 * Eligibility for the fast lane. The Studio client always sends a model
 * field (the Auto Best default included), so "model is a string" must not
 * defeat the lane — only an explicit non-auto provider/model pin, or a
 * local/BYOK category, keeps the normal path.
 */
export function isSimpleChatEligible(
  message: string,
  body: { category?: unknown; provider?: unknown; model?: unknown },
): boolean {
  if (!isSimpleChatMessage(message)) return false;
  if (body.category === "local" || body.category === "byok") return false;
  const provider = typeof body.provider === "string" ? body.provider : undefined;
  const model = typeof body.model === "string" ? body.model : undefined;
  if (provider && provider !== "auto") return false;
  if (model && model !== "auto" && body.category !== "auto") return false;
  return true;
}

/** True only for a bare greeting / status check with no task attached. */
export function isSimpleChatMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 48) return false;
  return SIMPLE_CHAT_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Compact prompt for the fast lane. Deliberately tiny: it must fit the
 * Groq free-tier per-minute token ceiling with room to spare, and it
 * must not claim more than this reply proves.
 */
export function simpleChatPrompt(message: string): string {
  return [
    "You are LiTT, Larry's AI in LiTTree LabStudios Studio.",
    "Reply naturally in one or two short sentences. No tools, no lists, no build talk unless asked.",
    "If asked whether you are working, say you are here and this chat reply came through; do not claim builds, previews, or providers beyond this reply are proven.",
    "",
    `User: ${message.trim()}`,
  ].join("\n");
}

/**
 * Named free-lane failure for the transcript. The generic
 * "We hit a snag" bubble hid which lane died; this keeps the tried
 * lanes and the last provider error, sanitized to one bounded line.
 */
export function namedFreeLaneFailure(err: unknown): string {
  const failures = (err as { failures?: Array<{ provider: string; status: number | null; message: string }> } | null)?.failures;
  if (Array.isArray(failures) && failures.length > 0) {
    const named = failures
      .map((f) => `${f.provider}${f.status ? ` ${f.status}` : ""}: ${f.message.replace(/\s+/g, " ").trim().slice(0, 120)}`)
      .join("; ");
    return `Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). ${named}`.slice(0, 640);
  }
  const raw = err instanceof Error ? err.message : String(err);
  const clean = raw.replace(/\s+/g, " ").trim().slice(0, 320);
  return `Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). ${clean}`;
}
