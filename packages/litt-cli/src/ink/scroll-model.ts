/**
 * Transcript scroll model — separates LOGICAL transcript, VIEWPORT
 * rendering, and SCROLL POSITION (dogfood P0).
 *
 *   - The logical transcript lives in the CockpitStore / ChatTranscriptStore.
 *     It is NEVER mutated because content no longer fits on screen.
 *   - The viewport renders only the slice of messages that fits the
 *     fixed content region (the composer/status never move).
 *   - The scroll position is a message anchor: the index of the top
 *     visible message. `null` = LIVE mode (auto-follow the newest).
 *
 * Live mode: the largest suffix of messages that fits the region —
 * streaming automatically follows the bottom.
 * Scrolled mode: a fixed anchor; as new messages arrive below, the
 * viewport stays put and the "↓ N new" indicator grows. End returns to
 * live. When the viewport naturally reaches the newest content, the
 * caller returns to live mode (auto-follow resumes).
 *
 * Paging (PgUp/PgDn) moves the anchor by a page of messages; the page
 * size is set by the shell from the live-mode visible count.
 */

import type { ChatMessage } from "./cockpit-store.js";
import { estimateMessageHeight } from "./chat-transcript.js";
import { wrapText } from "./text-wrap.js";

/** Rows reserved for the scroll indicator in scrolled mode. */
export const SCROLL_INDICATOR_ROWS = 2;

export interface TranscriptLayout {
  /** Rendered height (rows) of each message. */
  heights: number[];
  /** prefix[i] = total rows of messages[0..i-1]. */
  prefix: number[];
  /** Total rendered rows of the whole transcript. */
  total: number;
}

export interface TranscriptLayoutOptions {
  /**
   * Extra rows rendered directly beneath a message — the collapsed (or
   * expanded) per-turn activity summary, keyed by message id. See
   * timeline.ts. Counted here so the viewport budget, the row window and
   * the rendered frame agree: a row the layout does not know about is a
   * row that pushes the composer off a phone screen.
   */
  activityRows?: ReadonlyMap<string, number>;
}

export function layoutTranscript(
  messages: ChatMessage[],
  width: number,
  options: TranscriptLayoutOptions = {},
): TranscriptLayout {
  const heights = messages.map(
    (m) => estimateMessageHeight(m, width) + (options.activityRows?.get(m.id) ?? 0),
  );
  const prefix: number[] = [0];
  for (let i = 0; i < heights.length; i++) {
    // Each message after the first has marginTop={1} in TranscriptArea.
    // Include it so the budget accurately reflects the rendered height.
    const margin = i > 0 ? 1 : 0;
    prefix.push(prefix[prefix.length - 1] + heights[i] + margin);
  }
  return { heights, prefix, total: prefix[prefix.length - 1] ?? 0 };
}

export interface ViewportResult {
  /** Index of the first visible message. */
  start: number;
  /** Index after the last visible message (exclusive). */
  end: number;
  /** True when the viewport reaches the newest content (live). */
  atBottom: boolean;
  /** True when older messages exist above the viewport. */
  hasAbove: boolean;
  /** Messages hidden below the viewport (0 when atBottom). */
  belowCount: number;
  /** False when a single message is taller than the region (natural flow). */
  fits: boolean;
}

/**
 * Tail-clip a single message so it can occupy at most `maxRows` rows.
 *
 * When one message is taller than the whole content region, the shell used
 * to fall back to natural flow: the frame grew past the terminal, Ink
 * scrolled it, and on a phone the composer left the screen entirely. The
 * reader wants the NEWEST part of a long/streaming answer, so keep the tail
 * and mark the cut — the logical transcript is untouched.
 */
export function clipTextToRows(text: string, maxRows: number, width: number): string {
  if (maxRows <= 0) return "";
  const lines = wrapText(text, width);
  if (lines.length <= maxRows) return text;
  const keep = Math.max(1, maxRows - 1);
  return ["… earlier text clipped · PgUp to read the start", ...lines.slice(-keep)].join("\n");
}

/**
 * Head-clip the same oversized message for SCROLLED mode: the reader has
 * paged up to it and wants its beginning, so keep the head and point at
 * the newest rows (PgDn). Together the two views expose the whole logical
 * message without growing the frame past the terminal.
 */
export function clipTextToRowsHead(text: string, maxRows: number, width: number): string {
  if (maxRows <= 0) return "";
  const lines = wrapText(text, width);
  if (lines.length <= maxRows) return text;
  const keep = Math.max(1, maxRows - 1);
  return [...lines.slice(0, keep), "… later text clipped · PgDn for the newest output"].join("\n");
}

/**
 * Compute the viewport slice for the region.
 *
 * @param anchor  index of the top visible message, or null for live.
 * @param reserveRows rows to keep free (scroll indicator) in scrolled mode.
 */
export function computeViewport(
  messages: ChatMessage[],
  layout: TranscriptLayout,
  regionHeight: number,
  anchor: number | null,
  reserveRows = 0,
): ViewportResult {
  const n = messages.length;
  if (n === 0) {
    return { start: 0, end: 0, atBottom: true, hasAbove: false, belowCount: 0, fits: true };
  }

  // The caller subtracts the rows its indicator occupies; `reserveRows`
  // remains accepted for callers that prefer to keep the region size and
  // let the model subtract the indicator itself.
  const budget = Math.max(4, regionHeight - reserveRows);

  if (anchor === null) {
    // LIVE — the largest suffix that fits.
    let start = n;
    while (start > 0 && layout.total - layout.prefix[start - 1] <= budget) start--;
    if (start === n) {
      // Even the newest message alone is taller than the region.
      return { start: n - 1, end: n, atBottom: true, hasAbove: n - 1 > 0, belowCount: 0, fits: false };
    }
    return { start, end: n, atBottom: true, hasAbove: start > 0, belowCount: 0, fits: true };
  }

  // SCROLLED — greedy forward from the anchor.
  const start = Math.min(Math.max(0, anchor), n - 1);
  let end = start;
  while (end < n && layout.prefix[end + 1] - layout.prefix[start] <= budget) end++;
  if (end === start) {
    // The anchored message alone is taller than the region.
    return { start, end: start + 1, atBottom: false, hasAbove: start > 0, belowCount: n - (start + 1), fits: false };
  }
  const atBottom = end === n;
  return { start, end, atBottom, hasAbove: start > 0, belowCount: n - end, fits: true };
}

/**
 * PgUp — move the anchor up one page (toward the oldest content).
 * From live, anchor = the top of the live window.
 */
export function pageUpAnchor(
  anchor: number | null,
  messageCount: number,
  pageSize: number,
  liveStart: number,
): number {
  const base = anchor ?? liveStart;
  return Math.max(0, base - Math.max(1, pageSize));
}

/**
 * PgDn — move the anchor down one page (toward the newest content).
 * Returns null when the bottom is reached (return to live).
 */
export function pageDownAnchor(
  anchor: number | null,
  messageCount: number,
  pageSize: number,
): number | null {
  if (anchor === null) return null;
  const next = anchor + Math.max(1, pageSize);
  return next >= messageCount ? null : next;
}

/** Home — jump to the oldest content. */
export function homeAnchor(): number {
  return 0;
}

/** End — return to live (auto-follow). */
export function endAnchor(): null {
  return null;
}

// ─── Row-granular viewport (2026-12-12) ────────────────────────────
// The message-level `computeViewport` above is still correct for budget
// math, but it is the wrong unit for READING: a 60-line answer moved the
// viewport by the whole block, and anything taller than the region could
// only show its head (scrolled) or its tail (live) — the middle was
// unreachable, which is what made long inspections feel trapped. A row
// window slices the SAME layout at line granularity, so wheel notches and
// finger drags move a few lines and every line of a long answer is
// reachable.

/** Rows a single wheel notch / drag notch moves. Small enough to feel
 *  continuous on a phone, large enough not to need dozens of swipes. */
export const SCROLL_ROWS_PER_NOTCH = 3;

/** A row-granular viewport: which messages to render, and how much of the
 *  first/last one is visible. Indices are absolute in the logical
 *  transcript; `skipRows`/`limitRows` only affect the edge messages. */
export interface RowWindow {
  /** First rendered message index. */
  start: number;
  /** Exclusive end message index. */
  end: number;
  /** Content rows skipped at the top of messages[start]. */
  skipRows: number;
  /** Content rows shown of messages[end-1] (null = the whole message). */
  limitRows: number | null;
  /** Absolute row index of the first painted row (for the position label). */
  topRow: number;
  /** Rows actually painted. */
  shownRows: number;
  atBottom: boolean;
  hasAbove: boolean;
  /** Rows hidden below the window. */
  belowRows: number;
}

const EMPTY_WINDOW: RowWindow = {
  start: 0, end: 0, skipRows: 0, limitRows: null,
  topRow: 0, shownRows: 0, atBottom: true, hasAbove: false, belowRows: 0,
};

/**
 * Compute the row window for the region.
 *
 * @param anchor absolute row index of the top visible row, or null for
 *               LIVE (follow the newest rows).
 * @param reserveRows rows kept free below the window (scroll indicator).
 */
export function computeRowWindow(
  messages: ChatMessage[],
  layout: TranscriptLayout,
  regionHeight: number,
  anchor: number | null,
  reserveRows = 0,
): RowWindow {
  const n = messages.length;
  if (n === 0) return EMPTY_WINDOW;
  const budget = Math.max(4, Math.floor(regionHeight) - Math.max(0, reserveRows));
  const total = layout.total;

  const topRow = anchor === null
    ? Math.max(0, total - budget)
    : Math.max(0, Math.min(Math.floor(anchor), Math.max(0, total - 1)));

  // Locate the message that owns topRow. prefix[i+1] - prefix[i] covers the
  // message's content rows plus its one-row top margin (i > 0), so a
  // window that starts on the margin simply begins at that message's
  // first content row.
  let idx = 0;
  while (idx < n - 1 && layout.prefix[idx + 1] <= topRow) idx++;
  const contentTop = layout.prefix[idx] + (idx > 0 ? 1 : 0);
  const skipRows = Math.max(0, Math.min(Math.max(0, layout.heights[idx] - 1), topRow - contentTop));

  let used = layout.heights[idx] - skipRows;
  let end = idx + 1;
  let limitRows: number | null = null;
  // The anchored message alone can be taller than the region (the exact
  // case that used to be unreachable): show the next `budget` rows of it.
  if (used > budget) {
    limitRows = budget;
    used = budget;
    end = idx + 1;
  }
  while (limitRows === null && end < n) {
    const h = layout.heights[end];
    if (used + 1 + h <= budget) {
      used += 1 + h;
      end++;
      continue;
    }
    // Fill the remaining rows with the head of the next message rather
    // than leaving a gap — this is what makes scrolling continuous.
    const partial = budget - used - 1;
    if (partial >= 2) {
      used += 1 + partial;
      end++;
      limitRows = partial;
    }
    break;
  }

  const atBottom = end === n;
  return {
    start: idx,
    end,
    skipRows,
    limitRows,
    topRow,
    shownRows: used,
    atBottom,
    hasAbove: topRow > 0,
    belowRows: Math.max(0, total - (topRow + used)),
  };
}

/** Scrollbar track glyphs — filled / empty. */
const BAR_FILLED = "█";
const BAR_EMPTY = "░";

/**
 * Position indicator for scrolled history — the terminal's replacement for
 * a scrollbar. Compact enough for a 40-column phone:
 *
 *   ↑ 8 older · ↓ 2 new · ▕███░░░░░▏ 40% · Ctrl+End latest
 *
 * `percent` is how much of the logical transcript sits ABOVE/AT the
 * viewport bottom, so 100% means the newest content is on screen.
 */
export function scrollPositionLabel(
  viewport: Pick<ViewportResult, "start" | "end" | "hasAbove" | "belowCount">,
  totalMessages: number,
  options: { barWidth?: number; hint?: string } = {},
): string {
  const total = Math.max(1, totalMessages);
  const percent = Math.max(0, Math.min(100, Math.round((viewport.end / total) * 100)));
  const barWidth = options.barWidth ?? 8;
  const filled = Math.round((percent / 100) * barWidth);
  const bar = BAR_FILLED.repeat(filled) + BAR_EMPTY.repeat(Math.max(0, barWidth - filled));
  const parts: string[] = [];
  if (viewport.hasAbove) parts.push(`↑ ${viewport.start} older`);
  if (viewport.belowCount > 0) parts.push(`↓ ${viewport.belowCount} new`);
  parts.push(`${bar} ${percent}%`);
  // Esc is the one key present on every phone keyboard and desktop
  // terminal — the escape hatch out of scrolled history ("never trapped
  // in inspection mode"). Ctrl+End still works as the explicit jump.
  const hint = options.hint ?? "Esc latest";
  if (hint) parts.push(hint);
  return parts.join(" · ");
}
