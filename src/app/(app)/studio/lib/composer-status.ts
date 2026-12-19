/**
 * composer-status — the ONE status derivation for the C+ smart
 * composer (Larry, 2026-12-19; C+ refinement of his option-C pick).
 *
 * Before C+, Studio carried THREE status surfaces that could
 * contradict each other — the chat "Thinking…" card, the composer
 * recording strip, and the Operator header line ("Operator ·
 * Complete" over a failed run). C+ deletes all three: the composer
 * box carries a single status header row, driven by this one pure
 * derivation from the existing state sources (voice session, chat
 * busy flag, execution store, send error). No new state is invented
 * here — the header displays the same truth the surfaces it
 * replaces read, in exactly one place.
 *
 * Labels are the settled Pro HD reference labels:
 * "Listening… speak now" / "Thinking…" / "Speaking…" /
 * "Building your site…" / "Done" / "Couldn't respond."
 */

export type ComposerStatus =
  | { kind: "idle" }
  | { kind: "failed"; detail: string }
  | { kind: "listening" }
  | { kind: "speaking" }
  | { kind: "thinking"; label: string }
  | { kind: "building"; label: string }
  | { kind: "paused"; detail: string };

export interface ComposerStatusInput {
  /** The composer's rejected-send reason, when one is showing. */
  sendError: string | null;
  /** VoiceSessionContext voiceState. */
  voiceState: string;
  /** True while spoken output is playing (voiceOutputState). */
  voiceSpeaking: boolean;
  /** Voice conversation mode is engaged. */
  conversationMode: boolean;
  /** The session's plain-language mic status line, when set. */
  micStatus: string | null;
  /** A voice error message is present (suppresses the paused row). */
  voiceErrorPresent: boolean;
  /** A chat turn is in flight (conversation busy). */
  busy: boolean;
  /** The execution store reports a live run. */
  runActive: boolean;
  /** The execution store's current phase, when a run is live. */
  runPhase: string | null;
  /** STATUS_LABELS text for transitional voice states. */
  voicePhaseLabel: string;
}

/** Execution phases that are BUILD work (green progress line). */
export const BUILD_PHASES: ReadonlySet<string> = new Set([
  "inspecting",
  "creating",
  "editing",
  "running",
  "testing",
  "verifying",
  "deploying",
]);

const LISTENING_STATES: ReadonlySet<string> = new Set([
  "listening",
  "user_speaking",
]);

const THINKING_VOICE_STATES: ReadonlySet<string> = new Set([
  "requesting_permission",
  "connecting",
  "processing",
  "sending",
]);

export function deriveComposerStatus(input: ComposerStatusInput): ComposerStatus {
  // A rejected send outranks everything: it is the newest truth and
  // it must be the ONLY error on screen (C+: one error, plain
  // words, Retry + dismiss in the header).
  if (input.sendError) {
    return { kind: "failed", detail: input.sendError };
  }
  if (LISTENING_STATES.has(input.voiceState)) {
    return { kind: "listening" };
  }
  if (input.voiceSpeaking || input.voiceState === "assistant_speaking") {
    return { kind: "speaking" };
  }
  if (input.runActive && input.runPhase && BUILD_PHASES.has(input.runPhase)) {
    return { kind: "building", label: "Building your site…" };
  }
  if (
    input.busy ||
    input.runActive ||
    THINKING_VOICE_STATES.has(input.voiceState)
  ) {
    const transitional = THINKING_VOICE_STATES.has(input.voiceState) && !input.busy && !input.runActive;
    return {
      kind: "thinking",
      label: transitional && input.voicePhaseLabel ? input.voicePhaseLabel : "Thinking…",
    };
  }
  // Paused voice conversation (or a paused dictation): the strip
  // that used to carry this line is gone, so the header carries it.
  if (
    input.voiceState === "idle" &&
    (input.conversationMode || (input.micStatus && !input.voiceErrorPresent))
  ) {
    return {
      kind: "paused",
      detail: input.micStatus ?? "Voice conversation paused — tap the orb to continue.",
    };
  }
  return { kind: "idle" };
}
