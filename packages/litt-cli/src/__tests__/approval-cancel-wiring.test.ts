/**
 * Approval-cancel wiring — regression for the swallowed-Esc bug.
 *
 * Observed live (drive-run7): Esc pressed while `⚠ APPROVAL` owned the
 * keyboard did NOTHING — ApprovalUX accepted an optional onCancelMission
 * prop ("Esc = deny + stop the mission") but app.tsx never passed it, so
 * `onCancelMission?.()` was a no-op and the mission kept running (and
 * kept requesting approvals) until verification failed on its own.
 *
 * These are source-level assertions matching the repo's wiring-test
 * convention (see activity-stream-stage1.test.tsx).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appSrc = readFileSync(join(here, "..", "ink", "app.tsx"), "utf8");
const approvalSrc = readFileSync(join(here, "..", "ink", "approval-ux.tsx"), "utf8");
const controllerSrc = readFileSync(join(here, "..", "ink", "controller.ts"), "utf8");

describe("approval Esc/Ctrl+C cancel wiring", () => {
  it("app.tsx passes onCancelMission to ApprovalUX", () => {
    expect(appSrc).toMatch(/<ApprovalUX[\s\S]*?onCancelMission=\{cancelActiveWork\}/);
  });

  it("cancelActiveWork aborts every execution layer", () => {
    // The cancellation lifecycle moved into the controller (run-scoped:
    // one owner for abort + fence + settle). Esc must still reach every
    // layer — the controller's cancelActiveTurn is that single path.
    const fn = appSrc.match(/const cancelActiveWork = useCallback\(\(\) => \{([\s\S]*?)\}, \[/);
    expect(fn).not.toBeNull();
    const body = fn![1];
    expect(body).toContain("session.cancel()");
    expect(body).toContain("controller.cancelActiveTurn()");
    expect(body).toContain("approvalBridge.cancel()");
    expect(body).toContain("clearApproval()");

    const turnCancel = controllerSrc.match(/const cancelActiveTurn = useCallback\(\(\) => \{([\s\S]*?)\}, \[/);
    expect(turnCancel).not.toBeNull();
    const turnBody = turnCancel![1];
    expect(turnBody).toContain("currentRemoteModelRef.current?.cancel()");
    expect(turnBody).toContain("activeRunAbortRef.current?.abort()");
    expect(turnBody).toContain("markTurnCancelled(turn)");
    expect(turnBody).toContain("fenceRun(");
    expect(turnBody).toContain('holoState: "CANCELLED"');
  });

  it("cancellation settles the transcript and stops lanes that have not started yet", () => {
    const turnCancel = controllerSrc.match(/const cancelActiveTurn = useCallback\(\(\) => \{([\s\S]*?)\}, \[/);
    expect(turnCancel).not.toBeNull();
    // The live assistant record is resolved at Esc, not left to the lane.
    expect(turnCancel![1]).toContain("cancelAssistantMessage(null, {})");

    // CHAT + MISSION inherit a cancel that landed while they were still
    // classifying/routing: the freshly minted abort controller is aborted
    // before the loop starts.
    const inherited = controllerSrc.match(
      /if \(cancelRequestedRef\.current\) activeRunAbortRef\.current\?\.abort\(\)/g,
    ) ?? [];
    expect(inherited.length).toBeGreaterThanOrEqual(2);

    // MACHINE checks the cancel between commands and passes the predicate in.
    expect(controllerSrc).toContain("isCancelled: () => cancelRequestedRef.current");
    expect(controllerSrc).toMatch(/for \(const cmd of commands\) \{\s*\/\/ ─── Cancelled batch guard/);

    // The MISSION cancelled branch finalizes the assistant record.
    expect(controllerSrc).toMatch(/finalized\.outcome === "cancelled"[\s\S]*?status: "cancelled"/);
  });

  it("app-level Esc and Ctrl+C both route through cancelActiveWork", () => {
    expect(appSrc).toMatch(/key\.escape[\s\S]*?cancelActiveWork\(\)/);
    expect(appSrc).toMatch(/isCtrl\(input, key, "c"\)[\s\S]*?cancelActiveWork\(\)/);
  });

  it("ApprovalUX Esc and Ctrl+C invoke onCancelMission", () => {
    expect(approvalSrc).toMatch(/isEscape\(key, input\)[\s\S]*?onCancelMission\?\.\(\)/);
    expect(approvalSrc).toMatch(/key\.ctrl[\s\S]*?onCancelMission\?\.\(\)/);
  });
});
