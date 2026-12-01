/**
 * Porcelain v1 parser — the ONE categorization of `git status
 * --porcelain=v1` output shared by every consumer (CLI git-state,
 * agent-core project.status, mission delta, status surfaces).
 *
 * Porcelain v1 line format: `XY <path>` where X = index (staged)
 * status, Y = worktree (unstaged) status. `??` = untracked,
 * `!!` = ignored (only with --ignored). Renames emit
 * `R  old -> new` in the path field; unmerged entries use the
 * two-letter conflict codes (DD, AU, UD, UA, DU, AA, UU).
 *
 * Pure functions — no I/O, fully unit-testable.
 */

/** One parsed porcelain v1 entry. */
export interface PorcelainEntry {
  /** Canonical repo-relative path (new path for renames). */
  path: string;
  /** Index (staged) status column. */
  x: string;
  /** Worktree (unstaged) status column. */
  y: string;
  /** True for `??` untracked entries. */
  untracked: boolean;
  /** True for `!!` ignored entries (only present with --ignored). */
  ignored: boolean;
  /** Index side carries a change (staged). */
  staged: boolean;
  /** Worktree side carries a change (unstaged). */
  unstaged: boolean;
  /** Rename (`R`) on either side. */
  renamed: boolean;
  /** Delete (`D`) on either side. */
  deleted: boolean;
  /** Unmerged/conflict entry (DD, AU, UD, UA, DU, AA, UU). */
  conflicted: boolean;
}

/** Aggregated porcelain counts for display surfaces. */
export interface PorcelainSummary {
  staged: number;
  unstaged: number;
  untracked: number;
  renamed: number;
  deleted: number;
  conflicted: number;
  /** Entries with any tracked change, excluding untracked/ignored —
   *  the historical `changed` count contract. */
  changed: number;
}

const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const IGNORED = new Set(["!!"]);

/**
 * Parse the path body of a porcelain v1 line (everything after `XY `).
 * Handles quoted paths ("a b.txt") and rename entries (`old -> new` —
 * the NEW path wins). Returns null for empty/unparseable bodies.
 */
export function parsePorcelainPath(body: string): string | null {
  let p = body.trimStart();
  // Rename entries: "old -> new" — the new path is the meaningful one.
  const arrow = p.indexOf(" -> ");
  if (arrow !== -1) p = p.slice(arrow + 4);
  // Quoted paths (spaces/special chars): strip quotes + unescape.
  if (p.startsWith("\"")) {
    const end = p.indexOf("\"", 1);
    if (end === -1) return null;
    p = p.slice(1, end);
    try {
      p = JSON.parse(`"${p}"`);
    } catch {
      // keep the raw inner text
    }
  }
  return p.length > 0 ? p : null;
}

/**
 * Parse porcelain v1 output into categorized entries. Lines shorter
 * than 4 chars or with unparseable paths are skipped.
 */
export function parsePorcelainEntries(porcelain: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  for (const raw of porcelain.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    const xy = `${x}${y}`;
    const path = parsePorcelainPath(line.slice(3));
    if (!path) continue;

    const untracked = xy === "??";
    const ignored = IGNORED.has(xy);
    const conflicted = UNMERGED.has(xy);
    const staged = !untracked && !ignored && x !== " " && x !== "?" && x !== "!";
    const unstaged = !untracked && !ignored && y !== " " && y !== "?" && y !== "!";

    entries.push({
      path,
      x,
      y,
      untracked,
      ignored,
      staged,
      unstaged,
      renamed: x === "R" || y === "R",
      deleted: x === "D" || y === "D",
      conflicted,
    });
  }
  return entries;
}

/** Categorized counts over porcelain v1 output. */
export function summarizePorcelain(porcelain: string): PorcelainSummary {
  const summary: PorcelainSummary = {
    staged: 0, unstaged: 0, untracked: 0, renamed: 0, deleted: 0, conflicted: 0, changed: 0,
  };
  for (const e of parsePorcelainEntries(porcelain)) {
    if (e.ignored) continue;
    if (e.untracked) { summary.untracked++; continue; }
    if (e.staged) summary.staged++;
    if (e.unstaged) summary.unstaged++;
    if (e.renamed) summary.renamed++;
    if (e.deleted) summary.deleted++;
    if (e.conflicted) summary.conflicted++;
    summary.changed++;
  }
  return summary;
}
