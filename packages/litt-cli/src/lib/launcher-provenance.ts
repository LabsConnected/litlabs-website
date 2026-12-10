/**
 * Launcher provenance.
 *
 * File-backed launchers are only aliases. The authoritative runtime is the
 * package's dist/index.js, and the entry Node is executing is the final proof.
 * Keeping this comparison pure makes Windows, WSL and Termux report the same
 * semantic result even though their shim formats differ.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type LauncherKind = "file" | "function";

export interface LauncherCandidate {
  path: string;
  target: string | null;
  kind?: LauncherKind;
}

export interface LauncherProvenanceInput {
  packageDir: string;
  runningEntry: string | null;
  candidates: LauncherCandidate[];
  /**
   * True when this process is running a development/linked-worktree build
   * rather than the globally installed one. A global `litt` launcher that
   * points at the stable install is then EXPECTED, not a conflict — it is a
   * reportable fact, not a failure.
   */
  devBuild?: boolean;
}

export interface LauncherProvenance {
  authoritativeEntry: string;
  runningEntry: string | null;
  candidates: LauncherCandidate[];
  status: "canonical" | "dev" | "conflict" | "unresolved";
  conflicts: string[];
  /** Expected divergences in a dev run (informational only). */
  notes: string[];
}

function pathApi(value: string): typeof win32 | typeof posix {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\") ? win32 : posix;
}

function normalizeForCompare(value: string): string {
  const api = pathApi(value);
  const normalized = api.normalize(value);
  return api === win32 ? normalized.toLowerCase() : normalized;
}

/**
 * Canonical form for comparison: resolve symlinks and junctions first.
 *
 * A Windows launcher invokes the package through a junction
 * (`node_modules/@litlabs1/litt-cli`), so the running entry and the
 * authoritative entry are the same bytes under two strings. Comparing raw
 * strings reported that as a conflict on every Windows install, and the
 * Termux `~/bin/litt` dispatcher was compared with itself. Resolving both
 * sides (falling back to the raw path when a side does not exist) is the
 * semantic comparison the check was always meant to make.
 */
function canonicalForCompare(value: string): string {
  try {
    return existsSync(value) ? realpathSync(value) : value;
  } catch {
    return value;
  }
}

function samePath(left: string, right: string): boolean {
  if (normalizeForCompare(left) === normalizeForCompare(right)) return true;
  return normalizeForCompare(canonicalForCompare(left)) ===
    normalizeForCompare(canonicalForCompare(right));
}

/** Resolve the dist/index.js embedded in pnpm's cmd, ps1, or sh shim. */
export function parseLauncherShimTarget(shimPath: string, content: string): string | null {
  const quoted = [...content.matchAll(/["']([^"'\r\n]+)["']/g)].map((match) => match[1]);
  let raw = quoted.find((value) => /(?:^|[\\/])litt-cli[\\/]dist[\\/]index\.js$/i.test(value)) ?? null;
  // The Termux dispatcher assigns its target without quotes
  // (`REAL_LITT=/data/.../litt-cli/dist/index.js`), which no quoted token
  // matches — the doctor then compared the shim with itself and reported a
  // permanent conflict on a correct install.
  if (!raw) {
    const bare = /(?:^|[=\s])((?:~|\/)[^\s"'`;|)]*litt-cli[\\/]dist[\\/]index\.js)/m.exec(content);
    raw = bare?.[1] ?? null;
  }
  if (!raw) return null;

  const api = pathApi(shimPath);
  let candidate = (raw.startsWith("~") ? api.join(homedir(), raw.slice(1)) : raw)
    .replace(/^%~dp0[\\/]?/i, "")
    .replace(/^%dp0%[\\/]?/i, "")
    .replace(/^\$basedir[\\/]?/i, "");

  if (api.isAbsolute(candidate)) return api.normalize(candidate);
  candidate = candidate.replace(/[\\/]/g, api.sep);
  return api.resolve(api.dirname(shimPath), candidate);
}

export function assessLauncherProvenance(input: LauncherProvenanceInput): LauncherProvenance {
  const api = pathApi(input.packageDir);
  const authoritativeEntry = api.join(input.packageDir, "dist", "index.js");
  const conflicts: string[] = [];
  const notes: string[] = [];

  if (input.runningEntry && !samePath(input.runningEntry, authoritativeEntry)) {
    conflicts.push(`running entry differs: ${input.runningEntry}`);
  }

  for (const candidate of input.candidates) {
    if (candidate.target && !samePath(candidate.target, authoritativeEntry)) {
      const message = `launcher targets another entry: ${candidate.target}`;
      if (input.devBuild) {
        if (!notes.includes(message)) {
          notes.push(message);
        }
      } else if (!conflicts.includes(message)) {
        conflicts.push(message);
      }
    }
  }

  const unresolved = !input.runningEntry || input.candidates.length === 0 ||
    input.candidates.some((candidate) => !candidate.target);

  return {
    authoritativeEntry,
    runningEntry: input.runningEntry,
    candidates: input.candidates,
    status: conflicts.length > 0
      ? "conflict"
      : notes.length > 0 && input.devBuild
        ? "dev"
        : unresolved
          ? "unresolved"
          : "canonical",
    conflicts,
    notes,
  };
}

function launcherPaths(): string[] {
  try {
    const executable = process.platform === "win32" ? "where" : "which";
    const args = process.platform === "win32" ? ["litt"] : ["-a", "litt"];
    const output = execFileSync(executable, args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

export function discoverLauncherCandidates(): LauncherCandidate[] {
  return launcherPaths().map((launcherPath) => {
    if (!existsSync(launcherPath)) return { path: launcherPath, target: null, kind: "file" as const };
    try {
      const content = readFileSync(launcherPath, "utf8");
      const parsed = parseLauncherShimTarget(launcherPath, content);
      if (parsed) {
        const target = existsSync(parsed) ? realpathSync(parsed) : parsed;
        return { path: launcherPath, target, kind: "file" as const };
      }
    } catch {
      // Binary/symlink launchers are resolved below.
    }
    try {
      return { path: launcherPath, target: realpathSync(launcherPath), kind: "file" as const };
    } catch {
      return { path: launcherPath, target: null, kind: "file" as const };
    }
  });
}

export function collectLauncherProvenance(
  packageDir: string,
  runningEntry: string | null,
  options: { devBuild?: boolean } = {},
): LauncherProvenance {
  return assessLauncherProvenance({
    packageDir,
    runningEntry,
    candidates: discoverLauncherCandidates(),
    ...(options.devBuild ? { devBuild: true } : {}),
  });
}
