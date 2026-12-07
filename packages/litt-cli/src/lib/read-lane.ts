/**
 * READ lane — bounded read-only project inspection.
 *
 * Sits between LOCAL (deterministic fast lane) and MISSION (full agent
 * lifecycle). Maps read-only inspection queries to canonical read-only
 * ToolRegistry tools, executes them through the ExecutionGateway, and
 * optionally makes one synthesis model call to format results.
 *
 * Architecture:
 *   LOCAL  → deterministic local state (no model, no tools)
 *   READ   → bounded read-only tools → optional one synthesis call
 *   MISSION → full mission lifecycle (planner, agent loop, verification)
 *   CHAT   → conversation (model only, no tools)
 *
 * The READ lane does NOT:
 *   - create a Mission
 *   - invoke the planner
 *   - invoke VerificationGate
 *   - perform mutations
 *   - run multi-step agent loops
 *
 * It DOES:
 *   - use canonical ExecutionGateway + ToolRegistry (no duplicated logic)
 *   - execute independent read tools in parallel
 *   - emit truthful PerfTrace marks
 *   - surface truthful tool activity in the UI
 *   - optionally synthesize results with one model call
 */

import type { ToolResult } from "@litt/agent-core";
import { parsePorcelainEntries } from "./git-state.js";
import { isFullyCoveredRequest } from "./local-tool-mission.js";
import { NON_WORKSPACE_FILE_LOCATION } from "./intent.js";

// ─── Types ─────────────────────────────────────────────────────────

/** A single read-only tool call to execute. */
export interface ReadToolCall {
  toolId: string;
  args: Record<string, unknown>;
  /** Human-readable label for UI display. */
  label: string;
}

/** Result of a read tool call. */
export interface ReadToolResult {
  toolId: string;
  label: string;
  result: ToolResult;
  ms: number;
}

/** Outcome of matching a query to read tools. */
export interface ReadMatch {
  /** The tool calls to execute. */
  calls: ReadToolCall[];
  /** Whether a synthesis model call is needed to combine/format results. */
  needsSynthesis: boolean;
  /** Human-readable summary of what was matched. */
  summary: string;
}

// ─── Query → Tool mapping ──────────────────────────────────────────

/**
 * Workspace listing queries — "list the top-level directories",
 * "what files are in this project", "show me the root folder",
 * "what's inside this directory". Bounded non-recursive listing via
 * project.list_files. These MUST be matched here: intent.ts routes them
 * to READ, and without a tool call the lane returns null → the request
 * falls through to CHAT and the model stalls (observed live on Android
 * RC acceptance: >60s RUNNING, no results, composer locked).
 *
 * The patterns deliberately mirror the READ_PATTERNS listing entries in
 * intent.ts — keep them in sync. Change-related and non-workspace
 * phrasings are excluded for the same reasons.
 */
const LIST_MODIFIER =
  "(?:the\\s+|my\\s+|all\\s+|some\\s+|any\\s+|top[-\\s]?level\\s+|root\\s+|project\\s+|workspace\\s+|repo\\s+|repository\\s+|current\\s+|first\\s+|last\\s+|up\\s+to\\s+|around\\s+|about\\s+|\\d+\\s+)*";
const LIST_IMPERATIVE = new RegExp(
  `^(?:list|show|display)\\s+(?:me\\s+)?${LIST_MODIFIER}(?:files?|folders?|director(?:y|ies))\\b`,
);
const LIST_WHAT = /^what\s+(?:files?|folders?|directories)\b/;
const LIST_INSIDE =
  /^what'?s?\s+(?:inside|in)\s+(?:this|the|my|current)\s+(?:directory|folder|dir|project|repo|repository|workspace|codebase|cwd)\b/;
const LIST_EXCLUDE =
  /\b(?:changed|changes|modified|deleted|created|added|committed|contain(?:s|ing)?|matching|named|called)\b/;

/** Workspace/self words that are NOT a subdirectory path. */
const LIST_PATH_STOPWORDS =
  /^(?:this|the|my|that|current|here|project|repo|repository|workspace|codebase|cwd|root|top|all|any|some|files?|folders?|directories|directory|folder|dir|me|you|it)$/i;

/**
 * Extract an optional relative subdirectory from a listing query
 * ("list files in src" → "src"). Anything that isn't path-shaped —
 * workspace nouns, articles, English words — resolves to "." (the
 * project root). The tool itself sandbox-resolves the path, so a bad
 * guess fails honestly rather than escaping the project.
 */
function listingPath(lower: string): string {
  const m = /\b(?:in|inside|under|from)\s+([^\s,;.?!]+)/.exec(lower);
  if (!m) return ".";
  const tok = m[1].replace(/^["'`]+|["'`.,;:)\]]+$/g, "");
  if (!tok || LIST_PATH_STOPWORDS.test(tok)) return ".";
  if (!/^[.\w~/-]+$/.test(tok)) return ".";
  return tok;
}

interface WorkspaceListingMatch {
  path: string;
  label: string;
}

/**
 * Match a bounded workspace listing query, or null when the input is
 * not a listing request. Single source for the READ lane's
 * project.list_files dispatch.
 */
export function matchWorkspaceListing(lower: string): WorkspaceListingMatch | null {
  // Non-workspace locations ("directories in /tmp", "folders on my D
  // drive") stay on the MISSION path — same guard intent.ts applies.
  // Defense in depth: this lane must never dispatch project.list_files
  // at an out-of-sandbox target even if reached directly.
  if (NON_WORKSPACE_FILE_LOCATION.test(lower)) return null;
  const isListing =
    LIST_IMPERATIVE.test(lower) ||
    LIST_INSIDE.test(lower) ||
    (LIST_WHAT.test(lower) && !LIST_EXCLUDE.test(lower));
  if (!isListing || LIST_EXCLUDE.test(lower)) return null;
  const path = listingPath(lower);
  // Absolute/traversal paths are never a workspace listing — the tool
  // would reject them anyway, but don't dispatch at all.
  if (path !== "." && (/^([a-zA-Z]:[\\/]|\/|~)/.test(path) || path.split("/").includes(".."))) {
    return null;
  }
  return {
    path,
    label: path === "." ? "List project root" : `List ${path}`,
  };
}

/**
 * Map a read-intent query to canonical read-only tool calls.
 * Returns null if the query doesn't match any read pattern (shouldn't
 * happen if intent classification is correct, but defensive).
 */
export function matchReadTools(input: string): ReadMatch | null {
  const lower = input.toLowerCase().trim();

  // ─── Package inspection (framework, package manager, scripts, deps) ───
  const packageSignals = [
    "framework", "stack", "technology", "technologies",
    "package manager", "package-manager",
    "scripts", "npm scripts", "available scripts",
    "dependencies", "deps", "dev dependencies", "devdependencies",
    "packages", "project name", "project type", "project info",
    "build tool", "bundler", "node version", "typescript version",
    // "What is the name and version of this project?" is a metadata
    // lookup, not a conversation. Narrow phrasings only: "node version"
    // and "typescript version" are separate signals above, and a bare
    // "version" must be tied to the project/package to count.
    "name and version", "project version", "package version",
    "app version", "version of this project", "version of the project",
    // Measured: "what package is this" fell through to the agent lane and
    // spent 17.5s on litt-coder:16k plus a failing project.search before
    // answering smoke@1.0.0 — a single package.inspect_package lookup.
    "what package is this", "which package is this", "what package is",
    "package is this", "what's this package", "whats this package",
    "what is this package",
  ];

  // ─── Git status (files changed, diff, changes) ───
  const statusSignals = [
    "git status", "current git status",
    "files changed", "what changed", "changes", "diff",
  ];

  // ─── Git log (commits, recent commits) ───
  const logSignals = ["recent commits", "commits", "git log", "show log", "show commits"];

  // ─── Branch (current branch) ───
  const branchSignals = ["branch", "current branch"];

  // NOTE: "repo name" / "repository name" queries are handled by the
  // LOCAL fast lane deterministically (using the canonical directory name
  // from basename(projectRoot), NOT package.json name). The READ lane
  // does NOT map "repo" to project.inspect_package because that tool
  // returns package.json.name (e.g. "@litlabs1/litt-cli") which is the
  // package name, not the repository name.

  const calls: ReadToolCall[] = [];
  let needsSynthesis = false;

  // Check for compound queries (framework + branch, etc.)
  const wantsPackage = packageSignals.some((s) => lower.includes(s));
  const wantsStatus = statusSignals.some((s) => lower.includes(s));
  const wantsLog = logSignals.some((s) => lower.includes(s));
  const wantsBranch = branchSignals.some((s) => lower.includes(s));
  const listing = matchWorkspaceListing(lower);

  if (wantsPackage) {
    // project.profile is the ONE bounded repository-identity evidence
    // path — detected framework, package manager, scripts, and
    // dependency names — shared with local-tool missions and Studio.
    // Raw project.inspect_package stays for explicit "read
    // package.json" file requests, not identity questions.
    calls.push({
      toolId: "project.profile",
      args: {},
      label: "Inspect project profile",
    });
  }

  if (wantsBranch) {
    calls.push({
      toolId: "project.branch",
      args: {},
      label: "Get current branch",
    });
  }

  if (wantsStatus) {
    calls.push({
      toolId: "project.status",
      args: {},
      label: "Get git status",
    });
  }

  if (wantsLog) {
    calls.push({
      toolId: "project.log",
      args: { count: 10 },
      label: "Show recent commits",
    });
  }

  if (listing) {
    calls.push({
      toolId: "project.list_files",
      args: { path: listing.path },
      label: listing.label,
    });
  }

  if (calls.length === 0) {
    return null;
  }

  // Only COMPOUND queries need synthesis — a single bounded tool result
  // is formatted deterministically by formatDeterministicReadAnswer
  // (git status, project profile, ...). Single-call package queries used
  // to force a model round-trip here; project.profile already returns
  // interpreted identity evidence, so synthesis added latency without
  // adding facts.
  needsSynthesis = calls.length >= 2;

  // ─── Coverage guard ───────────────────────────────────────────────
  // Keyword presence is not coverage: a compound query like "what
  // framework is this and does the build pass" would otherwise run only
  // the profile call and silently drop "does the build pass". Every
  // clause must map to a read signal, reporting, or filler — anything
  // else returns null so the model/tool path sees the WHOLE request.
  const readSignals: RegExp[] = [
    /\b(?:framework|stack|technolog(?:y|ies)|package\s+manager|scripts?|dependencies|deps|dev\s*dependencies|project\s+(?:name|type|info)|build\s+tool|bundler|node\s+version|typescript\s+version|packages?|name\s+and\s+version|(?:project|package|app)\s+version|version\s+of\s+(?:this|the)\s+(?:project|package|app))\b/i,
    // The clause splitter cuts "the name and version" into two clauses,
    // so each half needs a coverage signal of its own. Reaching this
    // point already required a specific package signal above, so these
    // bare words only cover the split halves of an identity question.
    /\b(?:name|version)\b/i,
    /\b(?:git\s+status|files?\s+changed|what\s+changed|changes|diff)\b/i,
    /\b(?:commits?|git\s+log|show\s+(?:log|commits?))\b/i,
    /\bbranch\b/i,
    // Workspace listing vocabulary — "list the top-level directories",
    // "what files are in this project". Without this the coverage guard
    // rejected pure listing queries and they fell through to CHAT.
    /\b(?:files?|folders?|directories|directory|contents?|top[-\s]?level|listing)\b/i,
  ];
  if (!isFullyCoveredRequest(lower, readSignals)) return null;

  const summary = calls.length === 1
    ? calls[0].label
    : `${calls.length} read tools: ${calls.map((c) => c.toolId).join(", ")}`;

  return { calls, needsSynthesis, summary };
}

// ─── Execution ─────────────────────────────────────────────────────

/**
 * Execute read tool calls in parallel through the gateway/registry.
 * Returns results in the same order as the input calls.
 *
 * Uses the provided execute function (typically bound to the gateway or
 * registry) so this module stays testable without real tool implementations.
 */
export async function executeReadTools(
  calls: ReadToolCall[],
  execute: (toolId: string, args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<ReadToolResult[]> {
  const results = await Promise.all(
    calls.map(async (call) => {
      const t0 = Date.now();
      const result = await execute(call.toolId, call.args);
      const ms = Date.now() - t0;
      return { toolId: call.toolId, label: call.label, result, ms };
    }),
  );
  return results;
}

/**
 * Activity-feed completion type for a finished READ pass.
 *
 * Mirrors the "agent.complete" / "agent.stopped" convention the CHAT and
 * MISSION lanes already use for their own completion events (see
 * controller.ts) — "agent.complete" is the existing semantic SUCCESS
 * type the activity renderer maps to the completed/checkmark
 * presentation; "agent.stopped" is its existing failure counterpart.
 *
 * Truthful: only reports the completed type when every read tool in
 * this pass actually succeeded. A failed project.status/project.log
 * must not be reported as a clean completion just because the READ
 * pass itself finished running.
 */
export function readCompletionActivityType(
  results: ReadToolResult[],
): "agent.complete" | "agent.stopped" {
  return results.every((r) => r.result.success) ? "agent.complete" : "agent.stopped";
}

/**
 * Format read tool results into a context prompt for optional synthesis.
 * The synthesis model gets the raw tool results and the original query,
 * and produces a concise natural-language answer.
 */
export function formatReadResultsForSynthesis(
  input: string,
  results: ReadToolResult[],
): string {
  const evidence = results.map((r) => {
    const data = r.result.data;
    return `[${r.toolId}] ${r.result.message}\nData: ${JSON.stringify(data, null, 2)}`;
  }).join("\n\n");

  return [
    `User asked: "${input}"`,
    "",
    "Read-only tool results (use ONLY this evidence — do not fabricate):",
    evidence,
    "",
    "Provide a concise, factual answer based on the tool results above.",
    "If the tools did not return the requested information, say so honestly.",
  ].join("\n");
}


/**
 * Produce a precise user-facing answer for read results that do not need
 * model synthesis. Returns null when no specialized deterministic formatter
 * applies, allowing the controller to use its generic fallback.
 */
export function formatDeterministicReadAnswer(
  results: ReadToolResult[],
): string | null {
  if (results.length !== 1) return null;

  const entry = results[0];
  if (entry.toolId === "project.profile") return formatProjectProfileAnswer(entry);
  if (entry.toolId === "project.branch") return formatBranchAnswer(entry);
  if (entry.toolId === "project.log") return formatLogAnswer(entry);
  if (entry.toolId === "project.list_files") return formatListFilesAnswer(entry);
  if (entry.toolId !== "project.status" || !entry.result.success) return null;

  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;

  const record = data as Record<string, unknown>;

  const branch =
    typeof record.branch === "string" && record.branch.trim()
      ? record.branch.trim()
      : null;

  const changed =
    typeof record.changed === "number" && Number.isFinite(record.changed)
      ? record.changed
      : 0;

  const untracked =
    typeof record.untracked === "number" && Number.isFinite(record.untracked)
      ? record.untracked
      : 0;

  const gitStatus =
    record.gitStatus && typeof record.gitStatus === "object"
      ? record.gitStatus as Record<string, unknown>
      : null;

  const files =
    gitStatus && Array.isArray(gitStatus.files)
      ? gitStatus.files.filter((value): value is string => typeof value === "string")
      : [];

  const trackedFiles: string[] = [];
  const untrackedFiles: string[] = [];

  // Shared porcelain parser handles quoted paths and `old -> new`
  // renames identically to every other status surface.
  for (const entry of parsePorcelainEntries(files.join("\n"))) {
    if (!entry.path) continue;
    if (entry.untracked) {
      untrackedFiles.push(entry.path);
    } else {
      trackedFiles.push(entry.path);
    }
  }

  const total =
    typeof gitStatus?.changeCount === "number" &&
    Number.isFinite(gitStatus.changeCount)
      ? gitStatus.changeCount
      : changed + untracked;

  if (record.clean === true || total === 0) {
    return branch
      ? `The working tree on \`${branch}\` is clean.`
      : "The working tree is clean.";
  }

  const intro = branch
    ? `On \`${branch}\`, there are ${total} working-tree changes: ${changed} tracked and ${untracked} untracked.`
    : `There are ${total} working-tree changes: ${changed} tracked and ${untracked} untracked.`;

  const lines = [intro];

  if (trackedFiles.length > 0) {
    lines.push(
      `Tracked: ${trackedFiles.map((file) => `\`${file}\``).join(", ")}`
    );
  }

  if (untrackedFiles.length > 0) {
    lines.push(
      `Untracked: ${untrackedFiles.map((file) => `\`${file}\``).join(", ")}`
    );
  }

  return lines.join("\n");
}

/**
 * Deterministic answer for a single successful `project.profile` result.
 * The profile tool already returns interpreted identity evidence
 * (framework, package manager, scripts, dependency names) — rendering it
 * directly answers framework/stack/scripts/deps questions without a
 * model round-trip, and cannot fabricate anything the scan did not find.
 */
function formatProjectProfileAnswer(entry: ReadToolResult): string | null {
  if (!entry.result.success) return null;
  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;

  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];

  const dirName = str(record.dirName);
  const packageName = str(record.packageName);
  const version = str(record.version);
  const framework = str(record.framework);
  const packageManager = str(record.packageManager);

  if (record.hasPackageJson !== true) {
    return dirName
      ? `No package.json found in \`${dirName}\` — this does not appear to be a Node.js project.`
      : "No package.json found — this does not appear to be a Node.js project.";
  }

  const title = packageName ?? dirName ?? "this project";
  const versionPart = version ? `@${version}` : "";
  const pmPart = packageManager ? `, package manager: ${packageManager}` : "";
  const frameworkPart = framework ? `, framework: ${framework}` : "";
  const tsPart = record.hasTsConfig === true ? ", TypeScript" : "";

  const headline = `\`${title}${versionPart}\`${pmPart}${frameworkPart}${tsPart}.`;
  const details: string[] = [];

  if (record.isMonorepo === true) {
    const ws = strList(record.workspacePackages);
    details.push(
      ws.length > 0
        ? `monorepo with ${ws.length} workspace package${ws.length === 1 ? "" : "s"} (${ws.slice(0, 12).join(", ")}${ws.length > 12 ? ", …" : ""})`
        : "monorepo (workspace packages declared)",
    );
  }

  const scripts = strList(record.scripts);
  if (scripts.length > 0) {
    details.push(`scripts: ${scripts.slice(0, 20).join(", ")}${scripts.length > 20 ? `, +${scripts.length - 20} more` : ""}`);
  }

  const depCount =
    typeof record.dependencyCount === "number" && Number.isFinite(record.dependencyCount)
      ? record.dependencyCount
      : strList(record.dependencies).length;
  if (depCount > 0) {
    const deps = strList(record.dependencies);
    const sample = deps.slice(0, 15);
    details.push(
      `${depCount} dependenc${depCount === 1 ? "y" : "ies"}` +
        (sample.length > 0 ? ` including ${sample.join(", ")}${depCount > sample.length ? ", …" : ""}` : ""),
    );
  }

  return details.length > 0 ? `${headline}\n${details.join("\n")}` : headline;
}

/** Single `project.branch` result → one-line deterministic answer. */
function formatBranchAnswer(entry: ReadToolResult): string | null {
  if (!entry.result.success) return null;
  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;
  const branch = (data as Record<string, unknown>).branch;
  if (typeof branch === "string" && branch.trim()) {
    return `Current branch: \`${branch.trim()}\`.`;
  }
  return "HEAD is detached (not on a branch).";
}

/**
 * Single `project.list_files` result → the actual directory entries,
 * rendered deterministically (dirs marked with a trailing "/"). This is
 * the answer surface for "list the top-level directories" — the real
 * filesystem listing, never a model paraphrase.
 */
function formatListFilesAnswer(entry: ReadToolResult): string | null {
  if (!entry.result.success) return null;
  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;
  const files = (data as Record<string, unknown>).files;
  if (!Array.isArray(files)) return null;

  const names = files
    .map((f) => {
      if (!f || typeof f !== "object") return null;
      const rec = f as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name : null;
      if (!name) return null;
      return rec.type === "dir" ? `${name}/` : name;
    })
    .filter((n): n is string => n !== null);

  if (names.length === 0) return "The directory is empty.";

  const MAX_SHOW = 100;
  const shown = names.slice(0, MAX_SHOW);
  const header = `Top-level entries (${names.length}):`;
  const body = shown.join("  ");
  const tail = names.length > MAX_SHOW ? `\n… and ${names.length - MAX_SHOW} more` : "";
  return `${header}\n${body}${tail}`;
}

/** Single `project.log` result → bounded commit list, no model needed. */
function formatLogAnswer(entry: ReadToolResult): string | null {
  if (!entry.result.success) return null;
  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;
  const commits = (data as Record<string, unknown>).commits;
  if (!Array.isArray(commits)) return null;
  const lines = commits.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
  if (lines.length === 0) return "No commits found.";
  return [`Recent commits (${lines.length}):`, ...lines.map((c) => `- ${c}`)].join("\n");
}

// ─── Full inspection (for /inspect) ────────────────────────────────

/**
 * Build a comprehensive inspection match — runs ALL key read-only tools
 * in parallel so the inspection is GUARANTEED to gather real evidence,
 * regardless of whether the model would have called tools on its own.
 *
 * This is the /inspect fast path: instead of forcing a mission that
 * relies on the model to emit tool_call blocks (which weak/free models
 * often skip — they say "I'll check..." and then answer from memory),
 * we execute the tools directly and hand the results to the model for
 * synthesis only.
 */
export function buildFullInspectionMatch(extraFocus?: string): ReadMatch {
  const calls: ReadToolCall[] = [
    { toolId: "project.status", args: {}, label: "Git status" },
    { toolId: "project.log", args: { count: 10 }, label: "Recent commits" },
    { toolId: "project.branch", args: {}, label: "Current branch" },
    // project.profile — the shared bounded identity evidence (framework,
    // package manager, scripts, deps, workspace) — not a raw
    // package.json dump the synthesizer must re-interpret.
    { toolId: "project.profile", args: {}, label: "Project profile" },
    { toolId: "project.list_files", args: { path: "." }, label: "Root directory" },
    { toolId: "project.list_files", args: { path: "src" }, label: "src/ directory" },
  ];

  const summary = extraFocus
    ? `Full inspection (focus: ${extraFocus})`
    : "Full project inspection";

  return { calls, needsSynthesis: true, summary };
}

/**
 * Format full inspection results into a comprehensive synthesis prompt.
 * The model gets ALL the evidence and produces a structured rundown.
 */
export function formatInspectionForSynthesis(
  results: ReadToolResult[],
  extraFocus?: string,
): string {
  const evidence = results.map((r) => {
    const data = r.result.data;
    return `[${r.toolId}] ${r.result.message}\nData: ${JSON.stringify(data, null, 2)}`;
  }).join("\n\n");

  const focusSection = extraFocus
    ? `\nThe user specifically wants focus on: ${extraFocus}\n`
    : "";

  return [
    "You are LiTT. The following read-only tool results were gathered by DIRECTLY executing project inspection tools.",
    "Do NOT say you will check — the checks have already been run. Summarize the ACTUAL results below.",
    focusSection,
    "Tool results (real evidence — use ONLY this, do not fabricate):",
    evidence,
    "",
    "Provide a structured project rundown covering:",
    "1. Current branch and git status",
    "2. Latest commits (summarize the recent work)",
    "3. Uncommitted/untracked files",
    "4. Project structure and major packages",
    "5. Known issues or concerns visible in the state",
    "6. What should be done next, in priority order",
    "",
    "Be concise and factual. If a tool failed, report the failure honestly.",
  ].join("\n");
}
