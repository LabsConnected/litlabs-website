/**
 * Cancellation lifecycle — regression tests for the Android U3 defect.
 *
 * Observed on the physical device (2026-12-07):
 *   - "Analyse the repository" was cancelled, but the shell kept rendering
 *     THINKING with a live clock (65.4s) after the stop.
 *   - The next request (calculator) answered correctly yet the status bar
 *     still read "Cancelled".
 *   - `v View` attributed the cancellation to the calculator request.
 *
 * The fix is run-scoped:
 *   - run-fence.ts binds a cancellation to the turn + run ids it stopped;
 *     no lifecycle event or holo write from that run may reopen the shell;
 *   - beginTurn(task) is the only release (a new accepted submission) and
 *     clears the previous failure record;
 *   - TerminalFailure carries the cancelled request text and run id, and
 *     the failure report scopes its log to that run.
 *
 * These tests pin the pure contracts without React (the repo's established
 * pattern for CockpitStore logic — see p0-terminal-idle-race.test.ts).
 */
import { describe, it, expect } from "vitest";
import {
  buildRunFence,
  isExecutionFenced,
  isRetiredRun,
  retireRunIds,
  shouldApplyHoloState,
  type RunFence,
} from "../ink/run-fence.js";
import {
  markTurnCancelled,
  settleTurnFor,
  type TurnSettleActions,
  type TurnToken,
} from "../ink/turn-settlement.js";
import { buildGenericFailureReport, scopeLogToFailure } from "../ink/overlays/failure-view.js";
import type { ActivityEntry, HoloState, TerminalFailure } from "../ink/cockpit-store.js";

const TERMINAL = new Set(["COMPLETE", "FAILED", "CANCELLED", "TIMEOUT"]);
const LIVE: HoloState[] = [
  "UNDERSTANDING", "PLANNING", "READING", "EDITING",
  "RUNNING", "TESTING", "VERIFYING", "APPROVAL",
];

describe("run fence — a cancelled run cannot resurrect itself", () => {
  it("rejects every live phase while the fence is open", () => {
    const fence = buildRunFence({ turnId: 7, task: "Analyse the repository", runIds: ["run_analysis"] });
    for (const phase of LIVE) {
      expect(shouldApplyHoloState("CANCELLED", phase, fence)).toBe(false);
    }
    // The terminal state and the race-safe idle decay still apply.
    expect(shouldApplyHoloState("CANCELLED", "IDLE", fence)).toBe(true);
    expect(shouldApplyHoloState("RUNNING", "CANCELLED", fence)).toBe(true);
  });

  it("still blocks a straggler AFTER the terminal state decayed to IDLE", () => {
    const fence = buildRunFence({ turnId: 7, runIds: ["run_analysis"] });
    // cancel → CANCELLED → idle timer → IDLE
    let holo: HoloState = "CANCELLED";
    holo = "IDLE";
    // The aborted lane re-applies RUNNING — must be ignored.
    expect(shouldApplyHoloState(holo, "RUNNING", fence)).toBe(false);
    expect(shouldApplyHoloState(holo, "UNDERSTANDING", fence)).toBe(false);
  });

  it("releases only when a new turn begins (fence cleared)", () => {
    const noFence: RunFence | null = null;
    expect(shouldApplyHoloState("IDLE", "UNDERSTANDING", noFence)).toBe(true);
    expect(shouldApplyHoloState("IDLE", "RUNNING", noFence)).toBe(true);
  });

  it("a settled run rejects live phases even without a fence", () => {
    for (const terminal of TERMINAL) {
      expect(shouldApplyHoloState(terminal, "RUNNING", null)).toBe(false);
    }
  });

  it("a retired run stays fenced after the next turn clears the open fence", () => {
    // beginTurn() releases the OPEN fence (a new run may work), but a
    // delayed event from the cancelled execution must still be dropped.
    const retired = new Set<string>();
    retireRunIds(retired, ["run_analysis", "agent_tool_1", null, ""]);
    expect([...retired]).toEqual(["run_analysis", "agent_tool_1"]);
    expect(isRetiredRun(retired, "run_analysis")).toBe(true);
    expect(isRetiredRun(retired, "agent_tool_1")).toBe(true);
    // The new turn's own run is not retired.
    expect(isRetiredRun(retired, "run_calculator")).toBe(false);
    // Events without an id are not globally retired — only the open fence
    // may attribute them to a run.
    expect(isRetiredRun(retired, undefined)).toBe(false);
    // The open fence is gone; the retired id is still rejected.
    const noFence: RunFence | null = null;
    expect(isExecutionFenced(noFence, "run_analysis")).toBe(false);
    expect(isRetiredRun(retired, "run_analysis")).toBe(true);
  });

  it("the retired-run set is bounded (oldest evicted first)", () => {
    const retired = new Set<string>();
    for (let i = 0; i < 10; i++) retireRunIds(retired, [`run_${i}`], 3);
    expect([...retired]).toEqual(["run_7", "run_8", "run_9"]);
  });

  it("fences events by run id (and fences unknown ids once a cancel lands)", () => {
    const fence = buildRunFence({ runIds: ["run_analysis", "agent_tool_1", "run_analysis"] });
    expect(fence.runIds).toEqual(["run_analysis", "agent_tool_1"]);
    expect(isExecutionFenced(fence, "run_analysis")).toBe(true);
    expect(isExecutionFenced(fence, "agent_tool_1")).toBe(true);
    // A genuinely different run is not the cancelled one.
    expect(isExecutionFenced(fence, "run_calculator")).toBe(false);
    // Events without a run id belong to the single in-flight run.
    expect(isExecutionFenced(fence, undefined)).toBe(true);

    // Cancel landed before any backend run id was known → fence everything.
    const blind = buildRunFence({ runIds: [null, undefined] });
    expect(isExecutionFenced(blind, "anything")).toBe(true);

    // No fence → nothing is dropped.
    expect(isExecutionFenced(null, "run_analysis")).toBe(false);
  });
});

describe("cancelled turn — settles cancelled and keeps the transcript finalizable", () => {
  function harness() {
    const calls: string[] = [];
    const actions: TurnSettleActions = {
      setIsProcessing: (v) => calls.push(`setIsProcessing:${v}`),
      stopBusy: () => calls.push("stopBusy"),
      setHoloState: (s) => calls.push(`setHoloState:${s}`),
      scheduleIdle: (ms) => calls.push(`scheduleIdle:${ms}`),
      workstreamPush: () => calls.push("workstreamPush"),
    };
    let active: TurnToken | null = null;
    const isLiveTurn = (t: TurnToken) => active === t && !t.settled;
    const mint = (): TurnToken => {
      active = { id: (active?.id ?? 0) + 1, settled: false };
      return active;
    };
    return { actions, calls, mint, isLiveTurn };
  }

  it("a late complete/failed cannot overwrite the operator's cancel", () => {
    const { actions, calls, mint, isLiveTurn } = harness();
    const turn = mint();
    markTurnCancelled(turn);
    expect(settleTurnFor(actions, isLiveTurn, turn, "complete", { holoState: "IDLE" })).toBe(false);
    expect(settleTurnFor(actions, isLiveTurn, turn, "failed", { holoState: "FAILED" })).toBe(false);
    expect(calls).toHaveLength(0);
    // The token is NOT settled by the rejected outcomes: the lane still runs
    // its transcript finalize and finally-block cleanup.
    expect(turn.settled).toBe(false);
    expect(isLiveTurn(turn)).toBe(true);

    // The lane's own cancelled outcome still settles normally.
    expect(settleTurnFor(actions, isLiveTurn, turn, "cancelled", { holoState: "CANCELLED" })).toBe(true);
    expect(calls).toContain("setHoloState:CANCELLED");
    expect(calls).toContain("stopBusy");
    expect(turn.settled).toBe(true);
  });
});

describe("cancellation followed by a successful request", () => {
  /**
   * Mirrors CockpitStore's terminal/cancellation semantics:
   *   beginTurn(task) → fence cleared, failure record cleared
   *   setHoloState()  → run-fence gate + failure record binding
   */
  function miniShell() {
    let holo: HoloState = "IDLE";
    let failure: TerminalFailure | null = null;
    let fence: RunFence | null = null;
    let task: string | null = null;
    let runId: string | null = null;

    const setHolo = (next: HoloState) => {
      if (!shouldApplyHoloState(holo, next, fence)) return;
      holo = next;
      // Mirrors CockpitStore.setHoloState: only FAILED/CANCELLED/TIMEOUT
      // write a failure record; COMPLETE clears the previous one.
      if (next === "FAILED" || next === "CANCELLED" || next === "TIMEOUT") {
        failure = { state: next, failedAt: 1, task, runId };
      } else if (next === "COMPLETE") {
        failure = null;
      }
    };
    const beginTurn = (nextTask: string) => {
      task = nextTask;
      fence = null;
      failure = null;
      setHolo("IDLE");
    };
    const cancel = () => {
      fence = buildRunFence({ task, runIds: [runId] });
      setHolo("CANCELLED");
    };
    return {
      beginTurn, cancel, setHolo,
      setRunId: (id: string | null) => { runId = id; },
      get holo() { return holo; },
      get failure() { return failure; },
    };
  }

  it("keeps Cancelled out of the next request and attributes it correctly", () => {
    const shell = miniShell();

    // ── Turn 1: repository analysis, cancelled ──
    shell.beginTurn("Analyse this repository and explain the architecture");
    shell.setRunId("run_analysis");
    shell.setHolo("RUNNING");
    shell.setHolo("VERIFYING");
    shell.cancel();

    expect(shell.holo).toBe("CANCELLED");
    expect(shell.failure?.state).toBe("CANCELLED");
    expect(shell.failure?.task).toBe("Analyse this repository and explain the architecture");
    expect(shell.failure?.runId).toBe("run_analysis");

    // Idle decay, then the aborted lane's straggler callback.
    shell.setHolo("IDLE");
    shell.setHolo("RUNNING");
    expect(shell.holo).toBe("IDLE"); // cannot resurrect THINKING

    // ── Turn 2: calculator, succeeds ──
    shell.beginTurn("what is 2+2*100");
    expect(shell.failure).toBeNull(); // status bar cannot read Cancelled
    shell.setRunId("run_calculator");
    shell.setHolo("RUNNING");
    shell.setHolo("COMPLETE");
    expect(shell.failure).toBeNull();
    expect(shell.holo).toBe("COMPLETE");
  });

  it("binds failure diagnostics to the cancelled request, not the newer one", () => {
    const failure: TerminalFailure = {
      state: "CANCELLED",
      failedAt: 2_000,
      task: "Analyse this repository and explain the architecture",
      runId: "run_analysis",
    };
    const log: ActivityEntry[] = [
      {
        id: "a1", ts: 1, type: "tool.started", tag: "RUN", runId: "run_analysis",
        text: "Repository analysis started",
      },
      {
        id: "a2", ts: 2, type: "tool.completed", tag: "PASS", runId: "run_calculator",
        text: "Calculator · 12ms", fullText: "400",
      },
      {
        id: "a3", ts: 3, type: "error", tag: "ERROR", runId: "run_calculator",
        text: "Calculator failed — should not be shown",
      },
    ];

    // The newer run's entries are filtered out of the cancellation report.
    const scoped = scopeLogToFailure(log, failure.runId);
    expect(scoped.map((e) => e.id)).toEqual(["a1"]);

    const report = buildGenericFailureReport(failure, log, "what is 2+2*100");
    expect(report.task).toBe("Analyse this repository and explain the architecture");
    expect(report.reason).toBe("Run cancelled");
    expect(report.lastSuccessfulStep).toBeNull();
    expect(JSON.stringify(report)).not.toContain("Calculator failed");
  });
});
