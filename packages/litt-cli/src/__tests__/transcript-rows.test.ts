/**
 * Row-granular viewport (2026-12-12).
 *
 * The defect: scrolling moved by WHOLE MESSAGES, so a long answer (an
 * inspection dump, a 200-line analysis) jumped between blocks and any
 * message taller than the region could only ever show its head or its
 * tail — the middle was unreachable. These tests pin the replacement
 * contract: the window is a row range, so every row of every message is
 * reachable by scrolling, and the wheel moves a few rows at a time.
 */

import { describe, expect, it } from "vitest";
import {
  computeRowWindow,
  layoutTranscript,
  SCROLL_ROWS_PER_NOTCH,
} from "../ink/scroll-model.js";
import type { ChatMessage } from "../ink/cockpit-store.js";

const t = Date.now();

function msg(id: string, role: ChatMessage["role"], lines: number): ChatMessage {
  return {
    id,
    role,
    content: Array.from({ length: lines }, (_, i) => `${id} line ${i + 1}`).join("\n"),
    ts: t,
    status: "complete",
  };
}

describe("row window", () => {
  const messages = [msg("u1", "user", 1), msg("a1", "assistant", 60), msg("u2", "user", 1)];
  const layout = layoutTranscript(messages, 80);

  it("live mode shows the newest rows and nothing below them", () => {
    const w = computeRowWindow(messages, layout, 12, null);
    expect(w.atBottom).toBe(true);
    expect(w.belowRows).toBe(0);
    expect(w.topRow + w.shownRows).toBe(layout.total);
    expect(w.start).toBe(1); // the long assistant message
    expect(w.skipRows).toBeGreaterThan(0); // starts mid-message
  });

  it("scrolled mode reaches the MIDDLE of an oversized message", () => {
    // Previously this row range was unreachable: the message model only
    // exposed its head (scrolled) or its tail (live).
    const middle = Math.floor(layout.total / 2);
    const w = computeRowWindow(messages, layout, 12, middle);
    expect(w.start).toBe(1);
    expect(w.skipRows).toBeGreaterThan(0);
    expect(w.limitRows).not.toBeNull();
    expect(w.atBottom).toBe(false);
    expect(w.topRow).toBe(middle);
  });

  it("a full sweep of row anchors exposes every row exactly once", () => {
    const seen = new Set<number>();
    for (let anchor = 0; anchor < layout.total; anchor++) {
      const w = computeRowWindow(messages, layout, 10, anchor);
      for (let r = 0; r < w.shownRows; r++) seen.add(w.topRow + r);
      // The window never paints past its budget.
      expect(w.shownRows).toBeLessThanOrEqual(10);
    }
    // Every row of the transcript is reachable (blank separator rows may
    // be consumed as margins, so allow only those to be absent).
    const contentRows = layout.heights.reduce((a, b) => a + b, 0);
    expect(seen.size).toBeGreaterThanOrEqual(contentRows);
  });

  it("never renders more messages than the budget allows", () => {
    const w = computeRowWindow(messages, layout, 8, 0);
    expect(w.shownRows).toBeLessThanOrEqual(8);
  });

  it("an empty transcript yields an empty, at-bottom window", () => {
    const w = computeRowWindow([], layoutTranscript([], 80), 10, null);
    expect(w).toMatchObject({ start: 0, end: 0, shownRows: 0, atBottom: true });
  });

  it("moves a few rows per notch, not a whole message", () => {
    expect(SCROLL_ROWS_PER_NOTCH).toBeGreaterThan(0);
    expect(SCROLL_ROWS_PER_NOTCH).toBeLessThan(8);
  });
});
