/**
 * Chronological interleaving — settled turns own their activity.
 *
 * The defect class: a pinned feed at the bottom of the screen described
 * only the newest turn. Scrolling back showed answers with no record of
 * the reads, checks and edits that produced them.
 *
 * Contract: an activity entry belongs to the assistant turn whose
 * timestamp window [message.ts, next message.ts) contains it. Attribution
 * is derived from real timestamps, the newest turn is excluded (its feed
 * is live), and the rows reserved in the layout match what is rendered.
 */

import { describe, it, expect } from "vitest";
import {
  activitiesByTurn,
  turnActivityRows,
  turnActivitySummary,
  TURN_ACTIVITY_EXPANDED_MAX,
} from "../ink/timeline.js";
import { layoutTranscript } from "../ink/scroll-model.js";
import type { ActivityEntry, ChatMessage } from "../ink/cockpit-store.js";

function msg(
  id: string,
  role: "user" | "assistant",
  ts: number,
  content = "x",
): ChatMessage {
  return { id, role, content, ts, status: "complete" };
}

function act(id: string, ts: number, text = "read src/a.ts"): ActivityEntry {
  return { id, ts, type: "tool", text };
}

describe("activitiesByTurn", () => {
  it("attributes entries to the assistant turn that was running", () => {
    const messages = [
      msg("u1", "user", 100),
      msg("a1", "assistant", 110),
      msg("u2", "user", 200),
      msg("a2", "assistant", 210),
    ];
    const events = [
      act("e0", 90), // before any turn — not attributed
      act("e1", 120), // inside a1
      act("e2", 190), // still inside a1 (before u2)
      act("e3", 220), // inside a2, but a2 is the live turn
    ];

    const byTurn = activitiesByTurn(messages, events);
    expect(byTurn.get("a1")?.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(byTurn.has("a2")).toBe(false);
    expect(byTurn.has("u1")).toBe(false);
  });

  it("never duplicates the newest turn's activity", () => {
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 110)];
    const byTurn = activitiesByTurn(messages, [act("e1", 120)]);
    expect([...byTurn.keys()]).toEqual([]);
  });

  it("returns nothing for a single-message or empty conversation", () => {
    expect(activitiesByTurn([], [act("e1", 10)]).size).toBe(0);
    expect(activitiesByTurn([msg("a1", "assistant", 10)], [act("e1", 20)]).size).toBe(0);
  });

  it("handles a retried assistant turn without stealing its neighbour's events", () => {
    const messages = [
      msg("u1", "user", 100),
      msg("a1", "assistant", 110),
      msg("a1r", "assistant", 150),
      msg("u2", "user", 200),
    ];
    const byTurn = activitiesByTurn(messages, [act("e1", 120), act("e2", 160)]);
    expect(byTurn.get("a1")?.map((e) => e.id)).toEqual(["e1"]);
    expect(byTurn.get("a1r")?.map((e) => e.id)).toEqual(["e2"]);
  });
});

describe("turn activity rows", () => {
  const entries = [act("e1", 1), act("e2", 2), act("e3", 3), act("e4", 4), act("e5", 5)];

  it("reserves one row when collapsed", () => {
    expect(turnActivityRows(entries, false)).toBe(1);
  });

  it("reserves the summary row plus the expanded entries, capped", () => {
    expect(turnActivityRows(entries, true)).toBe(1 + TURN_ACTIVITY_EXPANDED_MAX);
    expect(turnActivityRows([act("e1", 1)], true)).toBe(2);
  });

  it("reserves nothing for a turn with no activity", () => {
    expect(turnActivityRows([], false)).toBe(0);
    expect(turnActivityRows([], true)).toBe(0);
  });
});

describe("layout includes settled activity rows", () => {
  it("adds the reserved rows to the transcript total", () => {
    const messages = [
      msg("u1", "user", 100),
      msg("a1", "assistant", 110, "answer"),
      msg("u2", "user", 200),
      msg("a2", "assistant", 210, "latest"),
    ];
    const base = layoutTranscript(messages, 80);
    const withRows = layoutTranscript(messages, 80, {
      activityRows: new Map([["a1", 3]]),
    });
    expect(withRows.total).toBe(base.total + 3);
    expect(withRows.heights[1]).toBe(base.heights[1] + 3);
    expect(withRows.heights[3]).toBe(base.heights[3]);
  });
});

describe("turn summary", () => {
  it("is human-readable and never a bare identifier", () => {
    expect(turnActivitySummary([act("e1", 1, "Read src/a.ts")])).toBe("1 action · Read src/a.ts");
    expect(turnActivitySummary([act("e1", 1, "Read a"), act("e2", 2, "Run tests")])).toBe(
      "2 actions · Run tests",
    );
  });
});
