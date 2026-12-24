import { describe, expect, it } from "vitest";
import {
  checkVerdictRunByMessageId,
  checkVerdictsFromEvents,
} from "./message-check-verdicts";

const t0 = Date.parse("2026-12-24T21:14:00.000Z");
const iso = (s: number) => new Date(t0 + s * 1000).toISOString();

function message(
  id: string,
  status: string,
  created: number,
  updated: number,
  toolActivity?: Array<{ toolId: string; success?: boolean; summary: string }> | null,
) {
  return {
    id,
    role: "assistant",
    status,
    createdAt: iso(created),
    updatedAt: iso(updated),
    toolActivity: toolActivity ?? null,
  };
}

describe("checkVerdictsFromEvents", () => {
  it("extracts build_result verdicts in the live toolActivity shape", () => {
    const verdicts = checkVerdictsFromEvents([
      { payload: { kind: "build_start", check: "Completeness" } },
      { payload: { kind: "build_result", check: "Completeness", passed: false, errorCount: 1 } },
      { payload: { kind: "build_result", check: "Brief gallery", passed: false } },
      { payload: { kind: "build_result", check: "Layout", passed: true } },
      { payload: { kind: "quality_verdict", passed: false, reason: "thin" } },
    ]);
    expect(verdicts).toEqual([
      { toolId: "Completeness", success: false, summary: "Completeness: failed" },
      { toolId: "Brief gallery", success: false, summary: "Brief gallery: failed" },
      { toolId: "Layout", success: true, summary: "Layout: passed" },
    ]);
  });

  it("skips malformed payloads instead of inventing verdicts", () => {
    expect(
      checkVerdictsFromEvents([
        { payload: null },
        {},
        { payload: { kind: "build_result", passed: false } },
        { payload: { kind: "build_result", check: "Completeness" } },
        { payload: { kind: "build_result", check: "  ", passed: true } },
      ]),
    ).toEqual([]);
  });
});

describe("checkVerdictRunByMessageId", () => {
  it("pairs a completed run with its completed message (failed checks reload)", () => {
    const pairs = checkVerdictRunByMessageId(
      [message("m2", "completed", 2, 120)],
      [{ id: "run-1", status: "completed", createdAt: iso(1) }],
    );
    expect(pairs.get("m2")).toBe("run-1");
  });

  it("pairs a failed run with its failed message", () => {
    const pairs = checkVerdictRunByMessageId(
      [message("m2", "failed", 2, 32)],
      [{ id: "run-1", status: "failed", createdAt: iso(1) }],
    );
    expect(pairs.get("m2")).toBe("run-1");
  });

  it("never crosses terminal statuses", () => {
    const pairs = checkVerdictRunByMessageId(
      [message("m2", "completed", 2, 120)],
      [{ id: "run-1", status: "failed", createdAt: iso(1) }],
    );
    expect(pairs.size).toBe(0);
  });

  it("leaves messages that already carry toolActivity alone", () => {
    const pairs = checkVerdictRunByMessageId(
      [
        message("m2", "completed", 2, 120, [
          { toolId: "Completeness", success: false, summary: "Completeness: failed" },
        ]),
      ],
      [{ id: "run-1", status: "completed", createdAt: iso(1) }],
    );
    expect(pairs.size).toBe(0);
  });

  it("gives each run to the closest message, never an earlier run-less one", () => {
    const pairs = checkVerdictRunByMessageId(
      [message("m-old", "completed", 0, 5), message("m-new", "completed", 100, 220)],
      [{ id: "run-1", status: "completed", createdAt: iso(99) }],
    );
    expect(pairs.get("m-new")).toBe("run-1");
    expect(pairs.has("m-old")).toBe(false);
  });

  it("ignores non-terminal runs and messages", () => {
    const pairs = checkVerdictRunByMessageId(
      [message("m2", "streaming", 2, 120)],
      [{ id: "run-1", status: "running", createdAt: iso(1) }],
    );
    expect(pairs.size).toBe(0);
  });
});
