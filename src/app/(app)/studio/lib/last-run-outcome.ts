/**
 * Settled-run truth derived from the persisted conversation.
 *
 * The execution store (useExecutionStore) is fed by live SSE events only —
 * after a reload it is empty and every surface reading it reports
 * Idle / "No activity yet", even when the conversation's last run failed
 * minutes ago. The persisted messages are the durable record: the latest
 * settled assistant message IS the last run's outcome.
 *
 * These helpers are the one derivation every post-reload surface (header
 * pill, operator bar, Activity tab) uses, so they can never disagree
 * with the transcript the user is looking at.
 */

import type { ChatMessage } from "../stores/useStudioAgentStore";

export type RunOutcome = "failed" | "completed";

/**
 * Minimal settled-message shape shared by the UI transcript messages
 * (useStudioAgentStore) and the canonical store messages
 * (useConversationStore) — the scan below only ever reads these fields,
 * so both message families feed the ONE derivation.
 */
type SettledMessageLike = {
  role: string;
  status?: string | null;
  content?: string | null;
  /** Message creation time — ms epoch (UI messages) or ISO string
   *  (canonical store messages). Optional: older records may lack it. */
  createdAt?: number | string | null;
};

/** Normalize a message's creation time to ms epoch, or null. */
function toSettledAtMs(createdAt: number | string | null | undefined): number | null {
  if (typeof createdAt === "number") return Number.isFinite(createdAt) ? createdAt : null;
  if (typeof createdAt === "string") {
    const parsed = Date.parse(createdAt);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** The latest settled run in one message list, with its raw content. */
function scanLatestSettled(
  messages: readonly SettledMessageLike[],
): { outcome: RunOutcome; content: string; settledAt: number | null } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") continue;
    if (message.status === "failed") {
      return { outcome: "failed", content: message.content ?? "", settledAt: toSettledAtMs(message.createdAt) };
    }
    if (message.status === "completed") {
      return { outcome: "completed", content: message.content ?? "", settledAt: toSettledAtMs(message.createdAt) };
    }
  }
  return null;
}

export type ToolActivityRecord = {
  toolId: string;
  success?: boolean;
  summary: string;
};

/**
 * Whether a successful file save supersedes a settled run failure
 * (Duet defect #4, 2026-12-17: after a good hand-edit save, the header
 * still showed the earlier run's "Failed" as if it were the current
 * state). A save that landed AFTER the failed run settled is newer
 * truth about the workspace than the failure record — the pill must
 * clear. A save from before (or with no usable timestamps) never
 * clears anything.
 */
export function failureSupersededBySave(
  failedAt: number | null,
  lastSaveAt: number | null,
): boolean {
  return failedAt !== null && lastSaveAt !== null && lastSaveAt > failedAt;
}

/**
 * The outcome of the most recent SETTLED run in the conversation.
 * Streaming/pending messages are skipped — a run in flight has no
 * outcome yet (live surfaces own that state). Returns null when no
 * assistant message has settled.
 */
export function latestRunOutcome(
  messages: readonly ChatMessage[],
): RunOutcome | null {
  return scanLatestSettled(messages)?.outcome ?? null;
}

/**
 * When the most recent settled run in one message list finished (ms
 * epoch), or null when it carries no usable timestamp.
 *
 * FR-076: settled outcomes are persisted HISTORY. Status surfaces that
 * show a past failure on open must date it — a bare red "Failed" reads
 * as the present state, a dated one reads as that run's record. This is
 * the timestamp those surfaces render beside the outcome; it changes
 * nothing about the outcome derivation itself.
 */
export function latestRunSettledAt(
  messages: readonly SettledMessageLike[],
): number | null {
  return scanLatestSettled(messages)?.settledAt ?? null;
}

/**
 * The project-level counterpart of latestRunSettledAt, following the
 * same recency-ordered scan as projectLastRun: the first message set
 * with a settled run dates the project's last run.
 */
export function projectLastRunSettledAt(
  messageSets: readonly (readonly SettledMessageLike[] | undefined)[],
): number | null {
  for (const messages of messageSets) {
    if (!messages) continue;
    const settled = scanLatestSettled(messages);
    if (settled) return settled.settledAt;
  }
  return null;
}

/**
 * Compact date + time for a settled run's record — e.g. "Dec 5 · 2:41 PM".
 * Used by every surface that frames a persisted outcome as history
 * (header pill, operator bar, transcript work log) so the dating reads
 * the same everywhere.
 */
export function formatRunTimestamp(settledAt: number): string {
  const date = new Date(settledAt);
  if (Number.isNaN(date.getTime())) return "";
  const day = date.toLocaleDateString([], { month: "short", day: "numeric" });
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `${day} · ${time}`;
}

export interface ProjectRunTruth {
  outcome: RunOutcome;
  /** Why the run failed — the failed message's own words, bounded. Null
   *  for a completed run or a failure that carried no explanation. */
  failureNote: string | null;
}

const FAILURE_NOTE_MAX = 220;

/**
 * Raw internal/provider error text must never headline the preview
 * strip (Larry's 2026-12-11 paste: "Starter template — the last build
 * failed: User not found" — a dead provider key's 401 body, alarming
 * and meaningless to him). Known raw shapes map to plain words; the
 * transcript work log keeps the detailed record.
 */
const RAW_FAILURE_NOTES: ReadonlyArray<{ re: RegExp; note: string }> = [
  {
    re: /^user not found\.?$/i,
    note: "an AI provider sign-in failed, so the build could not run.",
  },
  {
    re: /\b(401|403|unauthorized|invalid api key|authentication failed)\b/i,
    note: "an AI provider sign-in failed, so the build could not run.",
  },
  {
    re: /\b(429|rate limit|quota|insufficient credits?)\b/i,
    note: "the AI providers were at their limits, so the build could not run.",
  },
  {
    re: /\b(500|502|503|504|internal server error|bad gateway|service unavailable)\b/i,
    note: "a provider error stopped the build before it finished.",
  },
];

function toFailureNote(content: string): string | null {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  for (const { re, note } of RAW_FAILURE_NOTES) {
    if (re.test(collapsed)) return note;
  }
  return collapsed.length > FAILURE_NOTE_MAX
    ? `${collapsed.slice(0, FAILURE_NOTE_MAX)}…`
    : collapsed;
}

/**
 * The PROJECT's last run truth, across its conversations.
 *
 * Wave-3 Finding 3 (Larry's screenshot, 2026-11-10): the header derived
 * run outcome from the OPEN conversation only, so a fresh conversation
 * in a project whose only build had failed headlined a green "Ready".
 * The project header must reflect the project's last run when the open
 * conversation has none of its own.
 *
 * `messageSets` are given in recency order — the open conversation
 * first, then the project's other conversations (the list is already
 * updated_at-desc). The first set with a settled run IS the project's
 * last run; every set is judged by the same scanLatestSettled
 * derivation as latestRunOutcome, so surfaces can never disagree.
 * Sets whose messages are not loaded yet are skipped — callers load
 * them (bounded) and re-derive.
 */
export function projectLastRun(
  messageSets: readonly (readonly SettledMessageLike[] | undefined)[],
): ProjectRunTruth | null {
  for (const messages of messageSets) {
    if (!messages) continue;
    const settled = scanLatestSettled(messages);
    if (!settled) continue;
    return {
      outcome: settled.outcome,
      failureNote: settled.outcome === "failed" ? toFailureNote(settled.content) : null,
    };
  }
  return null;
}

/**
 * The most recent run that left execution evidence (recorded tool
 * activity), with its outcome and the factual per-step records.
 * Conversational replies carry no evidence and are skipped — a chat
 * reply is not a run. Returns null when no run has recorded activity.
 */
export function latestRunActivity(
  messages: readonly ChatMessage[],
): { outcome: RunOutcome; records: ToolActivityRecord[] } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") continue;
    if (message.status !== "failed" && message.status !== "completed") {
      continue;
    }
    const records = message.toolActivity ?? [];
    if (records.length === 0 && !message.execution) continue;
    return { outcome: message.status, records };
  }
  return null;
}
