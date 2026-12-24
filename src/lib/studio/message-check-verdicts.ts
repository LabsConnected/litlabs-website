/**
 * Check-verdict read-back for the Studio transcript (builder bounded
 * package item 4: verdict persistence, Runs 15/16).
 *
 * A completed build run can settle "completed" while its Completeness
 * or Brief gallery checks failed. Live, those verdicts ride the SSE
 * stream as build_result events and the result card reads them from
 * the execution store — but message storage carries no toolActivity,
 * so a reload seeded the terminal phase with no check events and the
 * card came back as an unqualified "Site ready!" over failed checks.
 *
 * The durable record that DOES hold the verdicts is the action run's
 * event log: progress-event-persistence writes every build_result as
 * an agent.status action_event with { kind: "build_result", check,
 * passed }. This module pairs terminal runs back onto the terminal
 * assistant messages they produced (same temporal pairing discipline
 * as message-failure-reason) and extracts the check verdicts as
 * toolActivity records in the exact shape the live stream produced,
 * so the messages GET can re-attach them on every load and the
 * client's reload seeding renders the same verdict card the live
 * run showed.
 */

export interface CheckVerdictMessage {
  id: string;
  role: string;
  status: string;
  createdAt: string;
  updatedAt?: string | null;
  toolActivity?: Array<{ toolId: string; success?: boolean; summary: string }> | null;
}

export interface CheckVerdictRun {
  id: string;
  status: string;
  createdAt: string;
}

export interface CheckVerdictEvent {
  payload?: Record<string, unknown> | null;
}

export type CheckVerdictRecord = {
  toolId: string;
  success: boolean;
  summary: string;
};

/**
 * Bound the read-back cost of one messages GET: verdicts are fetched
 * per paired run, so only the most recent terminal messages are
 * paired. The result card reads the latest run; older history beyond
 * this window keeps its transcript text without check records.
 */
export const MAX_VERDICT_MESSAGES = 20;

/** Same pairing tolerance as the failure-reason read-back. */
const RUN_MESSAGE_TOLERANCE_MS = 60_000;

/**
 * Extract check verdicts from a run's durable events, in event order,
 * in the live stream's toolActivity shape (`<check>: passed|failed`).
 * Non-check events and malformed payloads are skipped; a check that
 * ran more than once keeps every result, matching the live record.
 */
export function checkVerdictsFromEvents(
  events: CheckVerdictEvent[],
): CheckVerdictRecord[] {
  const verdicts: CheckVerdictRecord[] = [];
  for (const event of events) {
    const payload = event.payload;
    if (!payload || payload.kind !== "build_result") continue;
    const check = payload.check;
    const passed = payload.passed;
    if (typeof check !== "string" || !check.trim()) continue;
    if (typeof passed !== "boolean") continue;
    verdicts.push({
      toolId: check,
      success: passed,
      summary: `${check}: ${passed ? "passed" : "failed"}`,
    });
  }
  return verdicts;
}

/**
 * Pair terminal runs (completed/failed) with the terminal assistant
 * messages they produced. Returns messageId → runId.
 *
 * No saved identity links a run to its assistant message, so pairing
 * is temporal (see message-failure-reason for the full rationale):
 * walk runs chronologically and give each run to the still-unmatched
 * message of the SAME terminal status created closest to it inside
 * the message's lifetime window. Status must match — a completed
 * run's verdicts never attach to a failed message or the reverse.
 * Messages that already carry toolActivity are left alone. Each run
 * and each message is used at most once; unmatched runs are dropped
 * rather than mis-attached.
 */
export function checkVerdictRunByMessageId(
  messages: CheckVerdictMessage[],
  runs: CheckVerdictRun[],
): Map<string, string> {
  const terminalMessages = messages
    .filter(
      (m) =>
        m.role === "assistant" &&
        (m.status === "completed" || m.status === "failed") &&
        !(m.toolActivity && m.toolActivity.length > 0),
    )
    .slice(-MAX_VERDICT_MESSAGES);
  const terminalRuns = runs
    .filter((r) => r.status === "completed" || r.status === "failed")
    .slice()
    .sort(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
    );

  const usedMessageIds = new Set<string>();
  const pairs = new Map<string, string>();
  for (const run of terminalRuns) {
    const runAt = Date.parse(run.createdAt);
    if (!Number.isFinite(runAt)) continue;
    let best: CheckVerdictMessage | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    let bestStart = Number.NEGATIVE_INFINITY;
    for (const message of terminalMessages) {
      if (usedMessageIds.has(message.id)) continue;
      if (message.status !== run.status) continue;
      const msgStart = Date.parse(message.createdAt);
      const msgEnd = Date.parse(message.updatedAt ?? message.createdAt);
      if (Number.isFinite(msgStart) && runAt < msgStart - RUN_MESSAGE_TOLERANCE_MS) continue;
      if (Number.isFinite(msgEnd) && runAt > msgEnd + RUN_MESSAGE_TOLERANCE_MS) continue;
      const delta = Number.isFinite(msgStart) ? Math.abs(msgStart - runAt) : 0;
      if (
        delta < bestDelta ||
        (delta === bestDelta &&
          (msgStart > bestStart || (msgStart === bestStart && best !== null && message.id > best.id)))
      ) {
        best = message;
        bestDelta = delta;
        bestStart = msgStart;
      }
    }
    if (best) {
      usedMessageIds.add(best.id);
      pairs.set(best.id, run.id);
    }
  }
  return pairs;
}
