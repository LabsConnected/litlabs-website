/**
 * Regression test — same tool, different (varying) inputs, every call
 * succeeding, must still trip a breaker. The existing duplicateCallRefusal
 * only catches byte-identical repeats; this is the gap Studio's
 * agent-loop-v2.ts already closed (countSameToolNonWritingStreak,
 * SAME_TOOL_STREAK_LIMIT, commit 513c11ed) but litt-agent-core never got.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { countSameToolNonWritingStreak, SAME_TOOL_STREAK_LIMIT } from "../agent-loop.js";
import type { AgentToolCallRecord } from "../agent-loop.js";

function record(toolId: string, success: boolean): AgentToolCallRecord {
  return {
    toolId,
    toolName: toolId,
    inputs: {},
    result: { status: success ? "success" : "failed", success, message: "", data: {} },
    durationMs: 1,
  } as AgentToolCallRecord;
}

describe("countSameToolNonWritingStreak", () => {
  it("counts a trailing run of successful calls to the SAME tool regardless of inputs", () => {
    const records = [record("package.inspect", true), record("package.inspect", true), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 3);
    assert.ok(3 >= SAME_TOOL_STREAK_LIMIT);
  });

  it("stops counting at a different tool", () => {
    const records = [record("package.inspect", true), record("project.read_file", true), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 1);
  });

  it("stops counting at a failed call", () => {
    const records = [record("package.inspect", false), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 1);
  });

  it("never counts project.write_file (the designated mutation signal)", () => {
    const records = [record("project.write_file", true), record("project.write_file", true), record("project.write_file", true)];
    assert.equal(countSameToolNonWritingStreak(records, "project.write_file"), 0);
  });
});
