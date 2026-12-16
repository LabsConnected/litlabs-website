/**
 * Project visibility rules for clean-start Studio (2026-12-16).
 *
 * History is complete: generic shells (LiTT Chat, Global LiTT, …),
 * system rows, and legacy rows all stay listed for their owner —
 * nothing here hides or de-duplicates history. The only decision
 * this module makes is which row an *explicitly requested* latest
 * fallback may open: the newest normal, non-generic project.
 * Clean-start surfaces never call that fallback, so no history row
 * auto-opens on Studio entry.
 */
const GENERIC = new Set([
  "global litt",
  "litt chat",
  "untitled project",
  "my first project",
]);

export const isGenericProjectName = (name?: string | null): boolean =>
  GENERIC.has((name ?? "").trim().toLowerCase());

export interface VisibilityRow {
  name?: string | null;
  is_system?: boolean | null;
  isSystem?: boolean | null;
}

/**
 * Newest row an explicit latest-fallback may open, or null when the
 * owner has only generic shells / system rows. Rows must already be
 * ordered newest-first by the caller. Generic and system rows are
 * skipped, never hidden from history.
 */
export function pickLatestFallbackProject<T extends VisibilityRow>(
  rows: T[],
): T | null {
  return (
    rows.find(
      (row) =>
        row.is_system !== true &&
        row.isSystem !== true &&
        !isGenericProjectName(row.name),
    ) ?? null
  );
}
