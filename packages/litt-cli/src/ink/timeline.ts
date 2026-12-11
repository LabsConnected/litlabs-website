/**
 * Timeline — chronological interleaving of the conversation and the
 * runtime activity that produced it.
 *
 * The cockpit used to show every tool event in one pinned feed at the
 * bottom. That is not the conversation's history: scrolling up showed
 * answers with no record of what ran to produce them, and the live feed
 * only ever described the newest turn.
 *
 * This module attributes each activity entry to the assistant turn whose
 * window contains it:
 *
 *   assistant message ts ──────────────► next message ts
 *        (this turn's tool calls, checks, edits)
 *
 * The window is opened by the assistant message's own timestamp and
 * closed by the next message (the user's next turn), so attribution is
 * derived from real timestamps — never guessed, never reassigned.
 *
 * The newest turn is deliberately EXCLUDED: its activity is rendered by
 * the live ActivityStream, and attributing it here as well would print
 * every event twice.
 */

import type { ActivityEntry, ChatMessage } from "./cockpit-store.js";

/**
 * Attribute activity entries to the assistant turns that produced them.
 *
 * Returns a map of message id → entries in timestamp order. Empty turns
 * are absent (no row is reserved for a turn with no activity).
 */
export function activitiesByTurn(
  messages: ChatMessage[],
  events: ActivityEntry[],
): Map<string, ActivityEntry[]> {
  const byTurn = new Map<string, ActivityEntry[]>();
  if (messages.length === 0 || events.length === 0) return byTurn;

  // The LAST message is the live turn — its feed is the ActivityStream's
  // job. Everything before it is settled history.
  const settledCount = Math.max(0, messages.length - 1);
  for (let i = 0; i < settledCount; i++) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const start = message.ts;
    const end = messages[i + 1]?.ts ?? Number.POSITIVE_INFINITY;
    if (!(end > start)) continue;
    const mine = events.filter((entry) => entry.ts >= start && entry.ts < end);
    if (mine.length > 0) byTurn.set(message.id, mine);
  }
  return byTurn;
}

/** Rows an activity row occupies: always exactly one, never wrapped. */
export const TURN_ACTIVITY_ROW = 1;

/** Entries shown when a settled turn's activity is expanded (Ctrl+O). */
export const TURN_ACTIVITY_EXPANDED_MAX = 4;

/**
 * Rows a turn's activity block occupies. MUST match the renderer in
 * shell/transcript.tsx exactly:
 *
 *   collapsed (default)  1 row  — "→ 3 actions · Ctrl+O to show"
 *   expanded (Ctrl+O)    1 row  + up to 4 single-row entries
 *
 * Pure, so the layout budget and the rendered frame can never disagree.
 */
export function turnActivityRows(
  entries: ActivityEntry[],
  details: boolean,
): number {
  if (entries.length === 0) return 0;
  if (!details) return TURN_ACTIVITY_ROW;
  return TURN_ACTIVITY_ROW + Math.min(TURN_ACTIVITY_EXPANDED_MAX, entries.length);
}

/** One-line label for a settled turn's activity block. */
export function turnActivitySummary(entries: ActivityEntry[]): string {
  if (entries.length === 0) return "";
  const last = entries[entries.length - 1];
  const text = (last.text ?? "").trim();
  const count = `${entries.length} action${entries.length === 1 ? "" : "s"}`;
  return text ? `${count} · ${text}` : count;
}
