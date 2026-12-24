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
  if (/hard_timeout|silence_timeout|timed?\s?out|deadline/i.test(text)) return "timeout";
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

/* ── Silence bound (Larry, 2026-12-23) ─────────────────────────────
 *
 * "If it's not able to respond, I'm sick of it where I have to stop
 * it." The total caps above bound a turn's whole life, but a turn
 * that produces NOTHING still sat in Thinking for the full cap
 * (90s plain chat) and then settled as a silent "Cancelled." —
 * indistinguishable from Larry's own Stop, with no honest line and
 * no spoken failure on a voice turn. Worse, several pre-deadline
 * paths (fast-lane provider chain: 12s per attempt × retries ×
 * failover; transport reads) had no total bound at all.
 *
 * The silence bound is on NO-PROGRESS, not on duration: every
 * visible progress event (streamed text, tool activity, phase)
 * resets it, so a genuinely working build is never killed by it.
 * Only a turn that has shown the user nothing for the whole bound
 * settles itself — failed, with TURN_TIMEOUT_MESSAGE, distinctly
 * from a user Stop (cancelled). The total caps remain the outer
 * bound for a turn that progresses forever.
 */

/** Plain chat: 45s without any visible progress settles itself. */
export const PLAIN_CHAT_SILENCE_TIMEOUT_MS = 45_000;

/** Execution turns think in longer model rounds between visible
 *  events; 150s of silence is stuck, not working. */
export const EXECUTION_SILENCE_TIMEOUT_MS = 150_000;

/** Fast-lane (greeting/simple chat) total bound: the provider chain
 *  is 12s per attempt with retries and failover — unbounded in
 *  aggregate. 30s covers a slow free lane; past it, settle honestly. */
export const FAST_LANE_TIMEOUT_MS = 30_000;

export function turnSilenceTimeoutMs(execution: boolean): number {
  return execution ? EXECUTION_SILENCE_TIMEOUT_MS : PLAIN_CHAT_SILENCE_TIMEOUT_MS;
}

/** The Error used as the silence abort reason; its message is the marker. */
export function silenceTimeoutError(silenceMs: number): Error {
  return new Error(`silence_timeout_${silenceMs}ms`);
}

/** The one honest line a self-settled timeout turn carries. */
export const TURN_TIMEOUT_MESSAGE =
  "I could not get an answer that time — nothing came back. Say it again or tap Retry and I will run it again.";

/** Settlement content for a timed-out turn: partial output is kept
 *  and the honest line appended; no partial means the line alone. */
export function timeoutSettlementContent(partial: string): string {
  const trimmed = partial.trim();
  return trimmed ? `${trimmed}\n\n${TURN_TIMEOUT_MESSAGE}` : TURN_TIMEOUT_MESSAGE;
}

/**
 * True when persisted content IS a timeout settlement — the line
 * alone, or partial output with the line appended. Banner
 * suppression keys on this settlement kind, never a content
 * prefix (claim 7): the prefix test missed every partial reply,
 * where the line sits at the END, and raised the mobile snag
 * banner over an honestly self-settled turn. Exact-shape match:
 * genuine failure text never carries this terminal line.
 */
export function isTimeoutSettlementContent(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed === TURN_TIMEOUT_MESSAGE ||
    trimmed.endsWith(`\n\n${TURN_TIMEOUT_MESSAGE}`)
  );
}

export interface SilenceWatchdog {
  /** Record visible progress; resets the silence bound. */
  progress: () => void;
  /** Disarm; the watchdog never fires after stop(). */
  stop: () => void;
}

/**
 * Watch for a silent turn. Fires onSilence exactly once when no
 * progress() has been recorded for silenceMs. Checking on an
 * interval (not a resettable timeout per event) keeps progress()
 * O(1) on hot streaming paths.
 */
export function startSilenceWatchdog(args: {
  silenceMs: number;
  onSilence: () => void;
  checkMs?: number;
}): SilenceWatchdog {
  let lastProgressAt = Date.now();
  let fired = false;
  let stopped = false;
  const checkMs = args.checkMs ?? Math.min(5_000, Math.max(250, Math.floor(args.silenceMs / 10)));
  const timer = setInterval(() => {
    if (stopped || fired) return;
    if (Date.now() - lastProgressAt >= args.silenceMs) {
      fired = true;
      clearInterval(timer);
      args.onSilence();
    }
  }, checkMs);
  (timer as { unref?: () => void }).unref?.();
  return {
    progress: () => {
      lastProgressAt = Date.now();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
