/**
 * ProjectProfile — bounded, read-only repository identity discovery.
 *
 * ONE evidence path for "what is this project" questions. Every lane
 * (READ tools, local-tool missions, fast-lane answers, Studio tools)
 * answers framework / package-manager / scripts / dependency questions
 * from this single bounded scan instead of each surface re-deriving
 * (or failing to derive) the same facts from a raw package.json dump.
 *
 * Bounds (this runs on every read-intent prompt — it must stay cheap):
 *   - reads ONLY package.json files and lockfile/marker existence;
 *   - never recurses the tree — workspace packages are discovered only
 *     through DECLARED workspace globs, capped at MAX_WORKSPACE_PACKAGES;
 *   - dependency lists are names only (no version resolution, no registry
 *     lookups);
 *   - no git subprocesses — git evidence stays with project.status /
 *     project.branch / project.log, which already share one parser.
 *
 * Pure filesystem reads — fully synchronous, fully unit-testable.
 */

import * as fs from "fs";
import * as path from "path";

/** Cap on workspace package.json reads — a huge monorepo must not turn
 *  a status question into a tree walk. */
const MAX_WORKSPACE_PACKAGES = 100;
/** Cap on dependency names reported per section. */
const MAX_DEPENDENCIES = 200;
/** Cap on script entries reported. */
const MAX_SCRIPTS = 100;

export interface ProjectProfile {
  /** Absolute project root that was scanned. */
  root: string;
  /** Directory basename — the repository/workspace name surfaces use. */
  dirName: string;
  /** True when <root>/package.json exists and parsed. */
  hasPackageJson: boolean;
  /** package.json `name` (may be scoped, e.g. "@litlabs1/litt-cli"). */
  packageName: string | null;
  /** package.json `version`. */
  version: string | null;
  /** package.json `description` (may be null). */
  description: string | null;
  /** Detected UI/framework — see FRAMEWORK_RULES. null when unknown. */
  framework: string | null;
  /** Detected package manager from lockfiles. null when none found. */
  packageManager: string | null;
  /** True when tsconfig.json exists at the root. */
  hasTsConfig: boolean;
  /** True for pnpm workspaces or a package.json `workspaces` field. */
  isMonorepo: boolean;
  /** Names of scripts declared in package.json (sorted, capped). */
  scripts: string[];
  /** Union of dependency names across deps/devDeps/peerDeps (sorted,
   *  capped). Names only — never versions or resolved trees. */
  dependencies: string[];
  /** Count of dependencies (pre-cap) for honest "N dependencies". */
  dependencyCount: number;
  /** Declared workspace package names found under workspace globs
   *  (bounded). Empty for single-package repos. */
  workspacePackages: string[];
}

// ─── Framework detection ──────────────────────────────────────────

/**
 * Ordered framework rules — first match wins. Keys are package.json
 * dependency names; `anyOf` requires ALL listed deps present.
 * This is the ONE framework table: the CLI's detectProject and the
 * project.profile tool both consume it so they can never disagree.
 */
const FRAMEWORK_RULES: ReadonlyArray<{
  framework: string;
  deps: readonly string[];
}> = [
  { framework: "Next.js", deps: ["next"] },
  { framework: "Create React App", deps: ["react-scripts"] },
  { framework: "Vite + React", deps: ["vite", "react"] },
  { framework: "Vite", deps: ["vite"] },
  { framework: "Astro", deps: ["astro"] },
  { framework: "Remix", deps: ["@remix-run/dev"] },
  { framework: "SvelteKit", deps: ["@sveltejs/kit"] },
  { framework: "Svelte", deps: ["svelte"] },
  { framework: "Nuxt", deps: ["nuxt"] },
  { framework: "Vue", deps: ["vue"] },
  { framework: "Angular", deps: ["@angular/core"] },
  { framework: "React Native", deps: ["react-native"] },
  { framework: "Electron", deps: ["electron"] },
];

/**
 * Detect the UI framework from a merged dependency-name set.
 * Returns null when no rule matches — callers must not guess.
 */
export function detectFramework(dependencyNames: Iterable<string>): string | null {
  const deps = new Set(dependencyNames);
  for (const rule of FRAMEWORK_RULES) {
    if (rule.deps.every((d) => deps.has(d))) return rule.framework;
  }
  return null;
}

// ─── Package manager ───────────────────────────────────────────────

const LOCKFILE_MANAGERS: ReadonlyArray<{ file: string; manager: string }> = [
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "package-lock.json", manager: "npm" },
  { file: "bun.lockb", manager: "bun" },
  { file: "bun.lock", manager: "bun" },
];

/**
 * Detect the package manager from lockfile presence at `root`.
 * Returns null when no lockfile exists — callers may then probe
 * installed managers, but must not assume npm.
 */
export function detectPackageManager(root: string): string | null {
  for (const { file, manager } of LOCKFILE_MANAGERS) {
    try {
      if (fs.existsSync(path.join(root, file))) return manager;
    } catch {
      // unreadable entry — keep looking
    }
  }
  return null;
}

// ─── Bounded workspace discovery ──────────────────────────────────

/**
 * Read the declared workspace globs ("packages/*", "apps/*") from
 * pnpm-workspace.yaml or package.json `workspaces`. Returns directory
 * globs relative to root. Never scans the filesystem for globs — only
 * the DECLARED patterns are used, and each is capped.
 */
function declaredWorkspaceGlobs(root: string): string[] {
  const globs: string[] = [];

  // pnpm-workspace.yaml — parse the `packages:` list minimally. This is
  // a line-oriented YAML subset; we only need `- "glob"` entries under
  // the packages key. Anything else is ignored.
  try {
    const yamlPath = path.join(root, "pnpm-workspace.yaml");
    if (fs.existsSync(yamlPath)) {
      const lines = fs.readFileSync(yamlPath, "utf8").split("\n");
      let inPackages = false;
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (/^packages\s*:/.test(line.trimStart())) {
          inPackages = true;
          continue;
        }
        if (inPackages) {
          const m = line.match(/^\s+-\s+["']?([^"'#]+?)["']?\s*$/);
          if (m) {
            globs.push(m[1].trim());
            continue;
          }
          // A new top-level key ends the packages block.
          if (/^\S/.test(line) && line.trim().length > 0) inPackages = false;
        }
      }
    }
  } catch {
    // unreadable — fall through to package.json workspaces
  }

  // package.json `workspaces` (npm/yarn style: array or {packages:[]})
  try {
    const pkgPath = path.join(root, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        workspaces?: string[] | { packages?: string[] };
      };
      const ws = pkg.workspaces;
      if (Array.isArray(ws)) globs.push(...ws.filter((g): g is string => typeof g === "string"));
      else if (ws && Array.isArray(ws.packages)) {
        globs.push(...ws.packages.filter((g): g is string => typeof g === "string"));
      }
    }
  } catch {
    // malformed package.json handled by caller
  }

  return [...new Set(globs)];
}

/** Expand a single `dir/*` style glob to immediate child directories. */
function expandWorkspaceGlob(root: string, glob: string): string[] {
  // Only the common `prefix/*` (or bare `prefix`) forms are supported —
  // anything deeper is skipped rather than approximated.
  const normalized = glob.replace(/\\/g, "/").replace(/\/+$/, "");
  const starIndex = normalized.indexOf("*");
  if (starIndex === -1) {
    // Bare directory — treat as a package dir itself.
    const abs = path.resolve(root, normalized);
    return isInsideRoot(root, abs) ? [abs] : [];
  }
  const prefix = normalized.slice(0, starIndex).replace(/\/+$/, "");
  const base = path.resolve(root, prefix);
  if (!isInsideRoot(root, base)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => path.join(base, e.name))
    .filter((p) => isInsideRoot(root, p));
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Discover declared workspace packages, bounded. Reads each candidate's
 * package.json `name` only. Stops at MAX_WORKSPACE_PACKAGES.
 */
function discoverWorkspacePackages(root: string, globs: string[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const glob of globs) {
    for (const dir of expandWorkspaceGlob(root, glob)) {
      if (names.length >= MAX_WORKSPACE_PACKAGES) return names.sort();
      if (seen.has(dir)) continue;
      seen.add(dir);
      try {
        const pkgPath = path.join(dir, "package.json");
        if (!fs.existsSync(pkgPath)) continue;
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (typeof pkg.name === "string" && pkg.name) names.push(pkg.name);
      } catch {
        // unreadable/malformed workspace package — skip, don't fail
      }
    }
  }
  return names.sort();
}

// ─── Profile assembly ─────────────────────────────────────────────

/**
 * Build the bounded project profile for `root`. Never throws — an
 * unreadable/missing package.json yields hasPackageJson:false with the
 * filesystem-derived fields (dirName, framework:null, ...) still filled.
 */
export function discoverProjectProfile(root: string): ProjectProfile {
  const absRoot = path.resolve(root);
  const profile: ProjectProfile = {
    root: absRoot,
    dirName: path.basename(absRoot),
    hasPackageJson: false,
    packageName: null,
    version: null,
    description: null,
    framework: null,
    packageManager: null,
    hasTsConfig: false,
    isMonorepo: false,
    scripts: [],
    dependencies: [],
    dependencyCount: 0,
    workspacePackages: [],
  };

  try {
    profile.hasTsConfig = fs.existsSync(path.join(absRoot, "tsconfig.json"));
  } catch {
    // stat failure — leave false
  }

  profile.packageManager = detectPackageManager(absRoot);

  interface PackageJsonShape {
    name?: unknown;
    version?: unknown;
    description?: unknown;
    scripts?: unknown;
    dependencies?: unknown;
    devDependencies?: unknown;
    peerDependencies?: unknown;
    workspaces?: unknown;
  }
  let pkg: PackageJsonShape | null = null;
  try {
    const pkgPath = path.join(absRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as PackageJsonShape;
      profile.hasPackageJson = true;
    }
  } catch {
    pkg = null; // malformed JSON — profile still reports the fs facts
  }

  if (pkg) {
    if (typeof pkg.name === "string") profile.packageName = pkg.name;
    if (typeof pkg.version === "string") profile.version = pkg.version;
    if (typeof pkg.description === "string") profile.description = pkg.description;

    if (pkg.scripts && typeof pkg.scripts === "object") {
      profile.scripts = Object.keys(pkg.scripts as Record<string, unknown>)
        .sort()
        .slice(0, MAX_SCRIPTS);
    }

    const depNames = new Set<string>();
    for (const section of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      if (section && typeof section === "object") {
        for (const name of Object.keys(section as Record<string, unknown>)) {
          depNames.add(name);
        }
      }
    }
    profile.dependencyCount = depNames.size;
    profile.dependencies = [...depNames].sort().slice(0, MAX_DEPENDENCIES);
    profile.framework = detectFramework(depNames);

    const hasWorkspacesField =
      (Array.isArray(pkg.workspaces)) ||
      (pkg.workspaces !== null && typeof pkg.workspaces === "object" &&
        Array.isArray((pkg.workspaces as { packages?: unknown }).packages));
    profile.isMonorepo = hasWorkspacesField;

    if (profile.isMonorepo) {
      const globs = declaredWorkspaceGlobs(absRoot);
      profile.workspacePackages = discoverWorkspacePackages(absRoot, globs);
    }
  }

  // A pnpm workspace is a monorepo even with no root package.json —
  // check the marker independently of the pkg block above.
  if (!profile.isMonorepo) {
    try {
      if (fs.existsSync(path.join(absRoot, "pnpm-workspace.yaml"))) {
        profile.isMonorepo = true;
        profile.workspacePackages = discoverWorkspacePackages(
          absRoot,
          declaredWorkspaceGlobs(absRoot),
        );
      }
    } catch {
      // stat failure — leave false
    }
  }

  return profile;
}
