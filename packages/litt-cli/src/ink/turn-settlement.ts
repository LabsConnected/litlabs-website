/**
 * settleTurn — THE canonical terminal transition for a cockpit turn.
 *
 * The bug class this module exists to kill: every execution lane
 * (utility, local-fast, machine, filesystem-route, capability gate,
 * local-tool mission, READ, CHAT, MISSION, slash commands) used to
 * hand-roll its own cleanup — setHoloState here, stopBusy there,
 * workstreamPush somewhere else, or nothing at all on an early return.
 * The utility lane already needed one bespoke fix (aac72babb: a
 * tool-backed lookup left the cockpit RUNNING forever because its
 * early return skipped the chat path's finally cleanup). The Android
 * RC acceptance found the same class again: a deterministic-looking
 * request reached the model path, the run never settled, and the
 * composer stayed locked at "LiTT is working…" past 60s.
 *
 * Rule: EVERY lane ends its turn through settleTurn() — one function,
 * one ordering, no lane can forget a piece:
 *
 *   1. isProcessing → false   (composer unlock — chat lane flag)
 *   2. stopBusy()            (busy clock stops — footer timer halts)
 *   3. workstream → terminal (the dock's overallStatus tells the truth:
 *      "watch LiTT work" must never stay "running" after the turn ends)
 *   4. holoState → terminal  (header/status derive from ONE state)
 *   5. scheduleIdle()        (terminal holo decays to IDLE, race-safe)
 *
 * Mission lanes still own their canonical RuntimeStore settlement
 * (completeMission/failMission/cancelMission, mission evidence, step
 * progression) — settleTurn only owns the SHELL-level runtime truth.
 * Callers run their mission/cockpit-mission updates first, then call
 * settleTurn LAST so the shell transition is the final word.
 *
 * Pure and framework-agnostic — covered by turn-settlement.test.ts.
 */

import type { HoloState } from "./cockpit-store.js";
import type { WorkstreamStore } from "./workstream-store.js";

/** How the turn ended. Maps onto the workstream's terminal status —
 *  cancelled runs report "failed" there because the workstream
 *  vocabulary has no cancelled state (same convention the CHAT path
 *  already used). */
export type TurnOutcome = "complete" | "failed" | "cancelled";

/** The subset of CockpitStore actions settleTurn needs. Structural —
 *  the real store.actions satisfies it, and tests can mirror it. */
export interface TurnSettleActions {
  setIsProcessing(processing: boolean): void;
  stopBusy(): void;
  setHoloState(state: HoloState): void;
  scheduleIdle(delayMs: number): void;
  workstreamPush(mutate: (ws: WorkstreamStore) => void): void;
}

export interface SettleTurnOptions {
  /** Terminal holo state to display. "IDLE" for lanes that never enter
   *  the mission lifecycle (utility, local-fast, gate answers); the
   *  matching terminal state (COMPLETE/FAILED/CANCELLED) for lanes
   *  that do. */
  holoState: HoloState;
  /** Delay before holoState decays to IDLE via the race-safe
   *  scheduleIdle. Omit for outcomes that must stay visible until the
   *  next turn (chat completions, gate refusals). */
  idleDelayMs?: number;
}

/**
 * Settle a turn: composer unlocked, busy clock stopped, workstream
 * terminal, holo terminal, idle decay scheduled. Idempotent — every
 * underlying action is safe to call when already in that state, so a
 * lane's finally-block backstop and its terminal branch can both run
 * it without double-effects.
 */
export function settleTurn(
  actions: TurnSettleActions,
  outcome: TurnOutcome,
  opts: SettleTurnOptions,
): void {
  actions.setIsProcessing(false);
  actions.stopBusy();
  actions.workstreamPush((ws) => {
    if (outcome === "complete") ws.setComplete();
    else ws.setFailed();
  });
  actions.setHoloState(opts.holoState);
  if (opts.idleDelayMs != null) actions.scheduleIdle(opts.idleDelayMs);
}

// ─── Turn identity ─────────────────────────────────────────────────
// Every accepted submission mints one TurnToken. settleTurnFor() only
// applies the terminal transition when the token is BOTH unsettled and
// still the controller's active turn — a superseded turn's late
// callbacks (an aborted agent loop resolving after Esc + an immediate
// resubmit) must never flip the NEW turn's header, footer, composer,
// timer, or workstream back to a terminal state. This is the
// stale-callback half of the shared-lifecycle contract.

export interface TurnToken {
  /** Unique per accepted submission, monotonic within the session. */
  readonly id: number;
  /** Set the first time this turn's terminal settle runs — or when the
   *  turn is cancelled out from under its lane. Idempotence key. */
  settled: boolean;
  /** Set when the operator cancelled THIS turn. A cancelled turn may only
   *  ever settle as "cancelled": a late "complete"/"failed" from the
   *  aborted lane must not rewrite the operator's action (or record a
   *  failure that then contaminates the next request). The token is NOT
   *  marked settled on cancel, so the lane still finalizes its transcript
   *  message — cancellation must never leave a dangling "streaming" turn
   *  in conversation history. */
  cancelled?: boolean;
}

/** Mark a turn as cancelled by the operator. */
export function markTurnCancelled(turn: TurnToken): void {
  turn.cancelled = true;
}

/**
 * Settle a turn IFF it is still the live one. Returns true when the
 * transition was applied.
 *
 *   - turn.settled        → false (idempotent: terminal branch and
 *                           finally backstop may both call this)
 *   - superseded turn     → false (a newer submission owns the shell)
 *   - live + unsettled    → settleTurn() runs, token marked settled
 */
export function settleTurnFor(
  actions: TurnSettleActions,
  isLiveTurn: (turn: TurnToken) => boolean,
  turn: TurnToken,
  outcome: TurnOutcome,
  opts: SettleTurnOptions,
): boolean {
  if (turn.settled || !isLiveTurn(turn)) return false;
  // A cancelled turn reports cancelled — the aborted lane's own verdict
  // (complete/failed) is not allowed to overwrite the operator's stop.
  if (turn.cancelled && outcome !== "cancelled") return false;
  turn.settled = true;
  settleTurn(actions, outcome, opts);
  return true;
}
