/**
 * frame-budget — how many terminal rows each region may claim.
 *
 * Ink does not clip. When the tree renders more rows than the terminal has,
 * every frame scrolls the screen: the alternate-screen contents shift, rows
 * appear duplicated, and the composer jumps. This is exactly what a phone
 * does on every keystroke — the soft keyboard opening or closing resizes the
 * terminal by 10–20 rows — and the old `Math.max(6, rows - header - 5)` floor
 * could overflow a 24-row screen once the keyboard took half of it.
 *
 * Rule: header + content + chrome <= rows whenever the terminal is tall
 * enough to show the composer at all (rows >= headerRows + 4). The content
 * region gives up rows first; the composer line is never dropped, because
 * losing it means losing the keyboard target.
 *
 * The status bar has up to two rows:
 *   row 1  runtime state (always, when the bar is shown)
 *   row 2  the persistent context strip (genuinely tall viewports only)
 * The strip is the last thing added to the frame and therefore the first
 * thing held back: on a phone, on a 24-row terminal, or while the live
 * workstream dock owns the center, the bar stays on one row and the
 * transcript keeps its accepted height. The spare row is kept whenever
 * the terminal can afford it — a frame that paints every row scrolls the
 * alternate screen on every repaint (the 80x24 mid-run garble case).
 */

/** Chrome below the content region at full height, matching the shell's
 *  composition: marginTop(1) + divider(1) + composer(1) + status(2) +
 *  one spare row. The spare is not decoration: a frame that paints every
 *  row of the terminal makes Ink scroll once per repaint (the 80x24
 *  mid-run garble case in shell-ansi-grid.test.tsx). */
export const CHROME_ROWS = 6;

/** Rows the status bar may occupy this frame. */
export type StatusRows = 0 | 1 | 2;

export interface FrameBudget {
  /** Rows the transcript/welcome region may occupy (>= 1). */
  contentRows: number;
  /** Rows actually spent on chrome this frame. */
  chromeRows: number;
  /** Paint the status bar (dropped first when the viewport is short). */
  showStatusBar: boolean;
  /** Rows the status bar will paint (0 when dropped). */
  statusRows: StatusRows;
  /** True when the viewport withheld the context strip. */
  contextRowWithheld: boolean;
  /** True when the context strip (status row 2) fits. */
  showContextRow: boolean;
  /** Retained for call-site compatibility — the strip now owns this row. */
  showHintSlack: boolean;
}

export interface FrameBudgetOptions {
  /** The live workstream dock owns the center — keep the bar on one row so
   *  the dock's rows are not taken by chrome. */
  compactStatus?: boolean;
  /** Terminal width. A phone-width terminal keeps the one-row bar: the
   *  strip would only repeat model · locus, which row 1 already carries. */
  columns?: number;
}

export function computeFrameBudget(
  rows: number,
  headerRows: number,
  options: FrameBudgetOptions = {},
): FrameBudget {
  const total = Math.max(1, rows | 0);
  const header = Math.max(0, headerRows | 0);
  const available = total - header;

  // Two status rows are a luxury: they need a genuinely tall viewport and
  // must not compete with the workstream dock. 3 chrome rows (margin +
  // divider + composer) + the status bar otherwise leave the content
  // region its accepted height. The spare row is kept whenever it fits.
  // One consolidated status strip (model · provider · locus · workspace)
  // is the ONLY place that information lives — the header no longer
  // carries a second copy. It is therefore kept on narrow terminals too:
  // dropping it on a phone removed the project/execution context entirely.
  // formatStatusContext truncates to the terminal width, so this costs a
  // row, never a wrapped line.
  const canAffordStrip = !options.compactStatus && available >= 18;
  const statusRows: StatusRows = canAffordStrip ? 2 : available >= 9 ? 1 : 0;
  const slack = available >= 16 ? 1 : 0;
  const chromeRows = 3 + statusRows + slack;
  const contentRows = Math.max(1, available - chromeRows);

  return {
    contentRows,
    chromeRows,
    statusRows,
    showStatusBar: statusRows > 0,
    showContextRow: statusRows === 2,
    contextRowWithheld: statusRows === 1,
    showHintSlack: false,
  };
}
