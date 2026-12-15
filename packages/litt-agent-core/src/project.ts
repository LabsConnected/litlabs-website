/**
 * Project detection and read-only Git tools.
 *
 * These are the first capabilities extracted from the PowerShell cockpit
 * (LiTT-Code.ps1) into the platform-independent core.
 *
 * No hardcoded paths. The project root is resolved through:
 *   1. Explicit argument
 *   2. Git detection from cwd
 *   3. cwd fallback
 *
 * No Supabase, no Clerk, no Next.js.
 */

import * as fs from "fs";
import * as path from "path";
import type { ShellExecutor, ProjectContext, ToolContext, ToolResult } from "./types.js";
import { detectUnsupportedShellSyntax, normalizeModelScratchPath, redactSecrets } from "./execution.js";
import { summarizePorcelain, type PorcelainSummary } from "./git-porcelain.js";

// ─── Project Detection ────────────────────────────────────────────

/**
 * Detect the project root from a starting directory.
 *
 * Resolution order:
 *   1. If explicitRoot is provided and valid, use it.
 *   2. Walk up from startDir looking for .git (preferred) or
 *      pnpm-workspace.yaml (monorepo root).
 *   3. If no .git found, walk up looking for package.json.
 *   4. Fall back to startDir.
 */
export function detectProjectRoot(
  startDir: string,
  explicitRoot?: string,
): string {
  if (explicitRoot && fs.existsSync(explicitRoot)) {
    return path.resolve(explicitRoot);
  }

  let dir = path.resolve(startDir);

  // First pass: look for .git or pnpm-workspace.yaml (true project root)
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, ".git")) ||
        fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Second pass: look for package.json (may be a workspace package)
  dir = path.resolve(startDir);
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return path.resolve(startDir);
}

/**
 * Resolve full project context: root, name, git status, remote.
 */
export async function resolveProjectContext(
  shell: ShellExecutor,
  cwd?: string,
  explicitRoot?: string,
): Promise<ProjectContext> {
  const root = detectProjectRoot(cwd ?? shell.cwd, explicitRoot);
  // Canonical project name: package.json name when present (matches what
  // the CLI surfaces display), falling back to the directory basename.
  let name = path.basename(root);
  try {
    const pkgPath = path.join(root, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        name = pkg.name;
      }
    }
  } catch {
    // keep basename fallback
  }

  // Check if it's a git repo
  const gitDirResult = await shell.execute({
    command: "git",
    args: ["rev-parse", "--is-inside-work-tree"],
    cwd: root,
    timeoutMs: 10000,
  });

  const isGitRepo = gitDirResult.ok && gitDirResult.stdout.trim() === "true";

  if (!isGitRepo) {
    return {
      root,
      name,
      isGitRepo: false,
      branch: null,
      remote: null,
    };
  }

  // Get branch
  const branchResult = await shell.execute({
    command: "git",
    args: ["branch", "--show-current"],
    cwd: root,
    timeoutMs: 10000,
  });

  const branch = branchResult.ok ? branchResult.stdout.trim() || null : null;

  // Get remote
  const remoteResult = await shell.execute({
    command: "git",
    args: ["remote", "get-url", "origin"],
    cwd: root,
    timeoutMs: 10000,
  });

  const remote = remoteResult.ok ? remoteResult.stdout.trim() || null : null;

  return {
    root,
    name,
    isGitRepo: true,
    branch,
    remote,
  };
}

// ─── Read-Only Git Tools ──────────────────────────────────────────

// ─── Consolidated Project Status ──────────────────────────────────
//
// Replaces the old pattern of calling resolveProjectContext (3 git
// subprocesses) + gitStatus (1 git subprocess) = 4 total git spawns.
// projectStatus does ONE git status --porcelain=v1 --branch call (which
// yields branch name, dirty state, changed/untracked counts, AND file
// list) + ONE git remote get-url origin (only if inside a git repo).
//
// This is the canonical fast path for project.status tool queries.
// The canonical git-state.ts in litt-cli follows the same single-call
// pattern; this is the agent-core equivalent using the ShellExecutor
// abstraction so cross-platform / remote shells work identically.

/** Result of a consolidated project.status query. */
export interface ProjectStatusResult {
  root: string;
  name: string;
  isGitRepo: boolean;
  branch: string | null;
  remote: string | null;
  clean: boolean;
  changed: number;
  untracked: number;
  /** Categorized porcelain counts (staged/unstaged/renamed/deleted/
   *  conflicted) — same parser as the CLI's canonical git-state. */
  summary: PorcelainSummary;
  files: string[];
}

/**
 * Get consolidated project status in minimal git subprocess calls.
 *
 * Single call: `git status --porcelain=v1 --branch` — returns:
 *   - branch name (from the `## ` header line)
 *   - dirty state (tracked modifications)
 *   - untracked file count
 *   - full file list
 *
 * Remote URL is fetched in a second call only when inside a git repo.
 * Project name comes from package.json (filesystem read, no subprocess).
 *
 * Total: 1 git call for branch+dirty, + 1 git call for remote (if git repo).
 *      vs. 4 git calls in the old resolveProjectContext + gitStatus path.
 */
export async function projectStatus(
  shell: ShellExecutor,
  cwd?: string,
): Promise<ProjectStatusResult> {
  const root = detectProjectRoot(cwd ?? shell.cwd);

  // Project name from package.json (filesystem, no git)
  let name = path.basename(root);
  try {
    const pkgPath = path.join(root, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        name = pkg.name;
      }
    }
  } catch {
    // keep basename fallback
  }

  // Single git call: branch + dirty state + file list
  const statusRes = await shell.execute({
    command: "git",
    args: ["status", "--porcelain=v1", "--branch"],
    cwd: root,
    timeoutMs: 15000,
  });

  if (!statusRes.ok) {
    // Not a git repo or git unavailable
    return {
      root,
      name,
      isGitRepo: false,
      branch: null,
      remote: null,
      clean: true,
      changed: 0,
      untracked: 0,
      summary: summarizePorcelain(""),
      files: [],
    };
  }

  const lines = statusRes.stdout.trim().split("\n").filter((l) => l.trim());

  // First line is the branch header: `## branchname...origin/branchname`
  // or `## HEAD (no branch)` for detached HEAD
  let branch: string | null = null;
  let fileLines: string[] = [];

  if (lines.length > 0 && lines[0].startsWith("## ")) {
    const header = lines[0].slice(3); // strip "## "
    if (header.startsWith("HEAD (no branch)")) {
      branch = null; // detached
    } else {
      // "branchname...origin/branchname" or "branchname [ahead N, behind M]"
      const branchPart = header.split("...")[0];
      branch = branchPart || null;
    }
    fileLines = lines.slice(1).filter((l) => l.trim());
  } else {
    fileLines = lines;
  }

  const porcelain = fileLines.join("\n");
  const summary = summarizePorcelain(porcelain);
  const untracked = summary.untracked;
  const changed = summary.changed;

  // Remote URL — second git call, only when we know this is a git repo
  let remote: string | null = null;
  const remoteRes = await shell.execute({
    command: "git",
    args: ["remote", "get-url", "origin"],
    cwd: root,
    timeoutMs: 10000,
  });
  if (remoteRes.ok && remoteRes.stdout.trim()) {
    remote = remoteRes.stdout.trim() || null;
  }

  return {
    root,
    name,
    isGitRepo: true,
    branch,
    remote,
    clean: fileLines.length === 0,
    changed,
    untracked,
    summary,
    files: fileLines,
  };
}

/**
 * Get git status (porcelain format).
 * Maintained for backward compatibility — the project.status handler
 * now uses projectStatus() which consolidates into a single call.
 * New code should prefer projectStatus() to avoid redundant git spawns.
 */
export async function gitStatus(shell: ShellExecutor, cwd?: string): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const res = await shell.execute({
    command: "git",
    args: ["status", "--porcelain=v1"],
    cwd: root,
    timeoutMs: 15000,
  });

  if (!res.ok) {
    return {
      status: "failed",
      success: false,
      message: `git status failed: ${res.error ?? res.stderr}`,
      data: {},
    };
  }

  const lines = res.stdout.trim().split("\n").filter((l) => l.trim());
  return {
    status: "success",
    success: true,
    message: lines.length === 0 ? "Working tree clean" : `${lines.length} change(s)`,
    data: {
      porcelain: res.stdout.trim(),
      changeCount: lines.length,
      files: lines,
    },
  };
}

/**
 * Get git diff (unstaged changes).
 */
export async function gitDiff(shell: ShellExecutor, cwd?: string, staged = false): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const args = staged ? ["diff", "--cached"] : ["diff"];
  const res = await shell.execute({
    command: "git",
    args,
    cwd: root,
    timeoutMs: 10000,
  });

  if (!res.ok) {
    return {
      status: "failed",
      success: false,
      message: `git diff failed: ${res.error ?? res.stderr}`,
      data: {},
    };
  }

  const diff = res.stdout.trim();
  return {
    status: "success",
    success: true,
    message: diff ? `${diff.split("\n").length} line(s) of diff` : "No changes",
    data: {
      diff,
      staged,
    },
  };
}

/**
 * Get git log (recent commits).
 */
export async function gitLog(
  shell: ShellExecutor,
  cwd?: string,
  count = 10,
): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const res = await shell.execute({
    command: "git",
    args: ["log", `--oneline`, `-n`, String(count)],
    cwd: root,
    timeoutMs: 10000,
  });

  if (!res.ok) {
    return {
      status: "failed",
      success: false,
      message: `git log failed: ${res.error ?? res.stderr}`,
      data: {},
    };
  }

  const commits = res.stdout.trim().split("\n").filter((l) => l.trim());
  return {
    status: "success",
    success: true,
    message: `${commits.length} commit(s)`,
    data: {
      commits,
      raw: res.stdout.trim(),
    },
  };
}

/**
 * Get the current branch name.
 */
export async function gitBranch(shell: ShellExecutor, cwd?: string): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const res = await shell.execute({
    command: "git",
    args: ["branch", "--show-current"],
    cwd: root,
    timeoutMs: 10000,
  });

  if (!res.ok) {
    return {
      status: "failed",
      success: false,
      message: `git branch failed: ${res.error ?? res.stderr}`,
      data: {},
    };
  }

  const branch = res.stdout.trim();
  return {
    status: "success",
    success: true,
    message: branch ? `On branch ${branch}` : "Detached HEAD",
    data: { branch: branch || null },
  };
}

// ─── File Tools (read-only) ───────────────────────────────────────

/**
 * List files in a directory (non-recursive).
 */
export async function listFiles(
  shell: ShellExecutor,
  dirPath: string,
): Promise<ToolResult> {
  // An empty/missing path means "the project root" — it must resolve
  // there, not fall through to whatever `path.resolve` does with "".
  // resolveSandboxedPath() rejects absolute paths (e.g. a model retrying
  // with "/" after an empty path was rejected elsewhere), ".."
  // traversal, and — since this walks the REAL, symlink-resolved path —
  // an existing symlink inside the project that points outside it, so
  // this directory listing can't escape the project sandbox either way.
  const normalizedDirPath = normalizeModelScratchPath(
    shell.cwd,
    dirPath.trim() === "" ? "." : dirPath,
  );
  const resolved = resolveSandboxedPath(shell.cwd, normalizedDirPath);
  if (!resolved.ok) {
    return {
      status: "failed",
      success: false,
      message: `Blocked: ${resolved.reason}`,
      data: {},
    };
  }
  const root = resolved.realTarget;

  if (!fs.existsSync(root)) {
    return {
      status: "failed",
      success: false,
      message: `Directory not found: ${dirPath}`,
      data: {},
    };
  }

  // A model told to "read X back" / "confirm the contents" routinely calls
  // list_files with the FILE path. scandir() on a file raised ENOTDIR, which
  // the verification layer correctly read as "no evidence" — so a run that
  // had genuinely written the file still reported verification_failed. A
  // file path here is a request for that file: return its contents and
  // describe the listing as its single entry, rather than inventing a
  // directory error that was never true.
  try {
    if (fs.statSync(root).isFile()) {
      const read = await readFile(shell, normalizedDirPath);
      if (!read.success) return read;
      return {
        status: "success",
        success: true,
        message: `${dirPath} is a file (${String(read.data.size ?? 0)} bytes) — returning its contents`,
        data: {
          ...read.data,
          path: normalizedDirPath,
          files: [{ name: path.basename(root), type: "file" }],
        },
      };
    }
  } catch {
    // stat raced with a delete — fall through to the directory path so the
    // caller still gets the real readdir error.
  }

  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const files = entries.map((e) => ({
      name: e.name,
      type: e.isDirectory() ? "dir" : "file",
    }));
    // The message is the ONLY thing several surfaces show (activity feed,
    // direct-op reports, and the model's tool-result block). A bare count
    // ("42 entr(y/ies)") told the model nothing about the directory and
    // read to the user as "a match count instead of files". Name the real
    // entries, bounded so a huge directory cannot flood the prompt.
    const MAX_NAMED = 40;
    const named = files
      .slice(0, MAX_NAMED)
      .map((f) => (f.type === "dir" ? `${f.name}/` : f.name));
    const hidden = files.length - named.length;
    return {
      status: "success",
    success: true,
      message: files.length === 0
        ? `${normalizedDirPath} is empty`
        : `${files.length} entr${files.length === 1 ? "y" : "ies"} in ${normalizedDirPath}: ` +
          `${named.join(", ")}${hidden > 0 ? ` … +${hidden} more` : ""}`,
      data: { files, path: normalizedDirPath, count: files.length },
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: `Failed to list: ${err instanceof Error ? err.message : String(err)}`,
      data: {},
    };
  }
}

/**
 * Read a file's contents (with path safety).
 */
export async function readFile(
  shell: ShellExecutor,
  filePath: string,
  maxBytes = 100_000,
): Promise<ToolResult> {
  filePath = normalizeModelScratchPath(shell.cwd, filePath);
  // Path safety — blocks sensitive files AND an existing symlink inside
  // the project that resolves outside it (see resolveSandboxedPath()).
  const resolved = resolveSandboxedPath(shell.cwd, filePath);
  if (!resolved.ok) {
    return {
      status: "failed",
      success: false,
      message: `Blocked: ${resolved.reason}`,
      data: {},
    };
  }
  const root = resolved.realTarget;

  if (!fs.existsSync(root)) {
    return {
      status: "failed",
      success: false,
      message: `File not found: ${filePath}`,
      data: {},
    };
  }

  try {
    const stat = fs.statSync(root);
    if (stat.size > maxBytes) {
      return {
        status: "failed",
      success: false,
        message: `File too large: ${stat.size} bytes (max ${maxBytes})`,
        data: { size: stat.size },
      };
    }
    const content = fs.readFileSync(root, "utf8");
    // The message carries the actual bytes, bounded — the same fix the
    // `litt ask` text lane needed. A message of "N chars from X" is not a
    // file read to any surface that prints only the message: the user (and
    // a model reading the tool block) saw a byte count and concluded the
    // file could not be read. data.content stays complete for synthesis.
    const MAX_INLINE = 4_000;
    const inline = content.length > MAX_INLINE
      ? `${content.slice(0, MAX_INLINE)}\n… ${content.length - MAX_INLINE} more chars (read the file directly for the rest)`
      : content;
    return {
      status: "success",
    success: true,
      message: `${filePath} (${stat.size} bytes):\n${inline}`,
      data: { content, size: stat.size, path: filePath },
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: `Failed to read: ${err instanceof Error ? err.message : String(err)}`,
      data: {},
    };
  }
}

/**
 * Create a file, or overwrite it if it already exists, with exact
 * content (with path safety). This is the structured replacement for
 * the shell-redirection pattern (`echo ... > file`) that project.run
 * cannot execute — see detectUnsupportedShellSyntax() in execution.ts.
 *
 * Mutating. Callers (the ExecutionGateway) are responsible for approval
 * — this function performs the write unconditionally once called, same
 * as runCommand() does for project.run.
 */
export async function writeFile(
  shell: ShellExecutor,
  filePath: string,
  content: string,
  maxBytes = 5_000_000,
): Promise<ToolResult> {
  filePath = normalizeModelScratchPath(shell.cwd, filePath);
  const resolved = resolveSandboxedPath(shell.cwd, filePath);
  if (!resolved.ok) {
    return {
      status: "failed",
      success: false,
      message: `Blocked: ${resolved.reason}`,
      data: {},
    };
  }

  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > maxBytes) {
    return {
      status: "failed",
      success: false,
      message: `Content too large: ${byteLength} bytes (max ${maxBytes})`,
      data: { size: byteLength },
    };
  }

  const root = resolved.realTarget;

  try {
    fs.mkdirSync(path.dirname(root), { recursive: true });
    // Open with O_NOFOLLOW (where the platform defines it — POSIX only,
    // not Windows) so that if the leaf was swapped for a symlink in the
    // gap between the containment check above and this write, the open
    // fails instead of silently following it outside the sandbox. root
    // is already the fully resolved, symlink-free realTarget, so this
    // closes the TOCTOU window the old resolvedPath-based write left open.
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC
      | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(root, flags, 0o644);
    try {
      fs.writeSync(fd, content, 0, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return {
      status: "success",
      success: true,
      message: `Wrote ${byteLength} bytes to ${filePath}`,
      data: { path: filePath, size: byteLength },
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: `Failed to write: ${err instanceof Error ? err.message : String(err)}`,
      data: {},
    };
  }
}

/**
 * Search file contents using git grep.
 *
 * Exit-code semantics:
 *   exit 0 — matches found (stdout has results)
 *   exit 1 — no matches (legitimate empty result, NOT an error)
 *   other  — operational failure (timeout, crash, not a git repo, etc.)
 *
 * The previous implementation collapsed all non-zero exits into a
 * "success with empty matches" result, which masked real failures
 * (timeouts, missing git, broken repos) as "no matches found" —
 * the exact hallucination class this function exists to prevent.
 */
export async function searchFiles(
  shell: ShellExecutor,
  query: string,
  filePattern = "*.ts",
  maxResults = 50,
): Promise<ToolResult> {
  const res = await shell.execute({
    command: "git",
    args: ["grep", "-n", "--", query],
    cwd: shell.cwd,
    timeoutMs: 10000,
  });

  // exit 0 — matches found
  if (res.ok) {
    const lines = res.stdout.trim().split("\n").filter((l) => l.trim()).slice(0, maxResults);
    return {
      status: "success",
      success: true,
      message: `${lines.length} match(es)`,
      data: { matches: lines, query },
    };
  }

  // exit 1 — git grep found no matches (legitimate empty result)
  if (res.exitCode === 1 && res.status !== "timeout") {
    return {
      status: "success",
      success: true,
      message: "No matches",
      data: { matches: [], query },
    };
  }

  // Any other non-zero exit — operational failure. Report it as an
  // error so the caller knows the search itself failed, rather than
  // silently presenting an empty result that looks like "nothing here."
  const reason = res.status === "timeout"
    ? "Search timed out"
    : res.stderr?.trim() || `git grep exited with code ${res.exitCode}`;
  return {
    status: "failed",
    success: false,
    message: `Search failed: ${reason}`,
    data: { matches: [], query, error: reason },
  };
}

// ─── Package.json Inspection ──────────────────────────────────────

/**
 * Read and parse package.json from a directory.
 */
export async function inspectPackageJson(
  shell: ShellExecutor,
  cwd?: string,
): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const pkgPath = path.join(root, "package.json");

  if (!fs.existsSync(pkgPath)) {
    return {
      status: "failed",
      success: false,
      message: "No package.json found",
      data: {},
    };
  }

  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw);
    const scripts = pkg.scripts ?? {};
    const dependencies = Object.keys(pkg.dependencies ?? {});
    const devDependencies = Object.keys(pkg.devDependencies ?? {});
    const peerDependencies = Object.keys(pkg.peerDependencies ?? {});
    // `workspaces` is either an array or { packages: [...] } — both shapes
    // are in the wild, and reporting neither is what made "analyze the
    // package" answers incomplete on monorepos.
    const workspaces: string[] = Array.isArray(pkg.workspaces)
      ? pkg.workspaces.filter((w: unknown): w is string => typeof w === "string")
      : Array.isArray(pkg.workspaces?.packages)
        ? pkg.workspaces.packages.filter((w: unknown): w is string => typeof w === "string")
        : [];
    const name = pkg.name ?? "unnamed";
    const version = pkg.version ?? "0.0.0";
    return {
      status: "success",
    success: true,
      message:
        `${name}@${version} — ${Object.keys(scripts).length} scripts, ` +
        `${dependencies.length} dependencies, ${devDependencies.length} devDependencies` +
        `${workspaces.length > 0 ? `, ${workspaces.length} workspaces` : ""}` +
        `${pkg.description ? ` — ${pkg.description}` : ""}`,
      data: {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        private: pkg.private === true,
        type: pkg.type,
        main: pkg.main,
        module: pkg.module,
        license: pkg.license,
        packageManager: pkg.packageManager,
        engines: pkg.engines ?? {},
        scripts,
        dependencies,
        devDependencies,
        peerDependencies,
        workspaces,
      },
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: `Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`,
      data: {},
    };
  }
}

// ─── Terminal Execution ───────────────────────────────────────────

/**
 * Verification timeout constants — named, not scattered magic numbers.
 *
 * These are the minimum budgets for verification commands (typecheck,
 * build, test). They are deliberately generous because:
 *   - typecheck (tsc --noEmit) on a monorepo can take 120s+ on slow
 *     devices (Termux/proot, low-RAM CI runners)
 *   - build (next build / tsc) is heavier than typecheck
 *   - test (vitest) includes cold import + transform overhead
 *
 * The old 120_000 ms default was killing typecheck and build on Termux
 * at ~125-128s, surfacing as misleading "exit 1" failures when the
 * process was actually timed out and killed.
 */
export const VERIFY_TIMEOUTS = {
  /** Typecheck / project.check — 5 minutes. */
  typecheck: 300_000,
  /** Build / project.build — 10 minutes. */
  build: 600_000,
  /** Test / project.test — 10 minutes. */
  test: 600_000,
} as const;

/** Default timeout for runCommand (non-verification commands). */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

/**
 * Run a command in the project directory and return structured output.
 *
 * This is the canonical terminal execution function. It uses the shell
 * executor (execFile, no shell-string) for cross-platform safety.
 *
 * Returns stdout, stderr, exit code, and duration. A timeout is
 * surfaced as status="timeout" with a "TIMEOUT after Xms" message —
 * NOT as a misleading "exit 1".
 */
type ProjectCommandProgress = Pick<ToolContext, "signal" | "onStream">;

export async function runCommand(
  shell: ShellExecutor,
  command: string,
  args: string[],
  options?: ProjectCommandProgress & { cwd?: string; timeoutMs?: number; stdin?: string },
): Promise<ToolResult> {
  // Reject shell-style invocations BEFORE spawning anything. No shell is
  // ever used here (see execution.ts), so `echo 'x' > file` or a `>`
  // token in args would previously reach spawn() and fail with a raw
  // ENOENT (or, for an args-level token, silently do nothing useful).
  // This does not add or enable shell execution — it only replaces a
  // confusing low-level failure with an actionable one, pointing at
  // project.write_file for the file-creation case that caused it most.
  const shellSyntaxError = detectUnsupportedShellSyntax(command, args);
  if (shellSyntaxError) {
    return {
      status: "failed",
      success: false,
      message: shellSyntaxError,
      data: { code: "UNSUPPORTED_SHELL_SYNTAX", command, args },
    };
  }

  const cwd = options?.cwd ?? shell.cwd;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  const result = await shell.execute({
    command, args, cwd, timeoutMs, stdin: options?.stdin,
    signal: options?.signal ?? undefined, onStream: options?.onStream,
  });

  // Surface timeout as TIMEOUT, not misleadingly as "exit 1".
  // The shell executor sets status="timeout" and exitCode=-1 when the
  // process is killed after timeoutMs — without this, the message would
  // say "exit -1" which is indistinguishable from a crash.
  // A failing command's message must carry WHY it failed. The structured
  // data has stdout/stderr, but every text surface (activity feed, direct-op
  // report, `litt ask`) prints only the message — so a failing test run
  // reported "exit 1" with no diagnostic at all and the failure could not be
  // diagnosed from the transcript. Bounded tail, redacted here because this
  // message is built BEFORE the gateway redacts the result payload.
  const failureOutput = (): string => {
    const raw = result.stderr?.trim() || result.stdout?.trim() || "";
    if (!raw) return "";
    const MAX = 1_500;
    const tail = raw.length > MAX
      ? `… ${raw.length - MAX} chars omitted\n${raw.slice(-MAX)}`
      : raw;
    return `\n${redactSecrets(tail)}`;
  };
  const message = result.ok
    ? `${command} ${args.join(" ")} — exit 0 (${result.durationMs}ms)`
    : result.status === "timeout"
      ? `${command} ${args.join(" ")} — TIMEOUT after ${timeoutMs}ms (${result.durationMs}ms)${failureOutput()}`
      : result.status === "cancelled"
        ? `${command} ${args.join(" ")} — cancelled (${result.durationMs}ms)`
        : `${command} ${args.join(" ")} — exit ${result.exitCode} (${result.durationMs}ms)${failureOutput()}`;

  return {
    status: result.status,
    success: result.ok,
    message,
    data: {
      command,
      args,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      truncated: result.truncated,
      status: result.status,
      pid: result.pid,
    },
  };
}

/**
 * Run an npm/pnpm script from package.json.
 * Detects the package manager (pnpm > yarn > npm) and runs the script.
 *
 * Callers may optionally override the default command timeout via
 * `options.timeoutMs`. When omitted, the canonical `runCommand` default
 * (DEFAULT_COMMAND_TIMEOUT_MS = 120_000 ms) is used. Verification
 * functions (runTypecheck, runBuild, runTest) pass explicit timeouts
 * from VERIFY_TIMEOUTS — see the constants above.
 */
export async function runScript(
  shell: ShellExecutor,
  scriptName: string,
  cwd?: string,
  options?: ProjectCommandProgress & { timeoutMs?: number },
): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const pkgPath = path.join(root, "package.json");

  if (!fs.existsSync(pkgPath)) {
    // fatalConfig: no amount of retrying can create a project configuration,
    // so the loop stops instead of spending rounds on it (measured: an empty
    // project cost 11 tool calls / ~44k tokens before failing).
    return {
      status: "failed",
      success: false,
      message: "No package.json found — this project has no supported test/build configuration",
      data: { fatalConfig: true },
    };
  }

  let pkg: { scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch {
    return { status: "failed", success: false, message: "Failed to parse package.json", data: {} };
  }

  if (!pkg.scripts?.[scriptName]) {
    const available = Object.keys(pkg.scripts ?? {});
    return {
      status: "failed",
      success: false,
      message: `No "${scriptName}" script in package.json. Available: ${available.join(", ") || "none"}`,
      data: { availableScripts: available, fatalConfig: true },
    };
  }

  // Detect package manager
  const hasPnpm = fs.existsSync(path.join(root, "pnpm-lock.yaml"));
  const hasYarn = fs.existsSync(path.join(root, "yarn.lock"));
  const pm = hasPnpm ? "pnpm" : hasYarn ? "yarn" : "npm";

  return runCommand(shell, pm, ["run", scriptName], { ...options, cwd: root });
}

/**
 * Run typecheck via the project's typecheck script or tsc --noEmit.
 *
 * Uses VERIFY_TIMEOUTS.typecheck (300_000 ms = 5 minutes) because tsc
 * --noEmit on a monorepo can take 120s+ on slow devices (Termux/proot).
 * The old 120_000 ms default was killing typecheck at ~125s on Termux,
 * surfacing as a misleading "exit 1" when the process was actually
 * timed out.
 */
export async function runTypecheck(
  shell: ShellExecutor,
  cwd?: string,
  progress?: ProjectCommandProgress,
): Promise<ToolResult> {
  const root = cwd ?? shell.cwd;
  const pkgPath = path.join(root, "package.json");

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg.scripts?.typecheck) {
        return runScript(shell, "typecheck", root, { ...progress, timeoutMs: VERIFY_TIMEOUTS.typecheck });
      }
    } catch { /* fall through to tsc */ }
  }

  // Fallback: run tsc --noEmit directly
  return runCommand(shell, "npx", ["tsc", "--noEmit"], { ...progress, cwd: root, timeoutMs: VERIFY_TIMEOUTS.typecheck });
}

/**
 * Run tests via the project's test script.
 *
 * Uses VERIFY_TIMEOUTS.test (600_000 ms = 10 minutes) because the
 * canonical root suite (vitest) includes cold import + transform
 * overhead that can exceed 300s on slow devices.
 */
export async function runTest(
  shell: ShellExecutor,
  cwd?: string,
  progress?: ProjectCommandProgress,
): Promise<ToolResult> {
  return runScript(shell, "test", cwd ?? shell.cwd, { ...progress, timeoutMs: VERIFY_TIMEOUTS.test });
}

/**
 * Run build via the project's build script.
 *
 * Uses VERIFY_TIMEOUTS.build (600_000 ms = 10 minutes) because next
 * build / tsc on a monorepo is heavier than typecheck and can exceed
 * 120s on slow devices. The old 120_000 ms default was killing build
 * at ~127s on Termux.
 */
export async function runBuild(
  shell: ShellExecutor,
  cwd?: string,
  progress?: ProjectCommandProgress,
): Promise<ToolResult> {
  return runScript(shell, "build", cwd ?? shell.cwd, { ...progress, timeoutMs: VERIFY_TIMEOUTS.build });
}

// ─── Path Safety ──────────────────────────────────────────────────

const BLOCKED_PATH_PATTERNS: readonly RegExp[] = [
  /^\.env(\.|$)/i,
  /(^|[/\\])\.env(\.|$)/i,
  /(^|[/\\])node_modules([/\\]|$)/i,
  /(^|[/\\])\.git([/\\]|$)/i,
  /(^|[/\\])\.ssh([/\\]|$)/i,
  /(^|[/\\])\.aws([/\\]|$)/i,
  /(^|[/\\])\.npmrc$/i,
  /(^|[/\\])credentials(\.json)?$/i,
  /(^|[/\\])id_rsa($|\.)/i,
  /(^|[/\\])\.htpasswd$/i,
  /(^|[/\\])secrets?(\.json|\.yaml|\.yml|\.toml)?$/i,
];

export function isSafePath(filePath: string): boolean {
  // Block absolute paths
  if (path.isAbsolute(filePath)) return false;
  // Block path traversal
  if (filePath.includes("..")) return false;
  // Block null bytes
  if (filePath.includes("\0")) return false;
  // Block sensitive patterns
  return !BLOCKED_PATH_PATTERNS.some((re) => re.test(filePath));
}

/**
 * Resolve `relativePath` against `cwd` and verify the REAL (symlink-
 * resolved) location is still inside the REAL project root.
 *
 * isSafePath() alone is lexical: it rejects a STRING containing ".." or
 * a leading "/", but a relative path that merely passes THROUGH an
 * existing symlink can still land outside the sandbox at actual
 * read/write time, because the OS resolves symlinks during the real
 * fs.* syscall regardless of what the pre-resolution string looked
 * like. A project that already contains a symlink pointing outside its
 * root (shared-config symlinks, worktree-linked files, etc. — not
 * exotic) would pass isSafePath() on a path like "shared/config.json"
 * while actually reading/writing wherever that symlink points.
 *
 * This walks up from the target to the deepest EXISTING ancestor before
 * calling realpathSync — realpathSync throws ENOENT on a path that
 * doesn't exist yet, which is the common case for a file about to be
 * created — then rejoins the not-yet-existing remainder onto the
 * resolved real ancestor and checks containment against the real
 * (symlink-resolved) project root.
 *
 * Fails closed: any resolution error is treated as unsafe.
 */
export function resolveSandboxedPath(
  cwd: string,
  relativePath: string,
): { ok: true; resolvedPath: string; realTarget: string } | { ok: false; reason: string } {
  if (!isSafePath(relativePath)) {
    return {
      ok: false,
      reason: `${relativePath} is outside the project sandbox or matches a sensitive file pattern`,
    };
  }

  let root: string;
  try {
    root = fs.realpathSync(cwd);
  } catch {
    return { ok: false, reason: "project root could not be resolved" };
  }

  const resolvedPath = path.resolve(cwd, relativePath);

  // Walk up to the deepest existing ancestor, collecting the
  // not-yet-existing tail segments to rejoin afterward.
  //
  // Uses lstat, not existsSync: existsSync follows symlinks and reports
  // false for a DANGLING symlink (one whose target doesn't exist yet),
  // which would make this loop treat an actual symlink entry as "nothing
  // here yet" and fold it straight into the safe-to-create remainder —
  // skipping the symlink containment check below entirely. lstat reports
  // on the path entry itself, dangling or not, so a symlink is always
  // detected as "existing" here and gets resolved (and rejected if it
  // can't be, e.g. because it's dangling — fail closed) rather than
  // silently treated as a plain future file path.
  let existing = resolvedPath;
  const remainder: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch {
      // No entry at all (ENOENT) — keep walking up. Any other lstat
      // error is treated the same way as the pre-existing code did with
      // existsSync: fails closed later, either when realpathSync throws
      // on the eventual existing ancestor, or via the containment check.
    }
    const parent = path.dirname(existing);
    if (parent === existing) break; // filesystem root — cwd should have matched first
    remainder.unshift(path.basename(existing));
    existing = parent;
  }

  let realExisting: string;
  try {
    realExisting = fs.realpathSync(existing);
  } catch {
    return { ok: false, reason: `${relativePath} could not be resolved` };
  }

  const realTarget = remainder.length > 0 ? path.join(realExisting, ...remainder) : realExisting;

  if (realTarget !== root && !realTarget.startsWith(root + path.sep)) {
    return {
      ok: false,
      reason: `${relativePath} resolves outside the project sandbox (via a symlink)`,
    };
  }

  // realTarget is the symlink-free, fully resolved path actually checked
  // for containment above. resolvedPath is kept only for display/error
  // messages — callers MUST perform their real fs.* I/O against
  // realTarget, not resolvedPath. Using resolvedPath for I/O re-opens the
  // exact TOCTOU gap this function exists to close: if any symlink along
  // resolvedPath is swapped after this check returns, a later syscall on
  // resolvedPath would silently follow the new target, while realTarget —
  // already fully resolved to a symlink-free absolute path — cannot be
  // redirected that way.
  return { ok: true, resolvedPath, realTarget };
}

// ─── Authorized filesystem search ─────────────────────────────────

/**
 * Roots a filesystem search may NEVER walk — system and credential
 * territory. Searching outside the project sandbox is authorized by the
 * caller naming an explicit scope; these locations stay denied
 * regardless (spec: "exclude sensitive and system directories unless
 * separately authorized" — there is no separate authorization channel
 * yet, so they are hard-denied).
 */
const BLOCKED_SEARCH_ROOT_PATTERNS: readonly RegExp[] = [
  /^[a-z]:[/\\]windows\b/i,
  /^[a-z]:[/\\]program files/i,
  /^[a-z]:[/\\]programdata\b/i,
  /^[a-z]:[/\\]\$recycle\.bin/i,
  /^[a-z]:[/\\]system volume information/i,
  /^[a-z]:[/\\]recovery\b/i,
  /(^|[/\\])\.ssh\b/i,
  /(^|[/\\])\.aws\b/i,
  /(^|[/\\])\.gnupg\b/i,
  /(^|[/\\])appdata[/\\]roaming[/\\]npm[/\\]cache\b/i,
  /(^|[/\\])credentials\b/i,
  /[/\\]documents and settings\b/i,
];

/**
 * Directory names always skipped INSIDE an authorized search — noise
 * and enormous trees that make a name search stall without value.
 */
const SEARCH_SKIP_DIRS = new Set([
  ".git", "node_modules", "$recycle.bin", "system volume information",
  ".pnpm-store", ".next", ".turbo", ".cache", "dist", "build",
  "__pycache__", ".venv", "venv",
  // Credential territory — skipped even inside an authorized root: a
  // broad user-profile search must never surface key material paths.
  ".ssh", ".aws", ".gnupg", ".azure", ".config\\gcloud",
]);

/**
 * Credential filenames excluded from results anywhere in a walk — the
 * search reports names, and even the existence of key material is not
 * ours to enumerate under a general filesystem request.
 */
const SEARCH_SKIP_FILES = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials(?:\.json)?|\.npmrc|\.htpasswd|secrets?\.(?:json|ya?ml|toml)|\.env(?:\.|$))/i;

/** Convert a user filename pattern to a case-insensitive regex. */
export function namePatternToRegex(pattern: string): RegExp {
  if (/[*?]/.test(pattern)) {
    const body = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp(`^${body}$`, "i");
  }
  return new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
}

export interface FindFilesArgs {
  /** Search root. "." or empty = project sandbox; absolute = explicit authorized scope. */
  path: string;
  /** Filename or glob to match against basenames (files and dirs). */
  name: string;
  maxResults?: number;
  maxDepth?: number;
  timeoutMs?: number;
  /** Abort the walk at the next directory boundary (Esc/cancel). */
  signal?: AbortSignal;
}

/**
 * Recursive filename search with honest scope semantics.
 *
 *   - "." / "" resolves through resolveSandboxedPath — identical sandbox
 *     rules as list_files (no absolute, no "..", realpath containment).
 *   - An ABSOLUTE root is an explicitly user-named scope (the dispatcher
 *     only emits it when the user typed that location). It is still
 *     hard-denied when it names a system/credential root, and the walk
 *     never descends into BLOCKED_PATH_PATTERNS or SEARCH_SKIP_DIRS.
 *
 * The walker is plain fs.readdir — no shell, no junction/symlink
 * following — with caps on depth, results, and wall time. An exhausted
 * deadline reports what it actually found plus `truncated: true` rather
 * than pretending the tree was empty.
 */
export async function findFilesByName(
  shell: ShellExecutor,
  args: FindFilesArgs,
): Promise<ToolResult> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    return { status: "failed", success: false, message: "Missing required arg: name", data: {} };
  }
  const rawRoot = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";

  let root: string;
  if (!path.isAbsolute(rawRoot) || rawRoot === ".") {
    const resolved = resolveSandboxedPath(shell.cwd, rawRoot);
    if (!resolved.ok) {
      return { status: "failed", success: false, message: `Blocked: ${resolved.reason}`, data: {} };
    }
    root = resolved.resolvedPath;
  } else {
    // Explicit authorized scope — normalize Windows separators and apply
    // the hard blocklist before touching the filesystem.
    const normalized = path.resolve(rawRoot);
    if (BLOCKED_SEARCH_ROOT_PATTERNS.some((re) => re.test(normalized))) {
      return {
        status: "failed",
        success: false,
        message: `Denied: ${normalized} is a system or sensitive location and requires separate authorization.`,
        data: { denied: true, root: normalized },
      };
    }
    root = normalized;
  }

  if (!fs.existsSync(root)) {
    return { status: "failed", success: false, message: `Directory not found: ${root}`, data: { root } };
  }

  const matcher = namePatternToRegex(name);
  const maxResults = Math.min(Math.max(1, args.maxResults ?? 100), 500);
  const maxDepth = Math.min(Math.max(1, args.maxDepth ?? 10), 25);
  const deadline = Date.now() + Math.min(args.timeoutMs ?? 20_000, 60_000);
  const signal = args.signal;
  const matches: string[] = [];
  let truncated = false;
  let cancelled = false;
  let dirsScanned = 0;

  // Async-batched: one await per directory keeps the event loop live —
  // cockpit input (Esc) and the deadline can interpose mid-walk instead
  // of the search blocking the process for its full duration.
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (Date.now() > deadline || matches.length >= maxResults) return false;
    if (signal?.aborted) { cancelled = true; return false; }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return true; // unreadable dir — skip, keep walking siblings
    }
    dirsScanned++;
    for (const entry of entries) {
      if (matches.length >= maxResults || Date.now() > deadline) return false;
      if (signal?.aborted) { cancelled = true; return false; }
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // never follow — no sandbox escape
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SEARCH_SKIP_DIRS.has(lower)) continue;
        if (matcher.test(entry.name)) matches.push(full + path.sep);
        if (depth < maxDepth && !(await walk(full, depth + 1))) return false;
      } else if (entry.isFile() && matcher.test(entry.name) && !SEARCH_SKIP_FILES.test(entry.name)) {
        matches.push(full);
      }
    }
    return true;
  };

  const completed = await walk(root, 0);
  if (!cancelled) truncated = !completed;

  return {
    status: cancelled ? "failed" : "success",
    success: !cancelled,
    message: cancelled
      ? `Search cancelled — ${matches.length} partial match${matches.length === 1 ? "" : "es"} for "${name}" under ${root}`
      : matches.length === 0
        ? `No matches for "${name}" under ${root}${truncated ? " (search cut short)" : ""}`
        : `${matches.length} match${matches.length === 1 ? "" : "es"} for "${name}" under ${root}${truncated ? ` (truncated at ${maxResults} results or time limit)` : ""}`,
    data: {
      root,
      query: name,
      matches,
      count: matches.length,
      truncated,
      cancelled,
      dirsScanned,
    },
  };
}
