/**
 * P0 — EVIDENCE-BACKED completion reporting.
 *
 * The report is built from runtime truth (the tool-call ledger and mission
 * steps), never from model prose. It must never claim success without at
 * least one successful tool result, and must always show failures.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { formatEvidenceBackedCompletion } from "../completion-report.js";
import type { Mission } from "../missions/mission-entities.js";

function call(toolId: string, success: boolean, message = ""): { toolId: string; result: { success: boolean; message: string } } {
  return { toolId, result: { success, message } };
}

test("verified run with successful evidence names the evidence", () => {
  const report = formatEvidenceBackedCompletion({
    verified: true,
    termination: "complete",
    toolCalls: [
      call("project.status", true, "clean working tree"),
      call("project.test", true, "42 tests passed"),
    ],
    durationMs: 12_300,
  });
  assert.match(report, /Verified by 2 successful tool result\(s\) · 12\.3s/);
  assert.match(report, /✓ project\.status — clean working tree/);
  assert.match(report, /✓ project\.test — 42 tests passed/);
});

test("a verified flag with zero successful evidence never claims success", () => {
  const report = formatEvidenceBackedCompletion({
    verified: true,
    toolCalls: [],
  });
  assert.match(report, /NOT verified/);
  assert.match(report, /no successful tool evidence/);
  assert.doesNotMatch(report, /^Verified by/);
});

test("all-failed run reports failure with the real messages", () => {
  const report = formatEvidenceBackedCompletion({
    verified: false,
    termination: "verification_failed",
    toolCalls: [
      call("project.read_file", false, "ENOENT: no such file"),
      call("project.check", false, "typecheck exited 2"),
    ],
  });
  assert.match(report, /NOT verified/);
  assert.match(report, /2 call\(s\) ran, all failed/);
  assert.match(report, /Loop termination: verification_failed/);
  assert.match(report, /✗ project\.read_file — ENOENT/);
  assert.match(report, /✗ project\.check — typecheck exited 2/);
});

test("partial success is reported honestly, with failures visible", () => {
  const report = formatEvidenceBackedCompletion({
    verified: false,
    toolCalls: [
      call("project.status", true, "clean"),
      call("project.build", false, "build exited 1"),
    ],
  });
  assert.match(report, /NOT verified — 1 of 2 tool call\(s\) succeeded/);
  assert.match(report, /✓ project\.status/);
  assert.match(report, /✗ project\.build/);
});

test("step counts come from the mission, not from the model", () => {
  const mission = {
    steps: [
      { id: "s1", status: "passed" },
      { id: "s2", status: "passed" },
      { id: "s3", status: "failed" },
    ],
  } as unknown as Mission;
  const report = formatEvidenceBackedCompletion({
    verified: false,
    toolCalls: [call("project.status", true, "ok")],
    mission,
  });
  assert.match(report, /Mission steps: 2\/3 passed/);
});

test("long evidence lists are capped with a remainder count", () => {
  const many = Array.from({ length: 12 }, (_, i) => call(`project.tool${i}`, true, `ok ${i}`));
  const report = formatEvidenceBackedCompletion({ verified: true, toolCalls: many, maxLines: 3 });
  assert.match(report, /… \+9 more successful call\(s\)/);
});
