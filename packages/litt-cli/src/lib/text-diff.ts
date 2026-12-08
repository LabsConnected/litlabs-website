/**
 * text-diff — pure line-level diff for the approval-preview UI.
 *
 * Not git-based (unlike lib/diff-view.ts): the content being previewed
 * here is a PROPOSED write that has not touched disk yet, so there is no
 * git diff to read. This compares the proposed content directly against
 * whatever is on disk right now.
 */

export type DiffLineType = "add" | "del" | "ctx";

export interface DiffLine {
  type: DiffLineType;
  text: string;
}

/** A run of unchanged context lines longer than the kept window, collapsed.
 *  These lines are VERIFIED byte-identical between old and new — safe to
 *  drop from display because nothing here is actually changing. */
export interface SkippedRun {
  type: "skip";
  count: number;
}

/** Real, possibly-changed content that was cut from display for size —
 *  distinct from SkippedRun: this is NOT a claim that these lines are
 *  unchanged, only that this preview could not show all of them. */
export interface OmittedRun {
  type: "omitted";
  count: number;
}

export type HunkEntry = DiffLine | SkippedRun | OmittedRun;

/**
 * Line-level diff via classic LCS dynamic programming, on already-split
 * line arrays. Exported separately from diffLines (below) so a caller
 * that already has line arrays — e.g. approval-preview.ts, which splits
 * once for its own prefix/suffix trim — never has to round-trip through
 * join()+split() to use it. That round-trip is not just wasteful: an
 * array holding exactly one empty-string element (`[""]`, a real blank
 * line) joins to `""`, which is indistinguishable from "zero lines" —
 * silently losing a real line. Fine for the CLI-generated file sizes
 * this previews; callers must bound input size themselves since this
 * is O(n*m).
 */
export function diffLineArrays(a: readonly string[], b: readonly string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;

  const dp: Uint32Array[] = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      result.push({ type: "ctx", text: a[i] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: "del", text: a[i] });
      i++;
    } else {
      result.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < n) { result.push({ type: "del", text: a[i] }); i++; }
  while (j < m) { result.push({ type: "add", text: b[j] }); j++; }
  return result;
}

/**
 * String-based convenience wrapper over diffLineArrays. An empty string
 * is treated as zero lines (not one blank line) — the natural reading
 * for "no content at all", e.g. a brand-new file. A caller that already
 * has line arrays where that distinction matters (a real blank line
 * vs. no line) should call diffLineArrays directly instead of joining.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.length ? oldText.split("\n") : [];
  const b = newText.length ? newText.split("\n") : [];
  return diffLineArrays(a, b);
}

/**
 * Collapse long unchanged runs down to a context window around each
 * change, replacing the hidden middle with a SkippedRun marker — the
 * same shape a unified diff hunk uses, so neither "collapsed" nor
 * "expanded" display ever has to render thousands of unchanged lines
 * for a two-line edit.
 */
export function toHunks(lines: DiffLine[], context = 2): HunkEntry[] {
  const out: HunkEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type !== "ctx") {
      out.push(line);
      i++;
      continue;
    }
    // Start of a ctx run — find its extent.
    let j = i;
    while (j < lines.length && lines[j].type === "ctx") j++;
    const runLength = j - i;
    const isFirstRun = i === 0;
    const isLastRun = j === lines.length;
    const keepStart = isFirstRun ? 0 : context;
    const keepEnd = isLastRun ? 0 : context;
    if (runLength <= keepStart + keepEnd) {
      for (let k = i; k < j; k++) out.push(lines[k]);
    } else {
      for (let k = i; k < i + keepStart; k++) out.push(lines[k]);
      const skipped = runLength - keepStart - keepEnd;
      if (skipped > 0) out.push({ type: "skip", count: skipped });
      for (let k = j - keepEnd; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return out;
}
