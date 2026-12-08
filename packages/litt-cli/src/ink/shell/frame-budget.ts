/**
 * frame-budget — how many terminal rows each region may claim.
 *
 * Ink does not clip. When the tree renders more rows than the terminal has,
 * every frame scrolls the screen: the alternate-screen contents shift, rows
 * appear duplicated, and the composer jumps. This is exactly what a phone
 * does on every keystroke — the soft keyboard opening or closing resizes the
 * terminal by 10–20 rows — and the old `Math.max(6, rows - header - 5)`
 * floor could overflow a 24-row screen once the keyboard took half of it.
 *
 * Rule: header + content + chrome <= rows whenever the terminal is tall
 * enough to show the composer at all (rows >= headerRows + 4). The content
 * region gives up rows first; the composer line is never dropped, because
 * losing it means losing the keyboard target.
 */

/** Chrome below the content region, matching the shell's composition:
 *  marginTop(1) + divider(1) + composer(1) + status(1) + hint slack(1). */
export const CHROME_ROWS = 5;

export interface FrameBudget {
  /** Rows the transcript/welcome region may occupy (>= 1). */
  contentRows: number;
  /** Rows actually spent on chrome this frame. */
  chromeRows: number;
  /** Paint the status bar (dropped first when the viewport is short). */
  showStatusBar: boolean;
  /** Reserve the conditional COMMAND/CONTEXT hint row (tall viewports only). */
  showHintSlack: boolean;
}

export function computeFrameBudget(rows: number, headerRows: number): FrameBudget {
  const total = Math.max(1, rows | 0);
  const header = Math.max(0, headerRows | 0);
  const available = total - header;

  // 3 chrome rows (margin + divider + composer) + status bar leave 5 rows of
  // content — the minimum where a transcript window still means something.
  const showStatusBar = available >= 9;
  const showHintSlack = available >= 16;
  const chromeRows = 3 + (showStatusBar ? 1 : 0) + (showHintSlack ? 1 : 0);
  const contentRows = Math.max(1, available - chromeRows);

  return { contentRows, chromeRows, showStatusBar, showHintSlack };
}
