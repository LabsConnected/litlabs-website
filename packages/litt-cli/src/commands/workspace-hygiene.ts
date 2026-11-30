/**
 * litt workspace-hygiene — safe archival of untracked top-level entries.
 *
 * Item 8 of the 2026-11-29 CLI-unification handoff (P1). See
 * lib/workspace-hygiene.ts for the safety model: archiving MOVES files
 * to an explicit archive directory (never deletes), only "generated"
 * entries are ever eligible, and restoring never overwrites an
 * occupied path. Dry-run is the default for every mutating subcommand;
 * `--yes` is required to actually move anything.
 */

import { resolve, sep } from "node:path";
import { c, ok, warn, header, label, value, resolveProjectCwd } from "../lib/utils.js";
import {
  scanUntrackedEntries,
  planArchive,
  executeArchive,
  planRestore,
  executeRestore,
  type HygieneKind,
} from "../lib/workspace-hygiene.js";

const HELP = [
  "LiTT workspace hygiene — safe archival of untracked top-level entries",
  "",
  "Usage:",
  "  litt workspace-hygiene scan [--cwd <path>]",
  "  litt workspace-hygiene archive --archive-dir <path> [--yes] [--cwd <path>]",
  "  litt workspace-hygiene restore --manifest <path> [--yes]",
  "",
  "scan     Report every untracked top-level entry and its classification.",
  "archive  Plan (default) or execute (--yes) moving GENERATED entries only",
  "         to --archive-dir. Protected/secret-flagged/unclassified entries",
  "         are reported but never touched.",
  "restore  Plan (default) or execute (--yes) moving archived entries back.",
  "         Never overwrites a path that's occupied again.",
  "",
  "Nothing is ever deleted. Archiving and restoring are both plain moves,",
  "recorded in an atomically-written, checksummed manifest.",
].join("\n");

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const KIND_LABEL: Record<HygieneKind, string> = {
  protected: "protected",
  "secret-flagged": "secret-flagged (quarantine for review)",
  generated: "generated (archivable)",
  unclassified: "unclassified (preserved)",
};

export async function workspaceHygieneCommand(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }

  const sub = args[0];
  // --cwd is a GLOBAL flag the top-level dispatcher already consumes from
  // argv and promotes to LITT_CWD (see index.ts's "Project cwd override")
  // — it is never present in `args` by the time a command handler runs.
  // resolveProjectCwd() reads that same LITT_CWD env var (falling back to
  // process.cwd()), matching every other command's convention instead of
  // this command silently defaulting to the wrong directory.
  let cwd: string;
  try {
    cwd = resolveProjectCwd();
  } catch (error) {
    console.error(`${c.red}Error:${c.reset} ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const approved = args.includes("--yes");

  if (sub === "scan") {
    header("Workspace hygiene scan");
    const entries = scanUntrackedEntries(cwd);
    if (entries.length === 0) {
      ok("No untracked top-level entries.");
      return 0;
    }
    const counts: Record<HygieneKind, number> = { protected: 0, "secret-flagged": 0, generated: 0, unclassified: 0 };
    for (const entry of entries) {
      counts[entry.classification.kind]++;
      console.log(
        `${label(KIND_LABEL[entry.classification.kind] + ":")} ${value(entry.relativePath)} ${c.dim}(${entry.classification.reason})${c.reset}`,
      );
    }
    console.log();
    console.log(
      `${entries.length} total — ${counts.generated} archivable, ${counts.protected} protected, ` +
      `${counts["secret-flagged"]} secret-flagged, ${counts.unclassified} unclassified`,
    );
    return 0;
  }

  if (sub === "archive") {
    const archiveDirArg = flagValue(args, "--archive-dir");
    if (!archiveDirArg) {
      console.error("archive requires --archive-dir <path>");
      return 1;
    }
    const archiveDir = resolve(archiveDirArg);
    if (archiveDir === cwd || archiveDir.startsWith(cwd + sep)) {
      console.error("--archive-dir must be OUTSIDE the workspace being archived.");
      return 1;
    }

    const plan = planArchive(cwd, archiveDir);
    header(approved ? "Archiving" : "Archive plan (dry run — pass --yes to execute)");
    if (plan.toArchive.length === 0) {
      ok("Nothing to archive — no generated entries found.");
    }
    for (const item of plan.toArchive) {
      console.log(`${c.cyan}→${c.reset} ${item.entry.relativePath}`);
    }
    if (plan.excluded.length > 0) {
      console.log();
      console.log(`${c.dim}${plan.excluded.length} entries left untouched:${c.reset}`);
      for (const entry of plan.excluded) {
        console.log(`  ${c.dim}${entry.relativePath} (${KIND_LABEL[entry.classification.kind]})${c.reset}`);
      }
    }

    if (!approved) {
      console.log();
      warn("Dry run only — nothing was moved. Re-run with --yes to execute.");
      return 0;
    }

    const manifest = await executeArchive(plan);
    console.log();
    ok(`Moved ${manifest.files.length} entries to ${archiveDir}`);
    ok(`Manifest: ${resolve(archiveDir, "manifest.json")}`);
    return 0;
  }

  if (sub === "restore") {
    const manifestPath = flagValue(args, "--manifest");
    if (!manifestPath) {
      console.error("restore requires --manifest <path>");
      return 1;
    }
    const plan = await planRestore(resolve(manifestPath));
    if (!plan) {
      console.error(`Could not read a valid manifest at ${manifestPath}`);
      return 1;
    }

    header(approved ? "Restoring" : "Restore plan (dry run — pass --yes to execute)");
    for (const item of plan.items) {
      if (item.blockedReason) {
        warn(`${item.record.originalRelativePath}: BLOCKED — ${item.blockedReason}`);
      } else {
        console.log(`${c.cyan}←${c.reset} ${item.record.originalRelativePath}`);
      }
    }

    if (!approved) {
      console.log();
      warn("Dry run only — nothing was moved. Re-run with --yes to execute.");
      return 0;
    }

    const result = await executeRestore(plan);
    console.log();
    ok(`Restored ${result.restored.length} entries.`);
    if (result.skipped.length > 0) {
      warn(`${result.skipped.length} entries left in the archive (blocked — see above).`);
    }
    return 0;
  }

  console.error(`Unknown subcommand: ${sub}\n\n${HELP}`);
  return 1;
}
