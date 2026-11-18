/**
 * Local Project Bridge — device-side project discovery.
 *
 * Read-only listing of candidate project folders inside this device's
 * authorized local workspace roots (LITT_LOCAL_WORKSPACE_ROOTS). The
 * Next.js layer proxies this to the signed-in user; nothing here
 * mutates the filesystem. Every candidate is re-canonicalized through
 * resolveAuthorizedLocalWorkspacePath, so junctions/symlinks that
 * escape the roots are never advertised.
 */

import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  authorizedLocalRoots,
  resolveAuthorizedLocalWorkspacePath,
} from "./local-paths";

export interface DiscoveredLocalProject {
  /** Canonical absolute path — safe to submit as `path` at registration. */
  path: string;
  name: string;
  hasGit: boolean;
  hasPackageJson: boolean;
  /** Shallow heuristic: looks like a runnable/editable project. */
  projectish: boolean;
}

export interface LocalDiscoveryResult {
  roots: string[];
  projects: DiscoveredLocalProject[];
  /** Set when no roots are configured — the feature is disabled. */
  disabled?: boolean;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".cache",
  ".turbo",
  "coverage",
  ".nuxt",
  ".output",
  ".litt",
]);

const MAX_SCAN_DIRS = 500;
const MAX_RESULTS = 200;
/** How deep below each authorized root to look for project folders. */
const MAX_DEPTH = 2;

function isHidden(name: string): boolean {
  return name.startsWith(".");
}

/**
 * Scan authorized roots for candidate project directories. Returns
 * canonical paths only; callers still must re-validate at registration
 * (this listing is a hint, never authority).
 */
export function discoverLocalProjects(
  env: NodeJS.ProcessEnv = process.env,
): LocalDiscoveryResult {
  const rawRoots = authorizedLocalRoots(env);
  if (rawRoots.length === 0) {
    return { roots: [], projects: [], disabled: true };
  }

  const roots: string[] = [];
  for (const raw of rawRoots) {
    try {
      roots.push(resolveAuthorizedLocalWorkspacePath(raw, env));
    } catch {
      // A configured root that no longer resolves is skipped, not fatal.
    }
  }

  const projects: DiscoveredLocalProject[] = [];
  const seen = new Set<string>();
  let scanned = 0;

  const walk = (dir: string, depth: number) => {
    if (scanned >= MAX_SCAN_DIRS || projects.length >= MAX_RESULTS) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_DIRS || projects.length >= MAX_RESULTS) return;
      if (!entry.isDirectory() || isHidden(entry.name) || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      scanned++;
      const candidate = join(dir, entry.name);
      let canonical: string;
      try {
        canonical = resolveAuthorizedLocalWorkspacePath(candidate, env);
      } catch {
        continue; // junction/symlink escape or vanished — never advertise
      }
      if (seen.has(canonical)) continue;
      seen.add(canonical);

      const hasGit = existsSync(join(canonical, ".git"));
      const hasPackageJson = existsSync(join(canonical, "package.json"));
      const hasIndex =
        existsSync(join(canonical, "index.html")) ||
        existsSync(join(canonical, "src")) ||
        hasGit;
      const projectish = hasPackageJson || hasIndex;
      projects.push({
        path: canonical,
        name: entry.name,
        hasGit,
        hasPackageJson,
        projectish,
      });

      if (depth < MAX_DEPTH) walk(canonical, depth + 1);
    }
  };

  for (const root of roots) walk(root, 1);
  // Project-looking folders first, then the rest alphabetically.
  projects.sort((a, b) =>
    a.projectish === b.projectish
      ? a.name.localeCompare(b.name)
      : a.projectish
        ? -1
        : 1,
  );
  return { roots, projects };
}
