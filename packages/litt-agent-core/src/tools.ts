/**
 * Tool registry — canonical tool definitions and handlers.
 *
 * This is the interface that existing registries (project-tools,
 * litt-intelligence, connectors) will be adapted into.
 *
 * Registers read-only project tools PLUS the shared realtime internet
 * tools (web.fetch, web.search, weather.forecast) so every surface using
 * @litt/agent-core has the same external-data capability. See realtime.ts
 * for the SSRF defense and the single network implementation.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ToolDefinition,
  ToolHandler,
  ToolEntry,
  ToolMetadata,
  ToolContext,
  ToolResult,
  ShellExecutor,
} from "./types.js";
import { REALTIME_TOOL_ENTRIES } from "./realtime.js";
import { WINDOWS_TOOL_ENTRIES } from "./windows-tools.js";
import { discoverProjectProfile } from "./project-profile.js";
import {
  gitDiff,
  gitLog,
  gitBranch,
  listFiles,
  projectStatus,
  readFile,
  writeFile,
  searchFiles,
  inspectPackageJson,
  findFilesByName,
  resolveSandboxedPath,
  runTypecheck,
  runTest,
  runBuild,
  runCommand,
} from "./project.js";

// ─── Tool Definitions ─────────────────────────────────────────────

const STATUS_DEF: ToolDefinition = {
  id: "project.status",
  name: "status",
  description: "Get project status: root, branch, git changes, remote",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
};

const DIFF_DEF: ToolDefinition = {
  id: "project.diff",
  name: "diff",
  description: "Get git diff (unstaged changes by default)",
  inputSchema: {
    type: "object",
    properties: {
      staged: { type: "boolean", description: "Show staged changes", default: false },
    },
  },
  readOnly: true,
};

const LOG_DEF: ToolDefinition = {
  id: "project.log",
  name: "log",
  description: "Get recent git commits",
  inputSchema: {
    type: "object",
    properties: {
      count: { type: "number", description: "Number of commits", default: 10 },
    },
  },
  readOnly: true,
};

const BRANCH_DEF: ToolDefinition = {
  id: "project.branch",
  name: "branch",
  description: "Get current git branch name",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
};

const LIST_FILES_DEF: ToolDefinition = {
  id: "project.list_files",
  name: "list_files",
  description: "List files in a directory (non-recursive). Omit path, or pass \".\" or \"\", to list the project root.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory path relative to project root (default: project root)" },
    },
  },
  readOnly: true,
};

const READ_FILE_DEF: ToolDefinition = {
  id: "project.read_file",
  name: "read_file",
  description: "Read a file's contents",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to project root" },
    },
    required: ["path"],
  },
  readOnly: true,
};

const SEARCH_DEF: ToolDefinition = {
  id: "project.search",
  name: "search",
  description: "Search file contents using git grep",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
    },
    required: ["query"],
  },
  readOnly: true,
};

const FIND_FILES_DEF: ToolDefinition = {
  id: "filesystem.search",
  name: "filesystem_search",
  description:
    "Recursively search for files and folders BY NAME. path: '.' or " +
    "empty searches the project sandbox; an absolute path (e.g. " +
    "\"C:\\LiTT\") searches that explicitly user-authorized location. " +
    "System and credential directories are always denied. Matches are " +
    "real paths from an actual directory walk — never fabricated.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Search root: \".\" for the project, or an explicit absolute path" },
      name: { type: "string", description: "Filename or glob to match (e.g. \"package.json\", \"*.ts\")" },
      maxResults: { type: "number", description: "Result cap (default 100, max 500)" },
      maxDepth: { type: "number", description: "Directory depth cap (default 10, max 25)" },
    },
    required: ["name"],
  },
  readOnly: true,
};

const INSPECT_PKG_DEF: ToolDefinition = {
  id: "project.inspect_package",
  name: "inspect_package",
  description:
    "Read and parse a package.json. By default inspects the project root; " +
    "pass \"path\" to inspect a subdirectory's package.json instead " +
    "(e.g. \"packages/litt-cli\"). For an arbitrary file use project.read_file.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Optional directory relative to the project root containing the package.json to inspect. Omit for the root package.json.",
      },
    },
  },
  readOnly: true,
};

const PROFILE_DEF: ToolDefinition = {
  id: "project.profile",
  name: "profile",
  description:
    "Bounded read-only project identity: detected framework, package " +
    "manager, package.json metadata, script names, dependency names, " +
    "TypeScript/monorepo markers, and declared workspace packages. " +
    "This is the canonical evidence source for 'what is this project' " +
    "questions — prefer it over raw package.json inspection. For git " +
    "state use project.status/project.branch/project.log.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Optional directory relative to the project root to profile instead of the root (e.g. \"packages/litt-cli\").",
      },
    },
  },
  readOnly: true,
};

const CHECK_DEF: ToolDefinition = {
  id: "project.check",
  name: "check",
  description: "Run typecheck (tsc --noEmit or package.json typecheck script)",
  inputSchema: { type: "object", properties: {} },
  // `readOnly` means "this tool cannot change machine or repository
  // state". check/test/build execute PROJECT-CONTROLLED script content,
  // so none may be treated as read-only for parallel dispatch — unlike the
  // fixed-argv system.* queries in windows-tools.ts.
  readOnly: false,
};

const TEST_DEF: ToolDefinition = {
  id: "project.test",
  name: "test",
  description: "Run tests via the project's test script",
  inputSchema: { type: "object", properties: {} },
  readOnly: false,
};

const BUILD_DEF: ToolDefinition = {
  id: "project.build",
  name: "build",
  description: "Run build via the project's build script",
  inputSchema: { type: "object", properties: {} },
  readOnly: false,
};

const RUN_DEF: ToolDefinition = {
  id: "project.run",
  name: "run",
  description:
    "Run a single executable in the project directory. There is NO shell: " +
    "\"command\" must be a bare executable name (e.g. \"pnpm\"), and every " +
    "remaining word goes in \"args\" as its own array entry. Shell syntax " +
    "(redirection \">\"/\">>\", pipes \"|\", \"&&\", \";\") is NOT " +
    "interpreted and will be rejected. To create or overwrite a file, use " +
    "project.write_file instead.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "A single executable name, with no spaces or shell operators (e.g. \"pnpm\", not \"pnpm build && echo done\")" },
      args: { type: "array", items: { type: "string" }, description: "Arguments, each as its own array entry" },
    },
    required: ["command"],
  },
  // Arbitrary execution: it can do anything the executable can, so it is
  // never read-only and never eligible for parallel dispatch. Marking it
  // read-only previously let several mutating commands run concurrently.
  readOnly: false,
};

const WRITE_FILE_DEF: ToolDefinition = {
  id: "project.write_file",
  name: "write_file",
  description:
    "Create a file, or overwrite it if it already exists, with exact " +
    "content. The only way to persist new file content — project.run has " +
    "no shell and cannot do this via redirection. The path must be " +
    "relative to the project root and stay inside it (no absolute paths, " +
    "no \"..\"). Parent directories are created automatically. Mutating — " +
    "requires approval in ACT mode.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the project root, e.g. \"index.html\" or \"src/app.js\"" },
      content: { type: "string", description: "The exact file content to write" },
      allowTruncate: {
        type: "boolean",
        description:
          "Set only when the user asked to replace a substantial file with a much shorter one. " +
          "Without it, writing a few bytes over a file of several hundred bytes is refused.",
      },
    },
    required: ["path", "content"],
  },
  readOnly: false,
};

// ─── Tool Handlers ────────────────────────────────────────────────

const READ_ONLY_META: ToolMetadata = {
  projectScoped: false,
  mutating: false,
  readOnly: true,
};

const MUTATING_META: ToolMetadata = {
  projectScoped: true,
  mutating: true,
  readOnly: false,
};

const statusHandler: ToolHandler = async (ctx) => {
  // Static import (matching every sibling function from "./project.js"
  // above) — NOT a dynamic import. A dynamic import of a local module
  // here gets split by litt-cli's esbuild bundle into its own chunk file
  // that only re-exports `default` (the raw CJS module.exports object),
  // not individual named bindings. Destructuring `projectStatus` off that
  // namespace silently resolved to undefined in the shipped bundle —
  // "Tool execution error: projectStatus is not a function" on every
  // real `project.status` call — while every statically-imported sibling
  // function kept working, because static imports don't hit that
  // chunk-splitting path at all.

  const status = await projectStatus(ctx.shell, ctx.cwd);
  if (!status.isGitRepo) {
    return {
      status: "success",
      success: true,
      message: `${status.name} — not a git repository`,
      data: {
        root: status.root,
        name: status.name,
        isGitRepo: false,
        branch: null,
        remote: null,
        clean: true,
        changed: 0,
        untracked: 0,
        files: [],
      },
    };
  }
  return {
    status: "success",
    success: true,
    message: `${status.name} on ${status.branch ?? "detached"} — ${
      status.clean ? "Working tree clean" : `${status.changed} changed, ${status.untracked} untracked`
    }`,
    data: {
      root: status.root,
      name: status.name,
      isGitRepo: status.isGitRepo,
      branch: status.branch,
      remote: status.remote,
      clean: status.clean,
      changed: status.changed,
      untracked: status.untracked,
      gitStatus: { porcelain: status.files.join("\n"), changeCount: status.changed + status.untracked, files: status.files },
    },
  };
};

const diffHandler: ToolHandler = async (ctx, args) => {
  const staged = Boolean(args.staged);
  return gitDiff(ctx.shell, ctx.cwd, staged);
};

const logHandler: ToolHandler = async (ctx, args) => {
  const count = typeof args.count === "number" ? args.count : 10;
  return gitLog(ctx.shell, ctx.cwd, count);
};

const branchHandler: ToolHandler = async (ctx) => {
  return gitBranch(ctx.shell, ctx.cwd);
};

const listFilesHandler: ToolHandler = async (ctx, args) => {
  const dirPath = typeof args.path === "string" ? args.path : ".";
  return listFiles(ctx.shell, dirPath);
};

const readFileHandler: ToolHandler = async (ctx, args) => {
  const filePath = typeof args.path === "string" ? args.path : "";
  if (!filePath) {
    return { status: "failed", success: false, message: "Missing required arg: path", data: {} };
  }
  return readFile(ctx.shell, filePath);
};

const searchHandler: ToolHandler = async (ctx, args) => {
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) {
    return { status: "failed", success: false, message: "Missing required arg: query", data: {} };
  }
  return searchFiles(ctx.shell, query);
};

const findFilesHandler: ToolHandler = async (ctx, args) => {
  return findFilesByName(ctx.shell, {
    path: typeof args.path === "string" ? args.path : ".",
    name: typeof args.name === "string" ? args.name : "",
    maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined,
    maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined,
  });
};

const inspectPkgHandler: ToolHandler = async (ctx, args) => {
  const dir = typeof args.path === "string" ? args.path.trim() : "";
  if (!dir) {
    return inspectPackageJson(ctx.shell, ctx.cwd);
  }
  const resolved = resolveSandboxedPath(ctx.cwd, dir);
  if (!resolved.ok) {
    return { status: "failed", success: false, message: resolved.reason, data: {} };
  }
  // Models naturally pass the FILE ("package.json") not its directory —
  // a package.json file path inspects its own directory instead of
  // failing with a misleading "No package.json found".
  try {
    if (
      path.basename(resolved.resolvedPath) === "package.json" &&
      fs.existsSync(resolved.resolvedPath) &&
      fs.statSync(resolved.resolvedPath).isFile()
    ) {
      return inspectPackageJson(ctx.shell, path.dirname(resolved.resolvedPath));
    }
  } catch { /* fall through to directory handling */ }
  return inspectPackageJson(ctx.shell, resolved.resolvedPath);
};

const profileHandler: ToolHandler = async (ctx, args) => {
  let targetRoot = ctx.cwd;
  const dir = typeof args.path === "string" ? args.path.trim() : "";
  if (dir) {
    const resolved = resolveSandboxedPath(ctx.cwd, dir);
    if (!resolved.ok) {
      return { status: "failed", success: false, message: resolved.reason, data: {} };
    }
    targetRoot = resolved.resolvedPath;
  }
  const profile = discoverProjectProfile(targetRoot);
  return {
    status: "success",
    success: true,
    message: profile.hasPackageJson
      ? `${profile.packageName ?? profile.dirName}${profile.version ? `@${profile.version}` : ""}${profile.framework ? ` — ${profile.framework}` : ""}${profile.packageManager ? ` (${profile.packageManager})` : ""}`
      : `No package.json at ${profile.dirName}`,
    data: { ...profile },
  };
};

const checkHandler: ToolHandler = async (ctx) => {
  return runTypecheck(ctx.shell, ctx.cwd, { signal: ctx.signal, onStream: ctx.onStream });
};

const testHandler: ToolHandler = async (ctx) => {
  return runTest(ctx.shell, ctx.cwd, { signal: ctx.signal, onStream: ctx.onStream });
};

const buildHandler: ToolHandler = async (ctx) => {
  return runBuild(ctx.shell, ctx.cwd, { signal: ctx.signal, onStream: ctx.onStream });
};

const runHandler: ToolHandler = async (ctx, args) => {
  const command = typeof args.command === "string" ? args.command : "";
  if (!command) {
    return { status: "failed", success: false, message: "Missing required arg: command", data: {} };
  }
  const cmdArgs = Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === "string") : [];
  const stdin = typeof args.stdin === "string" ? args.stdin : undefined;
  return runCommand(ctx.shell, command, cmdArgs, { cwd: ctx.cwd, stdin });
};

const writeFileHandler: ToolHandler = async (ctx, args) => {
  const filePath = typeof args.path === "string" ? args.path : "";
  if (!filePath) {
    return { status: "failed", success: false, message: "Missing required arg: path", data: {} };
  }
  const content = typeof args.content === "string" ? args.content : "";

  // Catastrophic-truncation guard. A live run asked to edit a scratch file
  // replied with write_file {path: "package.json", content: "beta"} and the
  // tool dutifully replaced a 6,329-byte root manifest with 4 bytes. A model
  // confusing the target is a model error; destroying the file is ours.
  // Writing a stub over a real file is refused unless the caller says so.
  if (args.allowTruncate !== true) {
    try {
      const abs = path.resolve(ctx.cwd, filePath);
      const stat = await fs.promises.stat(abs);
      if (
        stat.isFile() &&
        stat.size >= 256 &&
        content.length <= 64 &&
        content.length <= Math.floor(stat.size / 4)
      ) {
        return {
          status: "failed",
          success: false,
          message:
            `Refusing to write ${content.length} bytes over ${filePath}, which holds ${stat.size} bytes. ` +
            `Nothing was written. Re-read the file and send the intended full content, or pass ` +
            `allowTruncate: true if replacing it with a short stub is really what was asked.`,
          data: {
            code: "TRUNCATION_REFUSED",
            path: filePath,
            existingBytes: stat.size,
            newBytes: content.length,
          },
        };
      }
    } catch {
      // File does not exist yet — nothing to protect.
    }
  }

  return writeFile(ctx.shell, filePath, content);
};

// ─── Registry ─────────────────────────────────────────────────────

const ENTRIES: Record<string, ToolEntry> = {
  "project.status": { definition: STATUS_DEF, handler: statusHandler, metadata: READ_ONLY_META },
  "project.diff": { definition: DIFF_DEF, handler: diffHandler, metadata: READ_ONLY_META },
  "project.log": { definition: LOG_DEF, handler: logHandler, metadata: READ_ONLY_META },
  "project.branch": { definition: BRANCH_DEF, handler: branchHandler, metadata: READ_ONLY_META },
  "project.list_files": { definition: LIST_FILES_DEF, handler: listFilesHandler, metadata: READ_ONLY_META },
  "project.read_file": { definition: READ_FILE_DEF, handler: readFileHandler, metadata: READ_ONLY_META },
  "project.write_file": { definition: WRITE_FILE_DEF, handler: writeFileHandler, metadata: MUTATING_META },
  "project.search": { definition: SEARCH_DEF, handler: searchHandler, metadata: READ_ONLY_META },
  "filesystem.search": { definition: FIND_FILES_DEF, handler: findFilesHandler, metadata: READ_ONLY_META },
  "project.inspect_package": { definition: INSPECT_PKG_DEF, handler: inspectPkgHandler, metadata: READ_ONLY_META },
  "project.profile": { definition: PROFILE_DEF, handler: profileHandler, metadata: READ_ONLY_META },
  "project.check": { definition: CHECK_DEF, handler: checkHandler, metadata: READ_ONLY_META },
  "project.test": { definition: TEST_DEF, handler: testHandler, metadata: READ_ONLY_META },
  "project.build": { definition: BUILD_DEF, handler: buildHandler, metadata: READ_ONLY_META },
  "project.run": { definition: RUN_DEF, handler: runHandler, metadata: READ_ONLY_META },
  // Shared realtime internet capability — see realtime.ts.
  ...REALTIME_TOOL_ENTRIES,
  // Windows-native read-only inspection. Registered only on Windows so no
  // other platform is offered a capability it does not have.
  ...(process.platform === "win32" ? WINDOWS_TOOL_ENTRIES : {}),
};

export class ToolRegistry {
  private entries: Record<string, ToolEntry>;

  constructor(
    initial?: Record<string, ToolEntry>,
    options?: { includeDefaults?: boolean },
  ) {
    this.entries = {
      ...(options?.includeDefaults === false ? {} : ENTRIES),
      ...initial,
    };
  }

  register(entry: ToolEntry): void {
    this.entries[entry.definition.id] = entry;
  }

  get(toolId: string): ToolEntry | null {
    return this.entries[toolId] ?? null;
  }

  list(): ToolDefinition[] {
    return Object.values(this.entries).map((e) => e.definition);
  }

  async execute(
    toolId: string,
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const entry = this.entries[toolId];
    if (!entry) {
      return { status: "failed", success: false, message: `Unknown tool: ${toolId}`, data: {} };
    }
    return entry.handler(ctx, args);
  }
}

/** Default registry with read-only project tools pre-registered. */
export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry();
}
