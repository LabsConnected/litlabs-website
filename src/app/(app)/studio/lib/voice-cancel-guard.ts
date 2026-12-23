/**
 * Cancel-source tagging + the voice-session cancel guard (voice round 3,
 * Dec 22, 2026).
 *
 * Railway logs proved Larry's Dec 22 voice retest turns were killed by
 * four hits on the conversation cancel endpoint from his phone client.
 * The endpoint's only client caller is useCanonicalConversation's
 * cancel(), and auditing every in-repo invocation showed each one
 * traces to a visible Stop control — but the invocation carried no
 * source, so which control fired (and whether any programmatic path
 * fired) is unprovable after the fact. Two structural fixes live here:
 *
 *  1. TAG — every cancel carries a source naming the control that
 *     invoked it. The cancel route logs the source inside its
 *     message:execution_cancel_requested line, so the next occurrence
 *     is attributable from server logs alone. Callers that pass no
 *     source are "untagged" — older clients stay distinguishable from
 *     tagged ones.
 *
 *  2. GUARD — while a voice session is live, only a deliberate press
 *     on a visible Stop control (one of the deliberate sources below)
 *     may cancel the in-flight turn. An untagged or programmatic
 *     invocation during a live voice session is refused: the voice
 *     layer's own controls may end the session, but nothing indirect
 *     may kill the turn. Outside a voice session, untagged and
 *     programmatic cancels keep their historical behavior.
 *
 * The voice session context mirrors its live state into this module
 * (setConversation is its single choke point, and an approval pause
 * still counts as live — the session is suspended, not ended), because
 * the conversation hook sits outside the voice provider's React
 * subtree and cannot read the context synchronously inside cancel().
 */

export type ConversationCancelSource =
  | "composer_stop"
  | "status_header_stop"
  | "operator_stop"
  | "litt_live_stop"
  | `programmatic:${string}`
  | "untagged";

/** Sources that can only originate from a deliberate press on a
 *  visible Stop-labeled control. */
const DELIBERATE_CANCEL_SOURCES: ReadonlySet<string> = new Set([
  "composer_stop",
  "status_header_stop",
  "operator_stop",
  "litt_live_stop",
]);

export function isDeliberateCancelSource(source: string): boolean {
  return DELIBERATE_CANCEL_SOURCES.has(source);
}

/**
 * The guard: a cancel is blocked exactly when a voice session is live
 * AND the source is not a deliberate Stop press. Deliberate Stop keeps
 * working in typed and voice modes alike; with no voice session live,
 * nothing is blocked.
 */
export function shouldBlockCancelDuringVoiceSession(
  source: string,
  voiceSessionLive: boolean,
): boolean {
  return voiceSessionLive && !isDeliberateCancelSource(source);
}

let voiceSessionLive = false;

/** Mirror of the voice session's live state, written by
 *  VoiceSessionContext.setConversation (live = conversation mode on,
 *  or paused at an approval gate mid-session). */
export function setVoiceSessionLiveForCancelGuard(live: boolean): void {
  voiceSessionLive = live;
}

export function isVoiceSessionLiveForCancelGuard(): boolean {
  return voiceSessionLive;
}

export function resetVoiceCancelGuardForTests(): void {
  voiceSessionLive = false;
}
