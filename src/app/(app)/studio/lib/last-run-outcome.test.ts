import { describe, it, expect } from "vitest";
import { latestRunOutcome, latestRunActivity, latestRunSettledAt, projectLastRun, projectLastRunSettledAt, formatRunTimestamp, failureSupersededBySave } from "./last-run-outcome";
import type { ChatMessage } from "../stores/useStudioAgentStore";

function msg(overrides: Partial<ChatMessage>): ChatMessage {
  return { role: "assistant", content: "x", ...overrides } as ChatMessage;
}

describe("latestRunOutcome", () => {
  it("returns null for an empty conversation", () => {
    expect(latestRunOutcome([])).toBeNull();
  });

  it("returns null when only user messages exist", () => {
    expect(latestRunOutcome([msg({ role: "user" })])).toBeNull();
  });

  it("returns failed when the latest settled assistant message failed", () => {
    expect(
      latestRunOutcome([msg({ role: "user" }), msg({ status: "failed" })]),
    ).toBe("failed");
  });

  it("a later completed run supersedes an earlier failure", () => {
    expect(
      latestRunOutcome([msg({ status: "failed" }), msg({ status: "completed" })]),
    ).toBe("completed");
  });

  it("a later failure supersedes an earlier completion", () => {
    expect(
      latestRunOutcome([msg({ status: "completed" }), msg({ status: "failed" })]),
    ).toBe("failed");
  });

  it("ignores a still-streaming message and reports the last settled outcome", () => {
    expect(
      latestRunOutcome([msg({ status: "failed" }), msg({ status: "streaming" })]),
    ).toBe("failed");
  });
});

describe("latestRunActivity", () => {
  it("returns null when no message carries execution evidence", () => {
    expect(
      latestRunActivity([msg({ status: "completed", content: "chat reply" })]),
    ).toBeNull();
  });

  it("returns the failed run's recorded activity", () => {
    const records = [
      { toolId: "read_file", success: true, summary: "Read package.json" },
      { toolId: "run_build", success: false, summary: "Build failed" },
    ];
    const result = latestRunActivity([
      msg({ role: "user" }),
      msg({ status: "failed", toolActivity: records }),
    ]);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe("failed");
    expect(result!.records).toEqual(records);
  });

  it("prefers the most recent run's activity over an older run's", () => {
    const older = [{ toolId: "a", summary: "old step" }];
    const newer = [{ toolId: "b", summary: "new step" }];
    const result = latestRunActivity([
      msg({ status: "completed", toolActivity: older }),
      msg({ status: "failed", toolActivity: newer }),
    ]);
    expect(result!.records).toEqual(newer);
    expect(result!.outcome).toBe("failed");
  });
});

describe("projectLastRun — project-level fallback across conversations", () => {
  it("returns null when no conversation has a settled run", () => {
    expect(projectLastRun([[], undefined, [msg({ role: "user" })]])).toBeNull();
  });

  it("the current conversation's own outcome wins over other conversations", () => {
    const result = projectLastRun([
      [msg({ status: "completed" })],
      [msg({ status: "failed", content: "older failure" })],
    ]);
    expect(result).toEqual({ outcome: "completed", failureNote: null });
  });

  it("falls back to the project's last run when the open conversation is fresh", () => {
    // Larry's case: SUDSY's only build failed in another conversation;
    // the open conversation is new/empty. Project truth must say failed.
    const result = projectLastRun([
      [],
      [msg({ role: "user" }), msg({ status: "failed", content: "All routes were unavailable." })],
    ]);
    expect(result).toEqual({ outcome: "failed", failureNote: "All routes were unavailable." });
  });

  it("skips unsettled (streaming) runs while looking for the project's last run", () => {
    const result = projectLastRun([
      [msg({ status: "streaming" })],
      [msg({ status: "completed" })],
    ]);
    expect(result).toEqual({ outcome: "completed", failureNote: null });
  });

  it("a later completed run in a more recent conversation supersedes an older failure", () => {
    const result = projectLastRun([
      [],
      [msg({ status: "completed" })],
      [msg({ status: "failed", content: "old failure" })],
    ]);
    expect(result).toEqual({ outcome: "completed", failureNote: null });
  });

  it("failureNote is whitespace-collapsed and bounded", () => {
    const long = `Failed.\n\n${"x".repeat(400)}`;
    const result = projectLastRun([[msg({ status: "failed", content: long })]]);
    expect(result?.outcome).toBe("failed");
    expect(result?.failureNote).not.toContain("\n");
    expect(result!.failureNote!.length).toBeLessThanOrEqual(240);
    expect(result?.failureNote).toContain("Failed.");
  });

  it("failureNote is null when the failed message carries no explanation", () => {
    const result = projectLastRun([[msg({ status: "failed", content: "   " })]]);
    expect(result).toEqual({ outcome: "failed", failureNote: null });
  });
});

describe("latestRunSettledAt — FR-076: dating the settled record", () => {
  it("returns the latest settled message's ms-epoch timestamp", () => {
    const at = new Date(2026, 11, 5, 14, 41).getTime();
    expect(
      latestRunSettledAt([msg({ status: "completed", createdAt: at - 1000 }), msg({ status: "failed", createdAt: at })]),
    ).toBe(at);
  });

  it("accepts ISO-string timestamps (canonical store messages)", () => {
    const iso = "2026-12-05T19:41:00.000Z";
    expect(
      latestRunSettledAt([{ role: "assistant", status: "failed", content: "x", createdAt: iso }]),
    ).toBe(Date.parse(iso));
  });

  it("returns null when no run has settled or the record has no usable time", () => {
    expect(latestRunSettledAt([])).toBeNull();
    expect(latestRunSettledAt([msg({ role: "user" })])).toBeNull();
    expect(latestRunSettledAt([msg({ status: "failed" })])).toBeNull();
    expect(
      latestRunSettledAt([{ role: "assistant", status: "failed", content: "x", createdAt: "not-a-date" }]),
    ).toBeNull();
  });

  it("ignores a still-streaming message and dates the last settled run", () => {
    const at = new Date(2026, 11, 5, 14, 41).getTime();
    expect(
      latestRunSettledAt([msg({ status: "failed", createdAt: at }), msg({ status: "streaming" })]),
    ).toBe(at);
  });
});

describe("projectLastRunSettledAt — FR-076: project fallback dating", () => {
  it("dates the first set with a settled run, in recency order", () => {
    const older = new Date(2026, 11, 4, 9, 0).getTime();
    const newer = new Date(2026, 11, 5, 14, 41).getTime();
    expect(
      projectLastRunSettledAt([
        [msg({ role: "user" })],
        [msg({ status: "failed", createdAt: newer })],
        [msg({ status: "failed", createdAt: older })],
      ]),
    ).toBe(newer);
  });

  it("returns null when no set has a settled run", () => {
    expect(projectLastRunSettledAt([[], undefined, [msg({ role: "user" })]])).toBeNull();
  });
});

describe("formatRunTimestamp — FR-076: the shared record dating", () => {
  it("renders a compact date + time", () => {
    const at = new Date(2026, 11, 5, 14, 41).getTime();
    const expected = `${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })} · ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    expect(formatRunTimestamp(at)).toBe(expected);
    expect(formatRunTimestamp(at)).toContain("Dec 5");
  });

  it("renders empty for an unusable timestamp", () => {
    expect(formatRunTimestamp(Number.NaN)).toBe("");
  });
});

describe("failureSupersededBySave — Duet #4: a good save clears the stale Failed pill", () => {
  const failedAt = new Date(2026, 11, 17, 19, 18).getTime();

  it("clears when the save landed after the failure settled", () => {
    expect(failureSupersededBySave(failedAt, failedAt + 60_000)).toBe(true);
  });

  it("does not clear when the save came first", () => {
    expect(failureSupersededBySave(failedAt, failedAt - 60_000)).toBe(false);
    expect(failureSupersededBySave(failedAt, failedAt)).toBe(false);
  });

  it("does not clear without usable timestamps", () => {
    expect(failureSupersededBySave(null, failedAt)).toBe(false);
    expect(failureSupersededBySave(failedAt, null)).toBe(false);
    expect(failureSupersededBySave(null, null)).toBe(false);
  });
});
