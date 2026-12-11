/**
 * Mission delta — separates REPOSITORY STATE from MISSION DELTA
 * (dogfood P0: "29 files changed" must never be attributed to a
 * read-only mission when the repo was already dirty before it).
 *
 *   - Capture a Git baseline (porcelain file paths) at mission start.
 *   - At completion, compare the current porcelain against the baseline.
 *   - Files dirty in BOTH are pre-existing — never attributed to the
 *     mission (even if the mission touched the same file further).
 *   - Files newly dirty → changed by the mission.
 *   - Files that were dirty at baseline and are now clean → reverted
 *     by the mission.
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parsePorcelainEntries, parsePorcelainPath } from "./git-state.js";

// Re-exported for back-compat — the canonical implementation lives in
// git-state.ts so EVERY porcelain consumer shares one parser.
export { parsePorcelainPath };

/** Parse porcelain v1 lines into canonical file paths.
 *  Handles `XY path`, `?? untracked`, quoted paths ("a b.txt"), and
 *  rename entries (`R  old -> new` — the NEW path wins). Delegates to
 *  the shared categorized parser in git-state.ts. */
export function porcelainPaths(porcelain: string): string[] {
  return parsePorcelainEntries(porcelain).map((e) => e.path);
}

export interface MissionDelta {
  /** Files the mission made dirty (newly changed/untracked). */
  added: string[];
  /** Files the mission cleaned up (were dirty at baseline, now clean). */
  removed: string[];
  /** All AUTHORED files attributed to the mission (added + removed). */
  changed: string[];
  /** Build output/caches the mission produced — never counted as edits. */
  generated: string[];
}

/**
 * Build output and caches are PRODUCED by verification, not authored by
 * the mission. A mission that merely ran a typecheck or a build leaves
 * tsconfig.tsbuildinfo and dist/** dirty; reporting those as "files
 * changed by this mission" tells the user LiTT edited their source when
 * it did not.
 *
 * Matched on canonical forward-slash porcelain paths.
 */
const GENERATED_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)dist\//,
  /(^|\/)\.next\//,
  /(^|\/)node_modules\//,
  /(^|\/)coverage\//,
  /(^|\/)[^/]*\.tsbuildinfo$/,
  /(^|\/)\.turbo\//,
  /(^|\/)test-results\//,
  /(^|\/)playwright-report\//,
];

/** Is this path a build artifact / cache rather than authored source? */
export function isGeneratedArtifact(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return GENERATED_PATH_PATTERNS.some((re) => re.test(p));
}

/**
 * Compare baseline vs current dirty file sets — the mission's delta.
 *
 * `changed` carries only authored source, which is what "N files changed
 * by this mission" must mean. Generated artifacts the mission produced
 * are reported separately in `generated` so they stay visible without
 * being misattributed as edits.
 */
export function computeMissionDelta(
  baselineFiles: string[],
  currentFiles: string[],
): MissionDelta {
  const baseline = new Set(baselineFiles);
  const current = new Set(currentFiles);
  const addedAll = [...current].filter((f) => !baseline.has(f)).sort();
  const removedAll = [...baseline].filter((f) => !current.has(f)).sort();

  const added = addedAll.filter((f) => !isGeneratedArtifact(f));
  const removed = removedAll.filter((f) => !isGeneratedArtifact(f));
  const generated = [...addedAll, ...removedAll].filter(isGeneratedArtifact).sort();

  return { added, removed, changed: [...added, ...removed], generated };
}

/** A bounded content-change baseline for projects that are not in Git.
 *
 * `truncated` records that the scan hit its safety cap. A truncated
 * baseline can only ever prove changes to files it actually observed —
 * it must never report the unvisited remainder as "added" or "removed". */
export interface FilesystemMissionBaseline extends Map<string, string> {
  truncated?: boolean;
}

/** Hard limits for the non-Git baseline scan.
 *
 * Without them, `litt ask` launched from a home directory (or any huge
 * tree) walked EVERY file with a stat before the first model call: the
 * CLI printed "Asking:" and then sat silent for minutes with no answer
 * and no error — indistinguishable from an incomplete generation. The cap
 * is far above a real project's authored file count; generated trees
 * (node_modules, dist, .git…) are already skipped.
 */
export const FILESYSTEM_BASELINE_MAX_ENTRIES = 50_000;
export const FILESYSTEM_BASELINE_MAX_MS = 600;

/**
 * Snapshot regular files without following symlinks. Generated/cache trees
 * are skipped up front so a build cannot be reported as authored work.
 * Bounded by entry count AND wall clock so it can never stall a turn.
 */
export function captureFilesystemMissionBaseline(
  root: string,
  options: { maxEntries?: number; maxMs?: number } = {},
): FilesystemMissionBaseline {
  const maxEntries = options.maxEntries ?? FILESYSTEM_BASELINE_MAX_ENTRIES;
  const deadline = Date.now() + (options.maxMs ?? FILESYSTEM_BASELINE_MAX_MS);
  const baseline: FilesystemMissionBaseline = new Map();

  const visit = (directory: string, relativeDirectory: string): void => {
    if (baseline.truncated) return;
    if (baseline.size >= maxEntries || Date.now() > deadline) {
      baseline.truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      if (isGeneratedArtifact(entry.isDirectory() ? `${relativePath}/` : relativePath)) continue;
      if (entry.isSymbolicLink()) continue;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (baseline.size >= maxEntries || Date.now() > deadline) {
        baseline.truncated = true;
        return;
      }
      try {
        const stat = statSync(absolutePath);
        baseline.set(relativePath, `${stat.size}:${stat.mtimeMs}`);
      } catch {
        // A file that disappears during the snapshot is absent from it.
      }
    }
  };

  visit(root, "");
  return baseline;
}

/** Compare two non-Git filesystem snapshots, including edits and deletes. */
export function computeFilesystemMissionDelta(
  baseline: FilesystemMissionBaseline,
  current: FilesystemMissionBaseline,
): MissionDelta {
  // A truncated snapshot never observed part of the tree, so it cannot
  // prove an addition or a removal. Only files present in BOTH snapshots
  // are comparable; everything else is unknown, not "changed".
  const truncated = baseline.truncated || current.truncated;
  const paths = truncated
    ? [...baseline.keys()].filter((path) => current.has(path))
    : [...new Set([...baseline.keys(), ...current.keys()])];
  const changed = paths
    .filter((path) => baseline.get(path) !== current.get(path))
    .filter((path) => !isGeneratedArtifact(path))
    .sort();
  return { added: changed, removed: [], changed, generated: [] };
}
