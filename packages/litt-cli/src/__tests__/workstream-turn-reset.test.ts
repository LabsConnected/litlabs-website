/**
 * Workstream per-turn reset — regression for the Android RC
 * false-COMPLETE bug.
 *
 * Observed live on the phone RC (~/litt-rc @ 10b735c54, driven over
 * ssh PTY): after the first settled turn, EVERY subsequent turn
 * rendered "✓ COMPLETE" in the workstream dock while the mission was
 * still RUNNING ("LiTT is working… / ◆ Planning · 1:25" in the footer).
 * The composer stayed busy and the live work feed was replaced by the
 * stale completion card — Larry's "reports COMPLETE while actually
 * still RUNNING / composer locks / output hidden" report.
 *
 * Root cause: WorkstreamStore.overallStatus is sticky-terminal —
 * setComplete()/setFailed() never revert when new work arrives, and
 * workstreamClear() existed but was never called ("unwired" per
 * shell.tsx). settleTurn() correctly terminalizes the workstream at
 * end of turn, but nothing reset it when the NEXT turn began.
 *
 * Fix: the controller's single submission funnel calls
 * store.actions.workstreamClear() for every accepted submission, so a
 * turn can never inherit the previous turn's terminal card.
 *
 * Source-level assertions match the repo's wiring-test convention
 * (see approval-cancel-wiring.test.ts).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WorkstreamStore } from "../ink/workstream-store.js";

const here = dirname(fileURLToPath(import.meta.url));
const controllerSrc = readFileSync(join(here, "..", "ink", "controller.ts"), "utf8");

describe("workstream resets on every accepted submission", () => {
  it("submit() clears the workstream after minting the turn token", () => {
    // The clear must live in the single submission funnel — after the
    // TurnToken is minted and before lane dispatch — so EVERY lane
    // (utility, read, chat, mission, machine, slash-run) inherits it.
    const mint = controllerSrc.indexOf("activeTurnRef.current = turn;");
    expect(mint).toBeGreaterThan(-1);
    const afterMint = controllerSrc.slice(mint, mint + 4000);
    expect(afterMint).toContain("store.actions.workstreamClear()");
  });

  it("the clear is not gated behind a lane-specific branch", () => {
    // workstreamClear must appear BEFORE the first lane early-return
    // (the /clear slash handler), not inside a single lane.
    const clearIdx = controllerSrc.indexOf("store.actions.workstreamClear()");
    const clearCmdIdx = controllerSrc.indexOf('input === "/clear"');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(clearCmdIdx).toBeGreaterThan(-1);
    expect(clearIdx).toBeLessThan(clearCmdIdx);
  });
});

describe("WorkstreamStore terminal stickiness (documents why the reset is required)", () => {
  it("overallStatus stays terminal after setComplete until clear()", () => {
    const ws = new WorkstreamStore();
    ws.begin("tool", "EXECUTING", "work");
    ws.setComplete();
    expect(ws.snapshot().overallStatus).toBe("complete");
    // New work arriving does NOT revive the status — this is exactly
    // why the controller must clear per turn instead of relying on
    // activity arrival to reset.
    ws.begin("tool", "EXECUTING", "next turn work");
    expect(ws.snapshot().overallStatus).toBe("complete");
    ws.clear();
    ws.begin("tool", "EXECUTING", "next turn work");
    expect(ws.snapshot().overallStatus).toBe("running");
  });
});
