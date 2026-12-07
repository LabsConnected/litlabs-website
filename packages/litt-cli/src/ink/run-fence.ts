/**
 * Run fencing — cancellation state isolated by RUN, not by "the shell".
 *
 * The defect this module exists to kill (Android U3 physical qualification,
 * 2026-12-07):
 *
 *   1. "Analyse the repository" was cancelled (Esc).
 *   2. The aborted lane kept running for a while and re-applied RUNNING
 *      (direct setHoloState calls inside the loop), so the shell showed
 *      THINKING again with a live clock after the operator had stopped it.
 *   3. The next request ("2+2*100") answered correctly, but the status bar
 *      still read "Cancelled" — the shell-level terminal record outlived
 *      the run that produced it.
 *   4. `v View` blamed the cancellation on the successful calculator
 *      request, because the failure overlay guessed the task from the
 *      NEWEST user message instead of the request that failed.
 *
 * Rule: a cancellation belongs to ONE run. When the operator cancels, the
 * controller closes a fence carrying that run's identity (turn + the run
 * ids it was known by). While the fence is open:
 *   - no lifecycle event from the fenced execution may mutate the shell;
 *   - no live phase may replace the terminal state (a cancelled run cannot
 *     resurrect itself, even after the terminal state decays to IDLE);
 *   - the failure record names the request that WAS cancelled.
 * Only the next accepted submission (beginTurn) opens a new run and clears
 * the fence.
 *
 * Pure and framework-agnostic — covered by cancellation-lifecycle.test.ts.
 */

export interface RunFence {
  /** Turn identity that owned the cancelled run (null when unknown). */
  turnId: number | null;
  /** Run ids the cancelled execution was observed under. Empty means
   *  "not known yet" — then every execution event is treated as fenced,
   *  because the shell only ever runs one turn at a time. */
  runIds: readonly string[];
  /** The request text that was cancelled — diagnostics bind to THIS. */
  task: string | null;
  /** Epoch ms the operator's cancel was accepted. */
  cancelledAt: number;
}

/** Holo phases that mean "work is happening" — never valid on a fenced run. */
const LIVE_PHASES: ReadonlySet<string> = new Set([
  "UNDERSTANDING", "PLANNING", "READING", "EDITING",
  "RUNNING", "TESTING", "VERIFYING", "APPROVAL",
]);

/** Holo phases that end execution. */
const TERMINAL_PHASES: ReadonlySet<string> = new Set([
  "COMPLETE", "FAILED", "CANCELLED", "TIMEOUT",
]);

export function isLiveHoloState(state: string): boolean {
  return LIVE_PHASES.has(state);
}

export function isTerminalHoloState(state: string): boolean {
  return TERMINAL_PHASES.has(state);
}

/**
 * May `incoming` replace `current`?
 *
 * Precedence:
 *   1. An open fence rejects every LIVE phase. The cancelled run is over;
 *      only IDLE (the race-safe idle decay) or another terminal state may
 *      be applied until a new turn begins.
 *   2. A terminal state rejects every LIVE phase even without a fence —
 *      a straggler event/callback cannot reopen settled work.
 *   3. Everything else (IDLE, terminal→terminal, live→live) applies.
 */
export function shouldApplyHoloState(
  current: string,
  incoming: string,
  fence: RunFence | null,
): boolean {
  if (incoming === current) return true;
  if (fence !== null && isLiveHoloState(incoming)) return false;
  if (isTerminalHoloState(current) && isLiveHoloState(incoming)) return false;
  return true;
}

/**
 * Is `runId` part of the fenced (cancelled) execution?
 *
 * - No fence → nothing is fenced.
 * - Fence without known run ids → fence everything: a single-shell turn
 *   means any event arriving before the next beginTurn belongs to the run
 *   the operator just stopped.
 * - Fence with run ids → only events carrying one of those ids are dropped;
 *   an event from a genuinely different run is not the cancelled one.
 * Events with no run id are attributed to the fenced run (same reasoning).
 */
export function isExecutionFenced(
  fence: RunFence | null,
  runId?: string | null,
): boolean {
  if (fence === null) return false;
  if (fence.runIds.length === 0) return true;
  if (!runId) return true;
  return fence.runIds.includes(runId);
}

/**
 * Remember a cancelled execution's run ids for the REST of the session.
 *
 * The open fence is cleared by the next accepted submission, but a truly
 * delayed callback from the cancelled run can arrive after that. Retiring
 * its ids makes those events unrepresentable as the new turn's work: the
 * event bridge checks this set in addition to the open fence. Bounded so a
 * long session cannot grow it without limit (oldest ids evicted first).
 */
export function retireRunIds(
  retired: Set<string>,
  runIds: ReadonlyArray<string | null | undefined>,
  max = 50,
): void {
  for (const id of runIds) {
    if (typeof id !== "string" || id.length === 0) continue;
    retired.delete(id); // re-insert so insertion order tracks recency
    retired.add(id);
  }
  while (retired.size > max) {
    const oldest = retired.values().next().value;
    if (oldest === undefined) break;
    retired.delete(oldest);
  }
}

/** Was this run id retired by an earlier cancellation? */
export function isRetiredRun(retired: ReadonlySet<string>, runId?: string | null): boolean {
  return runId != null && runId.length > 0 && retired.has(runId);
}

/** Build a normalized fence (dedupes run ids, drops empty ones). */
export function buildRunFence(input: {
  turnId?: number | null;
  task?: string | null;
  runIds?: ReadonlyArray<string | null | undefined>;
  now?: number;
}): RunFence {
  const runIds = [
    ...new Set(
      (input.runIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  return {
    turnId: input.turnId ?? null,
    runIds,
    task: input.task ?? null,
    cancelledAt: input.now ?? Date.now(),
  };
}
