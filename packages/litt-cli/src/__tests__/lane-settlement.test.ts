/**
 * Per-lane settlement regression — Android RC acceptance P0.
 *
 * "List the top-level directories" on RC 467b97b0 showed: inspection
 * PASS + COMPLETE header while the footer said RUNNING, composer locked
 * at "LiTT is working…", no results, history gone, timer >62s. Two
 * defects combined:
 *
 *   1. ROUTING: the prompt classified CHAT → full agent loop (model
 *      inference) instead of a deterministic project.list_files read.
 *      The local model round stalled → perpetual RUNNING.
 *   2. LIFECYCLE: every lane hand-rolled terminal cleanup; early
 *      returns and throw paths skipped pieces (workstream settle,
 *      isProcessing, stopBusy, holoState).
 *
 * The controller is a React hook (not callable in the node test env),
 * so — following the established run-reconciliation.test.ts pattern —
 * this file (a) pins the REAL routing/matching code for the failing
 * prompt, and (b) mirrors each lane's terminal transition through the
 * shared settleTurn() against a REAL WorkstreamStore, asserting the
 * post-condition every lane must satisfy: composer unlocked, busy
 * stopped, workstream terminal, holo terminal, idle decay scheduled.
 */

import { describe, it, expect } from "vitest";
import { classifyIntent } from "../lib/intent.js";
import {
  matchReadTools,
  matchWorkspaceListing,
  formatDeterministicReadAnswer,
  type ReadToolResult,
} from "../lib/read-lane.js";
import { settleTurn, type TurnSettleActions } from "../ink/turn-settlement.js";
import { WorkstreamStore } from "../ink/workstream-store.js";
import type { HoloState } from "../ink/cockpit-store.js";
import type { ToolResult } from "@litt/agent-core";

// ─── Part 1: deterministic routing for the failing prompt ──────────

describe("directory-listing routing (P0 regression)", () => {
  it("'List the top-level directories' classifies READ, not CHAT", () => {
    // The observed failure: this classified "chat" → agent loop → stall.
    expect(classifyIntent("List the top-level directories")).toBe("read");
  });

  it("matchReadTools maps it to a real project.list_files call", () => {
    const m = matchReadTools("List the top-level directories");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(1);
    expect(m!.calls[0].toolId).toBe("project.list_files");
    expect(m!.calls[0].args.path).toBe(".");
    expect(m!.needsSynthesis).toBe(false);
  });

  it("'list the top-level directories in this repository' stays workspace-scoped READ", () => {
    expect(classifyIntent("list the top-level directories in this repository")).toBe("read");
    const m = matchReadTools("list the top-level directories in this repository");
    expect(m?.calls[0]?.toolId).toBe("project.list_files");
  });

  it("'what files are in this project' maps to project.list_files (was null → CHAT)", () => {
    expect(classifyIntent("what files are in this project")).toBe("read");
    const m = matchReadTools("what files are in this project");
    expect(m?.calls.some((c) => c.toolId === "project.list_files")).toBe(true);
  });

  it("'what's inside this directory' maps to project.list_files", () => {
    expect(classifyIntent("what's inside this directory")).toBe("read");
    const m = matchReadTools("what's inside this directory");
    expect(m?.calls.some((c) => c.toolId === "project.list_files")).toBe(true);
  });

  it("explicit non-workspace locations stay MISSION (sandbox authorization)", () => {
    expect(classifyIntent("list directories in /tmp")).toBe("mission");
    expect(classifyIntent("what files are on my D drive")).toBe("mission");
    expect(matchWorkspaceListing("list directories in /tmp")).toBeNull();
  });

  it("relative subdirectories are workspace-scoped READ; absolute ones stay MISSION", () => {
    // A RELATIVE path is resolved INSIDE the sandbox by project.list_files
    // (absolute and `..` paths are refused), so "list directories inside
    // packages" is a bounded read — not a model mission. Measured live
    // 2026-12-10: it took 11.1s and answered "13 matches" (a repo search)
    // instead of the directory names.
    expect(classifyIntent("list files in src")).toBe("read");
    expect(matchWorkspaceListing("list files in src")?.path).toBe("src");
    expect(matchWorkspaceListing("show me the folders under packages")?.path).toBe("packages");
    expect(matchWorkspaceListing("list directories inside packages")?.path).toBe("packages");
    expect(matchWorkspaceListing("list directories inside packages")?.dirsOnly).toBe(true);
    // "directory contents" means files too — the narrower reading hid the
    // manifest from a root listing.
    expect(matchReadTools("List the actual directory contents.")?.calls[0]?.dirsOnly).toBe(false);
    expect(matchReadTools("list the folder contents")?.calls[0]?.dirsOnly).toBe(false);
    expect(matchWorkspaceListing("list directories in this project")?.path).toBe(".");
    // Locations that can leave the sandbox keep the agent lane.
    expect(classifyIntent("list directories in /tmp")).toBe("mission");
    expect(classifyIntent("list files in ../other-repo")).toBe("mission");
    expect(matchWorkspaceListing("list directories in /tmp")).toBeNull();
    expect(matchWorkspaceListing("what changed")).toBeNull();
    expect(matchWorkspaceListing("what framework is this")).toBeNull();
  });

  it("git-status reads do NOT gain a spurious list_files call", () => {
    const m = matchReadTools("what files changed");
    expect(m).not.toBeNull();
    expect(m!.calls.every((c) => c.toolId !== "project.list_files")).toBe(true);
  });

  it("formatDeterministicReadAnswer renders the REAL directory entries", () => {
    const result: ReadToolResult = {
      toolId: "project.list_files",
      label: "List project root",
      ms: 3,
      result: {
        status: "success",
        success: true,
        message: "4 entr(y/ies)",
        data: {
          files: [
            { name: "src", type: "dir" },
            { name: "packages", type: "dir" },
            { name: "package.json", type: "file" },
            { name: "AGENTS.md", type: "file" },
          ],
        } as ToolResult["data"],
      } as ToolResult,
    };
    const answer = formatDeterministicReadAnswer([result]);
    expect(answer).toContain("Top-level entries (4)");
    expect(answer).toContain("src/");
    expect(answer).toContain("packages/");
    expect(answer).toContain("package.json");
  });
});

// ─── Part 2: every lane ends through settleTurn ────────────────────

/**
 * Recording actions backed by a REAL WorkstreamStore — the same store
 * the cockpit dock reads overallStatus from. Mirrors the mid-run state
 * every lane creates (RUNNING holo, busy clock, running workstream)
 * then applies the lane's terminal settleTurn call.
 */
function laneHarness() {
  const workstream = new WorkstreamStore();
  const calls: string[] = [];
  let isProcessing = false;
  let busy = false;
  let holo: HoloState = "IDLE";
  let idleScheduled: number | null = null;

  // Simulate the mid-run state a lane leaves behind: workstream
  // "running" (as mission/tool events leave it), busy clock started,
  // composer locked, holo RUNNING.
  workstream.begin("tool", null, "in-flight work");
  isProcessing = true;
  busy = true;
  holo = "RUNNING";

  const actions: TurnSettleActions = {
    setIsProcessing: (v) => { isProcessing = v; calls.push(`setIsProcessing:${v}`); },
    stopBusy: () => { busy = false; calls.push("stopBusy"); },
    setHoloState: (s) => { holo = s; calls.push(`setHoloState:${s}`); },
    scheduleIdle: (ms) => { idleScheduled = ms; calls.push(`scheduleIdle:${ms}`); },
    workstreamPush: (mutate) => {
      calls.push("workstreamPush");
      mutate(workstream);
    },
  };

  return {
    actions,
    calls,
    state: () => ({ isProcessing, busy, holo, idleScheduled, overall: workstream.snapshot().overallStatus }),
  };
}

/** Assert the post-condition every lane must satisfy after settleTurn. */
function expectSettled(h: ReturnType<typeof laneHarness>): void {
  const s = h.state();
  expect(s.isProcessing).toBe(false);          // composer unlocked
  expect(s.busy).toBe(false);                 // footer timer halted
  expect(s.overall).not.toBe("running");      // dock tells the truth
  expect(s.overall).not.toBe("idle");         // a real terminal state
  expect(s.holo === "IDLE" || s.holo === "COMPLETE" || s.holo === "FAILED"
      || s.holo === "CANCELLED" || s.holo === "TIMEOUT").toBe(true);
}

describe("per-lane settlement contract (mirrors controller terminal paths)", () => {
  it("UTILITY lane — satisfied lookup settles complete/IDLE", () => {
    const h = laneHarness();
    // Mirror: utility satisfied path calls settleTurn("complete", IDLE).
    settleTurn(h.actions, "complete", { holoState: "IDLE" });
    expectSettled(h);
    expect(h.state().overall).toBe("complete");
  });

  it("UTILITY lane — thrown lookup settles failed (new catch path)", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
    expect(h.state().holo).toBe("FAILED");
    expect(h.state().idleScheduled).toBe(2000);
  });

  it("READ lane — all tools ok settles complete/COMPLETE", () => {
    const h = laneHarness();
    settleTurn(h.actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    expectSettled(h);
    expect(h.state().overall).toBe("complete");
  });

  it("READ lane — tool failure settles failed/FAILED", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
    expect(h.state().overall).toBe("failed");
  });

  it("READ lane — thrown error settles failed/FAILED", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
  });

  it("LOCAL-TOOL MISSION — success settles complete/COMPLETE", () => {
    const h = laneHarness();
    settleTurn(h.actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    expectSettled(h);
  });

  it("LOCAL-TOOL MISSION — tool failure settles failed/FAILED", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
  });

  it("LOCAL-TOOL MISSION — thrown error settles failed/FAILED", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
  });

  it("MACHINE lane — success settles complete/COMPLETE", () => {
    const h = laneHarness();
    settleTurn(h.actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    expectSettled(h);
  });

  it("MACHINE lane — command failure settles failed/FAILED", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
  });

  it("MACHINE lane — thrown mid-lane settles failed/FAILED (new catch)", () => {
    const h = laneHarness();
    settleTurn(h.actions, "failed", { holoState: "FAILED", idleDelayMs: 2000 });
    expectSettled(h);
  });

  it("SLASH gateway — success/cancelled/timeout/failed/throw all settle", () => {
    const cases: Array<[Parameters<typeof settleTurn>[1], HoloState]> = [
      ["complete", "COMPLETE"],
      ["cancelled", "CANCELLED"],
      ["failed", "TIMEOUT"],
      ["failed", "FAILED"],
    ];
    for (const [outcome, holo] of cases) {
      const h = laneHarness();
      settleTurn(h.actions, outcome, { holoState: holo, idleDelayMs: 2000 });
      expectSettled(h);
      expect(h.state().holo).toBe(holo);
    }
  });

  it("CHAT lane — complete stays IDLE-visible, cancelled/failed terminal", () => {
    for (const [outcome, holo] of [
      ["complete", "IDLE"],
      ["cancelled", "CANCELLED"],
      ["failed", "FAILED"],
    ] as Array<[Parameters<typeof settleTurn>[1], HoloState]>) {
      const h = laneHarness();
      // CHAT passes no idleDelayMs — the outcome stays visible until the
      // next turn's beginTurn() resets terminal truth.
      settleTurn(h.actions, outcome, { holoState: holo });
      expectSettled(h);
      expect(h.state().idleScheduled).toBeNull();
    }
  });

  it("MISSION lane — complete/cancelled/failed settle with mission state", () => {
    for (const [outcome, holo] of [
      ["complete", "COMPLETE"],
      ["cancelled", "CANCELLED"],
      ["failed", "FAILED"],
    ] as Array<[Parameters<typeof settleTurn>[1], HoloState]>) {
      const h = laneHarness();
      settleTurn(h.actions, outcome, { holoState: holo, idleDelayMs: 2000 });
      expectSettled(h);
    }
  });

  it("EARLY-RETURN lanes (local-fast, fs-route, capability gate) settle IDLE", () => {
    // These lanes never start busy state themselves, but settleTurn is
    // still the terminal call — it guarantees no stale RUNNING/
    // isProcessing from a previous turn survives into the answer.
    for (const lane of ["local-fast", "fs-route", "capability-gate"]) {
      const h = laneHarness();
      settleTurn(h.actions, "complete", { holoState: "IDLE" });
      expectSettled(h);
      expect(h.state().overall).toBe("complete");
      void lane;
    }
  });

  it("settleTurn after settleTurn (finally backstop) never re-breaks state", () => {
    const h = laneHarness();
    settleTurn(h.actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    settleTurn(h.actions, "complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    expectSettled(h);
    expect(h.state().overall).toBe("complete");
  });
});
