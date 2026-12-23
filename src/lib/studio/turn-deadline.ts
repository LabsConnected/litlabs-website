/**
 * Turn deadlines for Studio chat sends.
 *
 * Plain conversation keeps Larry's 2026-12-13 ruling: a hard 90-second
 * cap, no five-minute thinking. Execution turns (build/edit runs that
 * write files through the agent loop) cannot fit in 90 seconds — a
 * single plain reply already measured ~37s on the free lane, and a
 * build is several model rounds plus tool calls in sequence. Larry
 * approved the split on 2026-12-17 (Duet Studio walk): execution turns
 * get a real budget, plain chat keeps the fast lane.
 *
 * The deadline abort carries its reason on the AbortSignal
 * (`hard_timeout_<budgetMs>`) so settlement can tell a deadline apart
 * from the user pressing Stop — a timed-out run must never be recorded
 * as "cancelled by user" (Duet defect #3).
 */

export const PLAIN_CHAT_TURN_TIMEOUT_MS = 90_000;

/** Default execution-turn budget: 10 minutes. */
export const EXECUTION_TURN_TIMEOUT_MS = 600_000;

/** Execution budgets are clamped to [90s, 30min] — the agent loop's own
 * maxRuntimeMs (30 min) remains the outer bound either way. */
const MIN_EXECUTION_TURN_TIMEOUT_MS = 90_000;
const MAX_EXECUTION_TURN_TIMEOUT_MS = 1_800_000;

export function executionTurnTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.STUDIO_EXECUTION_TURN_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return EXECUTION_TURN_TIMEOUT_MS;
  return Math.min(MAX_EXECUTION_TURN_TIMEOUT_MS, Math.max(MIN_EXECUTION_TURN_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Budget for one chat turn. `execution` is true when the turn runs the
 * agent loop against a workspace (build/edit/exec work); plain
 * conversation and read-only chat keep the 90-second lane.
 */
export function turnDeadlineMs(execution: boolean, env: Record<string, string | undefined> = process.env): number {
  return execution ? executionTurnTimeoutMs(env) : PLAIN_CHAT_TURN_TIMEOUT_MS;
}

/** The Error used as the deadline abort reason; its message is the marker. */
export function hardTimeoutError(budgetMs: number): Error {
  return new Error(`hard_timeout_${budgetMs}ms`);
}

export type AbortKind = "timeout" | "user" | "other";

/**
 * Classify why an execution signal aborted, from the reason the abort
 * was called with. Only the route's deadline produces a hard_timeout
 * reason; the cancel endpoint aborts without one (a genuine user stop).
 */
export function abortKind(signal: AbortSignal | null | undefined): AbortKind {
  if (!signal?.aborted) return "other";
  const reason: unknown = (signal as { reason?: unknown }).reason;
  const text =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "";
  if (/hard_timeout|timed?\s?out|deadline/i.test(text)) return "timeout";
  // A bare abort() — what the cancel endpoint performs — carries the
  // default AbortError reason. That IS a user stop.
  if (reason instanceof Error && reason.name === "AbortError") return "user";
  if (!reason) return "user";
  if (text) return "other";
  return "user";
}

export function isTimeoutAbort(signal: AbortSignal | null | undefined): boolean {
  return abortKind(signal) === "timeout";
}

/** Customer-facing activity line for a settled cancelled run. */
export function cancelledRunActivity(signal: AbortSignal | null | undefined): string {
  return isTimeoutAbort(signal)
    ? "Task timed out at the turn limit"
    : "Task cancelled by user";
}

/**
 * Describe WHY an execution AbortSignal fired, for settlement logs
 * (voice round-3 diagnosis, 2026-12-22). A cancelled run has three
 * mutually exclusive sources, distinguishable only by the abort
 * reason: the cancel endpoint (bare abort — reason is an AbortError),
 * the turn deadline (hard_timeout_<ms>), and graceful shutdown (an
 * Error naming the received signal). Settlement paths used to discard
 * the reason, so a "Cancelled." the user never requested (Larry's
 * 2026-12-22 voice retest) could not be attributed from logs. The
 * messages route now spreads this into its `message:cancelled` log at
 * every settle site.
 */
export function describeExecutionAbort(signal: AbortSignal): {
  abortKind: AbortKind;
  abortReason: string;
} {
  const reason: unknown = signal.reason;
  // A bare abort()'s reason is a DOMException (name "AbortError"),
  // which is not an Error instance in Node — read name/message off
  // any error-shaped reason so the cancel-endpoint source still
  // identifies itself.
  const errorShaped =
    reason !== null &&
    typeof reason === "object" &&
    "name" in reason &&
    typeof (reason as { name: unknown }).name === "string"
      ? (reason as { name: string; message?: unknown })
      : null;
  return {
    abortKind: abortKind(signal),
    abortReason: errorShaped
      ? `${errorShaped.name}: ${typeof errorShaped.message === "string" ? errorShaped.message : ""}`.slice(0, 200)
      : String(reason ?? "").slice(0, 200),
  };
}
