/**
 * settleTurn — the canonical terminal transition for a cockpit turn.
 *
 * Regression context (Android RC acceptance, RC 467b97b0): "List the
 * top-level directories" reached the model path, the run never
 * settled, and the cockpit showed PASS+COMPLETE in the header while
 * the footer said RUNNING, the composer stayed locked at "LiTT is
 * working…", results never rendered, and the elapsed timer ran past
 * 62s. Root cause class: every execution lane hand-rolled its own
 * cleanup and several early-return/throw paths skipped pieces.
 *
 * These tests pin the ONE shared contract every lane now ends through:
 *   1. isProcessing → false   (composer unlock)
 *   2. stopBusy()            (footer timer halts)
 *   3. workstream → terminal (dock overallStatus tells the truth)
 *   4. holoState → terminal  (header/status derive from ONE state)
 *   5. scheduleIdle()        (terminal holo decays, race-safe)
 */

import { describe, it, expect } from "vitest";
import {
  settleTurn,
  settleTurnFor,
  type TurnSettleActions,
  type TurnToken,
} from "../ink/turn-settlement.js";
import type { HoloState } from "../ink/cockpit-store.js";

interface RecordedWorkstream {
  status: "idle" | "complete" | "failed";
}

function harness() {
  const calls: string[] = [];
  const ws: RecordedWorkstream = { status: "idle" };
  const actions: TurnSettleActions = {
    setIsProcessing: (v) => calls.push(`setIsProcessing:${v}`),
    stopBusy: () => calls.push("stopBusy"),
    setHoloState: (s: HoloState) => calls.push(`setHoloState:${s}`),
    scheduleIdle: (ms: number) => calls.push(`scheduleIdle:${ms}`),
    workstreamPush: (mutate) => {
      calls.push("workstreamPush");
      // Mirror WorkstreamStore: setComplete/setFailed write overallStatus.
      const fake = {
        setComplete: () => { ws.status = "complete"; },
        setFailed: () => { ws.status = "failed"; },
      };
      mutate(fake as never);
    },
  };
  return { actions, calls, ws };
}

describe("settleTurn — canonical ordering", () => {
  it("runs all five transitions in contract order", () => {
    const { actions, calls } = harness();
    settleTurn(actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    expect(calls).toEqual([
      "setIsProcessing:false",
      "stopBusy",
      "workstreamPush",
      "setHoloState:COMPLETE",
      "scheduleIdle:1500",
    ]);
  });

  it("unlocks the composer and stops the busy clock on EVERY outcome", () => {
    for (const outcome of ["complete", "failed", "cancelled"] as const) {
      const { actions, calls } = harness();
      settleTurn(actions, outcome, { holoState: "IDLE" });
      expect(calls).toContain("setIsProcessing:false");
      expect(calls).toContain("stopBusy");
      expect(calls[0]).toBe("setIsProcessing:false");
    }
  });

  it("maps outcome → workstream terminal status", () => {
    const complete = harness();
    settleTurn(complete.actions, "complete", { holoState: "IDLE" });
    expect(complete.ws.status).toBe("complete");

    const failed = harness();
    settleTurn(failed.actions, "failed", { holoState: "FAILED" });
    expect(failed.ws.status).toBe("failed");

    // The workstream vocabulary has no cancelled state — cancelled
    // reports "failed" (same convention the CHAT path already used).
    const cancelled = harness();
    settleTurn(cancelled.actions, "cancelled", { holoState: "CANCELLED" });
    expect(cancelled.ws.status).toBe("failed");
  });

  it("omits scheduleIdle when idleDelayMs is not provided", () => {
    const { actions, calls } = harness();
    settleTurn(actions, "complete", { holoState: "IDLE" });
    expect(calls).not.toContainEqual(expect.stringMatching(/^scheduleIdle/));
    expect(calls).toContain("setHoloState:IDLE");
  });

  it("is idempotent — terminal branch + finally backstop can both run it", () => {
    const { actions, calls, ws } = harness();
    settleTurn(actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    settleTurn(actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    // Every underlying action is safe to repeat; the state lands the
    // same either way (the finally-block guarantee).
    expect(ws.status).toBe("failed");
    expect(calls.filter((c) => c === "stopBusy")).toHaveLength(2);
    expect(calls.filter((c) => c === "setIsProcessing:false")).toHaveLength(2);
  });
});

describe("settleTurnFor — turn-scoped, idempotent settlement", () => {
  /** Mirrors the controller: one active token; isLiveTurn checks
   *  identity AND unsettled. */
  function scopedHarness() {
    const h = harness();
    let active: TurnToken | null = null;
    const isLiveTurn = (t: TurnToken) => active === t && !t.settled;
    const mint = (): TurnToken => {
      active = { id: (active?.id ?? 0) + 1, settled: false };
      return active;
    };
    const settleFor = (t: TurnToken, outcome: "complete" | "failed" | "cancelled" = "complete") =>
      settleTurnFor(h.actions, isLiveTurn, t, outcome, { holoState: "COMPLETE", idleDelayMs: 100 });
    return { ...h, mint, settleFor, isLiveTurn, getActive: () => active };
  }

  it("applies the transition exactly once for the live turn", () => {
    const { calls, mint, settleFor } = scopedHarness();
    const turn = mint();
    expect(settleFor(turn)).toBe(true);
    expect(settleFor(turn)).toBe(false); // idempotent
    expect(settleFor(turn, "failed")).toBe(false); // cannot rewrite outcome
    expect(calls.filter((c) => c === "setHoloState:COMPLETE")).toHaveLength(1);
    expect(calls.filter((c) => c === "stopBusy")).toHaveLength(1);
  });

  it("a superseded turn's late callbacks cannot touch the shell", () => {
    const { calls, ws, mint, settleFor } = scopedHarness();
    const stale = mint();
    const live = mint(); // new submission supersedes `stale`
    expect(settleFor(stale, "failed")).toBe(false);
    expect(calls).toHaveLength(0);
    expect(ws.status).toBe("idle");
    // The live turn still settles normally.
    expect(settleFor(live)).toBe(true);
    expect(ws.status).toBe("complete");
  });

  it("a stale turn cannot flip a settled-then-superseded sequence", () => {
    const { calls, mint, settleFor } = scopedHarness();
    const first = mint();
    expect(settleFor(first, "cancelled")).toBe(true);
    const second = mint();
    // first is both settled AND superseded — double protection.
    expect(settleFor(first, "complete")).toBe(false);
    expect(settleFor(second)).toBe(true);
    expect(calls.filter((c) => c.startsWith("setHoloState"))).toHaveLength(2);
  });
});
