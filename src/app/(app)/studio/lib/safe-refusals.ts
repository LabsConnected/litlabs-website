import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";

/**
 * Safe coded refusals (walk2 D2, 2026-12-19).
 *
 * Some server refusals are plain, honest explanations the user is
 * meant to read word for word — the TOOL_EXECUTION_UNAVAILABLE 409
 * carries the host-execution message ("Opening a GitHub repo as a
 * live workspace needs a secure sandbox, which the hosted service
 * doesn't have yet…"). The phone chat banner used to replace EVERY
 * send error with "We hit a snag, try again." under the mobile card
 * rule, which swallowed exactly that explanation on the surface
 * where Larry hit it (a build ask in the home project on his phone
 * showed only "We hit a snag.").
 *
 * This module is the one allowlist both the banner and the
 * transcript's failure labels consult: a refusal whose CODE is
 * listed here (carried alongside the error text by the conversation
 * hook), or whose text carries a known plain explanation, renders
 * verbatim on every surface. Everything else keeps the generic
 * treatment — raw provider errors, stack text, and unknown codes
 * are never shown raw.
 */
export const SAFE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "TOOL_EXECUTION_UNAVAILABLE",
]);

/** True when a server refusal code is approved for plain display. */
export function isSafeRefusalCode(code: string | null | undefined): boolean {
  return typeof code === "string" && SAFE_REFUSAL_CODES.has(code);
}

/**
 * The plain explanation inside a free-text failure reason, when the
 * reason carries one (a failed run's persisted reason can embed the
 * host-execution message). Returns the canonical message so the UI
 * shows exactly the approved words, or null when the reason carries
 * no approved explanation.
 */
export function safeRefusalText(text: string | null | undefined): string | null {
  if (!text) return null;
  if (text.includes(HOST_EXECUTION_UNAVAILABLE_MESSAGE)) {
    return HOST_EXECUTION_UNAVAILABLE_MESSAGE;
  }
  return null;
}
