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
import { extractFilePaths } from "./request-verification.js";

// ─── Types ─────────────────────────────────────────────────────────

/** A single read-only tool call to execute. */
export interface ReadToolCall {
  toolId: string;
  args: Record<string, unknown>;
  /** Human-readable label for UI display. */
  label: string;
  /** Listing only: the request asked for directories, so files are omitted. */
  dirsOnly?: boolean;
}

/** Result of a read tool call. */
export interface ReadToolResult {
  toolId: string;
  label: string;
  result: ToolResult;
  ms: number;
  /** Listing only: render directories only (see ReadToolCall.dirsOnly). */
  dirsOnly?: boolean;
}

/** Outcome of matching a query to read tools. */
export interface ReadMatch {
  /** The tool calls to execute. */
  calls: ReadToolCall[];
  /** Whether a synthesis model call is needed to combine/format results. */
  needsSynthesis: boolean;
  /**
   * Run THIS call set even though synthesis is required. Without it, a
   * synthesizing match fell back to the agent loop, where the model chose
   * one tool (project.profile) and answered "inspect this repository" from
   * that single line. Evidence-first: the calls run, the model explains.
   */
  forceDeterministicEvidence?: boolean;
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
  "(?:the\\s+|my\\s+|all\\s+|some\\s+|any\\s+|actual\\s+|real\\s+|full\\s+|complete\\s+|entire\\s+|top[-\\s]?level\\s+|root\\s+|project\\s+|workspace\\s+|repo\\s+|repository\\s+|current\\s+|first\\s+|last\\s+|up\\s+to\\s+|around\\s+|about\\s+|\\d+\\s+)*";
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
/**
 * Reduce the words after a location preposition to ONE relative path token.
 * "packages" → "packages"; "the packages folder" → "packages"; workspace
 * nouns and phrases → null (the project root).
 */
function cleanListingTarget(raw: string): string | null {
  let tok = raw.trim().replace(/^["'`]+|["'`.,;:)\]]+$/g, "");
  tok = tok.replace(/^(?:the|my|our|this|that)\s+/i, "");
  tok = tok.replace(/^(?:folder|directory|dir)\s+/i, "");
  tok = tok.replace(/\s+(?:folder|directory|dir)\s*$/i, "");
  if (!tok) return null;
  if (LIST_PATH_STOPWORDS.test(tok)) return null;
  // A path token, never a phrase. "inside packages" beats "side packages".
  if (/\s/.test(tok)) return null;
  if (!/^[.\w~/-]+$/.test(tok)) return null;
  return tok;
}

function listingPath(lower: string): string {
  // Longest alternatives first: `in` used to match the first two letters of
  // "inside", so "list directories inside packages" resolved the target to
  // "side packages" — a path that does not exist.
  const m = /\b(?:inside|in|under|from)\s+(.+)$/.exec(lower);
  if (!m) return ".";
  return cleanListingTarget(m[1]) ?? ".";
}

interface WorkspaceListingMatch {
  path: string;
  label: string;
  /** The request asked for directories, not a combined file listing. */
  dirsOnly: boolean;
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
  // "list directories inside packages" wants directory NAMES — a combined
  // file listing is not the answer it asked for (measured live: the model
  // fell back to a repo search and reported "13 matches").
  // "the directory CONTENTS" asks for files as well — treating the word
  // "directory" as a directories-only request answered a narrower question
  // than the one asked (measured live in the core-functionality proof:
  // a root listing showed 35 directory names and never package.json).
  const asksForContents = /\b(?:contents?|entries|listing|everything)\b/i.test(lower);
  const dirsOnly =
    /\b(?:directories|directory|folders?|dirs?)\b/i.test(lower) &&
    !/\bfiles?\b/i.test(lower) &&
    !asksForContents;
  return {
    path,
    label: path === "." ? "List project root" : `List ${path}`,
    dirsOnly,
  };
}

// ─── Explicit single-file reads ────────────────────────────────────
//
// "read README.md", "show me package.json", "what's in AGENTS.md",
// "read and summarize README.md". These are the most common real
// requests and this lane had NO deterministic path for them: intent.ts
// classified them READ, matchReadTools returned null, and the request
// fell through to a chat turn where a weak local model answered from
// memory or refused outright (observed live: "I can't access the
// filesystem"). A named file is answerable from the file itself.

/** A path-shaped token with an extension — never a bare word. */
const FILE_TOKEN = String.raw`["']?([\w./~-]+\.[A-Za-z0-9]{1,10})["']?`;

const FILE_READ_PATTERNS: RegExp[] = [
  // "read and summarize README.md" / "open and explain src/app.ts"
  new RegExp(
    String.raw`^(?:read|open|show|view|cat)\s+(?:and\s+)?(?:summari[sz]e|explain|describe|analy[sz]e)\s+(?:the\s+)?(?:file\s+)?` + FILE_TOKEN,
    "i",
  ),
  // "summarize README.md" / "explain package.json"
  new RegExp(
    String.raw`^(?:summari[sz]e|explain|describe|analy[sz]e)\s+(?:the\s+)?(?:file\s+)?` + FILE_TOKEN,
    "i",
  ),
  // "read README.md" / "show me package.json" / "cat src/app.ts"
  new RegExp(
    String.raw`^(?:read|cat|print|show|display|open|view|dump)\s+(?:me\s+)?(?:the\s+|my\s+|this\s+|file\s+)?` + FILE_TOKEN,
    "i",
  ),
  // "what's in README.md?" / "what does package.json contain?"
  new RegExp(
    String.raw`^what(?:'s| is| are)\s+(?:in|inside)\s+(?:the\s+)?` + FILE_TOKEN,
    "i",
  ),
  new RegExp(
    String.raw`^what\s+does\s+(?:the\s+(?:file\s+)?)?` + FILE_TOKEN + String.raw`\s+(?:say|contain|include|have|hold|read)\b`,
    "i",
  ),
];

/**
 * "read package.json verbatim" / "print it word for word" / "show the
 * complete file" — the user wants the BYTES, not a summary. Exported so the
 * answer path can guarantee the file itself is what gets presented.
 */
const VERBATIM_READ_RE =
  /\b(?:verbatim|word\s+for\s+word|exactly\s+as\s+(?:it|written|is)|in\s+full|as[\s-]is|no\s+summari[sz]e|do\s+not\s+summari[sz]e|don'?t\s+summari[sz]e|full\s+contents?|entire\s+contents?|whole\s+file)\b/i;

export function isVerbatimReadRequest(input: string): boolean {
  return VERBATIM_READ_RE.test(input);
}

/**
 * A leading read verb plus exactly ONE named workspace file. This is the
 * truth-preserving catch-all: whatever qualifier follows ("verbatim",
 * "please, exactly as written"), a named file with a read verb is
 * answerable from that file — never from the model's memory.
 */
function namedFileReadFallback(input: string, lower: string): ReadMatch | null {
  if (!/^(?:please\s+)?(?:can\s+you\s+)?(?:read|cat|print|show|display|open|view|dump|output)\b/i.test(lower)) {
    return null;
  }
  // Another operation in the same sentence keeps the request on the agent
  // lane (its tools can still read the file; this lane would drop the work).
  if (/\b(?:fix|edit|change|write|create|delete|remove|run|execute|build|install|commit|push|update|rename|append|replace|refactor)\b/i.test(lower)) {
    return null;
  }
  const named = extractFilePaths(input).filter(
    (p) =>
      !/^(?:[a-zA-Z]:[\\/]|\/|~)/.test(p) &&
      !p.split("/").includes("..") &&
      // Browser/project tool ids and URLs are not files (see fileReadPath).
      !/^(?:browser|project|web|system|weather|filesystem)\.\w+$/i.test(p) &&
      !p.includes("://"),
  );
  if (named.length !== 1) return null;
  const path = named[0]!;
  return {
    calls: [{ toolId: "project.read_file", args: { path }, label: `Read ${path}` }],
    needsSynthesis: false,
    summary: `Read ${path}`,
  };
}

/**
 * Extract the file a read-intent query names, or null. Absolute and
 * traversal paths are refused here (the tool would reject them anyway,
 * but a sandbox escape must never be dispatched at all).
 */
function fileReadPath(input: string): string | null {
  // Match against the ORIGINAL text, never the lowercased copy: the
  // captured path must keep its real case or "README.md" becomes
  // "readme.md" and fails on every case-sensitive filesystem (Termux,
  // macOS, Linux). The patterns themselves are case-insensitive.
  for (const re of FILE_READ_PATTERNS) {
    const m = re.exec(input);
    if (!m) continue;
    const p = (m[1] ?? "").replace(/^["'`]+|["'`]+$/g, "").trim();
    if (!p) continue;
    if (/^([a-zA-Z]:[\\/]|\/|~)/.test(p) || p.split("/").includes("..")) return null;
    // A tool id is not a file. "Open <url>, call browser.snapshot…" was
    // captured as a read of "browser.snapshot" and failed before the
    // browser task could start (measured 2026-12-11). URLs are likewise
    // fetched/navigated, never read from disk.
    if (/^(?:browser|project|web|system|weather|filesystem)\.\w+$/i.test(p)) return null;
    if (p.includes("://")) return null;
    return p;
  }
  return null;
}

/** "Inspect/scan/audit/analyse this repo" — whole-repository evidence. */
const REPO_INSPECTION_RE =
  /^(?:inspect|scan|audit|analy[sz]e)\s+(?:this|the|my|our)\s+(?:repo|repository|project|codebase|code\s*base|workspace|monorepo)\b/;

/**
 * "Explain what is inside the packages directory" / "what does src/
 * contain" — a bounded listing of the named directory plus synthesis from
 * the REAL entries, never a model invention and never a filesystem search
 * pattern request.
 */
function matchDirectoryExplanation(lower: string): ReadMatch | null {
  if (NON_WORKSPACE_FILE_LOCATION.test(lower)) return null;
  const patterns: RegExp[] = [
    /^(?:explain|describe|break\s+down|tell\s+me\s+about)\s+(?:what(?:'s|\s+is)?\s+(?:inside|in)\s+)?(?:the\s+|my\s+|this\s+)?([\w./-]+)\s+(?:directory|folder)\b/,
    /^what\s+(?:is|'s)\s+(?:inside|in)\s+(?:the\s+|my\s+|this\s+)?([\w./-]+)\s+(?:directory|folder)\b/,
    /^what\s+does\s+(?:the\s+)?([\w./-]+)\s+(?:directory|folder)\s+(?:contain|include|hold)\b/,
    /^(?:explain|describe)\s+(?:the\s+)?([\w./-]+)\s+(?:directory|folder)\b/,
  ];
  for (const re of patterns) {
    const m = lower.match(re);
    if (!m) continue;
    const raw = (m[1] ?? "").replace(/[.,;:!?]+$/, "");
    if (!raw || /^(?:this|that|the|my|a|an|current)$/.test(raw)) continue;
    const path = raw === "." || raw === "./" ? "." : raw.replace(/\/+$/, "");
    const where = path === "." ? "the project root" : `\`${path}/\``;
    return {
      calls: [{
        toolId: "project.list_files",
        args: { path },
        label: path === "." ? "List project root" : `List ${path}/`,
      }],
      // The listing is evidence; the EXPLANATION is the answer.
      needsSynthesis: true,
      forceDeterministicEvidence: true,
      summary: `Explain ${where}`,
    };
  }
  return null;
}

/**
 * Whole-repository inspection evidence. project.profile alone answers
 * "what package is this", not "what is this repository" — this match adds
 * branch, git state, recent commits and the root listing so the answer is
 * an actual analysis of the repo instead of a repeated identity line.
 */
export function buildRepoInspectionMatch(): ReadMatch {
  return {
    calls: [
      { toolId: "project.profile", args: {}, label: "Project profile" },
      { toolId: "project.branch", args: {}, label: "Current branch" },
      { toolId: "project.status", args: {}, label: "Git status" },
      { toolId: "project.log", args: { count: 5 }, label: "Recent commits" },
      { toolId: "project.list_files", args: { path: "." }, label: "Root directory" },
    ],
    needsSynthesis: true,
    forceDeterministicEvidence: true,
    summary: "Repository inspection",
  };
}

/**
 * Map a read-intent query to canonical read-only tool calls.
 * Returns null if the query doesn't match any read pattern (shouldn't
 * happen if intent classification is correct, but defensive).
 */
export function matchReadTools(input: string): ReadMatch | null {
  const lower = input.toLowerCase().trim();

  // ─── Explicit single-file read ────────────────────────────────────
  // Checked FIRST: a named file is a read of THAT file, even when the
  // filename happens to contain another signal word ("package.json").
  const fileRead = fileReadPath(input);
  if (fileRead) {
    // Analysis asks need the model to work over the REAL content; a plain
    // read is answered deterministically from the bytes. Either way the
    // tool runs first — the model never answers a file question from
    // memory.
    // A verbatim request is never a synthesis request — summarizing it is
    // the exact failure reported ("Read package.json verbatim" returned a
    // package summary instead of the bytes).
    const verbatim = isVerbatimReadRequest(input);
    const wantsAnalysis = !verbatim &&
      /\b(?:summari[sz]e|explain|describe|analy[sz]e|review|why|how|what\s+does)\b/i.test(lower);
    const fileSignals: RegExp[] = [
      /[\w./~-]+\.[a-z0-9]{1,10}/i,
      // The coverage guard strips punctuation before testing, so
      // "agents.md" reaches it as "agents md" — the extension must also
      // count as its own token or a plain content question is rejected.
      /\b(?:md|markdown|json|jsonc|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|txt|yml|yaml|toml|css|html?|lock)\b/i,
      /\b(?:read|open|show|cat|view|display|print|dump|summari[sz]e|explain|describe|analy[sz]e|what|file|contents?)\b/i,
    ];
    // Coverage guard: "read README.md and fix the bug" must not run only
    // the read and drop the fix. A verbatim read is the exception — its
    // qualifier ("verbatim", "word for word") adds no second operation.
    if (!verbatim && !isFullyCoveredRequest(lower, fileSignals)) {
      return namedFileReadFallback(input, lower);
    }
    return {
      calls: [{
        toolId: "project.read_file",
        args: { path: fileRead },
        label: `Read ${fileRead}`,
      }],
      needsSynthesis: wantsAnalysis,
      summary: `Read ${fileRead}`,
    };
  }

  // ─── Named-file read fallback ──────────────────────────────────────
  // "Show me the full contents of package.json" / "read config.ts please"
  // name one file and a read verb. The strict patterns above did not match,
  // and the old code fell through to a tool-less chat answer — the model
  // then answered from memory.
  const namedFallback = namedFileReadFallback(input, lower);
  if (namedFallback) return namedFallback;

  // ─── Directory explanation ────────────────────────────────────────
  // "Explain what is inside the packages directory" was CHAT: the model
  // produced a generic essay about what directories usually contain and
  // made zero tool calls (measured live, 2026-12-11). A directory
  // explanation is a bounded read of THAT directory: list it, hand the
  // real entries to the synthesizer, and answer from them.
  const directoryExplanation = matchDirectoryExplanation(lower);
  if (directoryExplanation) return directoryExplanation;

  // ─── Whole-repository inspection ──────────────────────────────────
  // "Inspect this repository and tell me its structure and stack" only
  // returned project.profile's bare identity line (and repeated it as the
  // answer). Inspection is multi-signal evidence: identity, branch, git
  // state, recent commits, and the real root listing, synthesized once.
  if (REPO_INSPECTION_RE.test(lower)) {
    return buildRepoInspectionMatch();
  }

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
  let wantsPackage = packageSignals.some((s) => lower.includes(s));
  const wantsStatus = statusSignals.some((s) => lower.includes(s));
  const wantsLog = logSignals.some((s) => lower.includes(s));
  const wantsBranch = branchSignals.some((s) => lower.includes(s));
  const listing = matchWorkspaceListing(lower);

  // "List directories inside packages" names a DIRECTORY that happens to be
  // called "packages" — it is not a request for package identity. Without
  // this, every listing of that folder also ran project.profile and printed
  // a package summary next to the directory names.
  if (wantsPackage && listing && listing.path !== "." &&
      !/\b(?:framework|stack|technolog(?:y|ies)|package\s+manager|scripts?|dependenc(?:y|ies)|deps|dev\s*dependencies|project\s+(?:name|type|info)|build\s+tool|bundler|version)\b/i.test(lower)) {
    wantsPackage = false;
  }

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
      dirsOnly: listing.dirsOnly,
    });
  }

  if (calls.length === 0) {
    return null;
  }

  // Only COMPOUND queries need synthesis — and only when at least one
  // result has no deterministic formatter. Every tool this lane dispatches
  // (status, branch, log, profile, listing, file read) renders its own
  // evidence, so "show git status and list the files" was paying a full
  // model round-trip to restate two results the runtime could print. That
  // round-trip is a large share of the 32–75s simple-request latency.
  needsSynthesis = calls.length >= 2 && !calls.every((c) => DETERMINISTIC_TOOL_IDS.has(c.toolId));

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
      return { toolId: call.toolId, label: call.label, result, ms, dirsOnly: call.dirsOnly };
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


/** Tools whose results this module can render without a model. */
const DETERMINISTIC_TOOL_IDS: ReadonlySet<string> = new Set([
  "project.status",
  "project.branch",
  "project.log",
  "project.profile",
  "project.list_files",
  "project.read_file",
]);

/**
 * Multi-result deterministic answer: every result rendered by its own
 * formatter, joined. Returns null when ANY result has no formatter (the
 * caller then uses synthesis or its generic fallback) — a partial answer
 * that silently drops one tool's evidence is worse than a model call.
 */
export function formatDeterministicReadAnswers(
  results: ReadToolResult[],
): string | null {
  if (results.length === 0) return null;
  const parts: string[] = [];
  for (const result of results) {
    const one = formatDeterministicReadAnswer([result]);
    if (one === null) return null;
    parts.push(one);
  }
  return parts.join("\n\n");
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
  if (entry.toolId === "project.read_file") return formatFileReadAnswer(entry);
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
 * Single `project.read_file` result → the file's real bytes, bounded.
 *
 * The tool's message already carries the content; this renders it as the
 * answer so a plain "read X" never needs a model round-trip (and can
 * never be answered from memory).
 */
function formatFileReadAnswer(entry: ReadToolResult): string | null {
  const labelPath = entry.label.replace(/^Read\s+/, "");
  if (!entry.result.success) {
    // A failed read is NEVER rendered as an empty success. The generic
    // fallback used to print only "Read missing.md:" with no content for
    // a failed read whose data was `{}` — an empty block that read like a
    // successful (if blank) file. The tool's own message is the answer.
    const message = entry.result.message.trim();
    if (/not found|does not exist|no such file|ENOENT/i.test(message)) {
      return `File not found: \`${labelPath}\`. Nothing was read and no contents are being reported.`;
    }
    return `Read failed for \`${labelPath}\`: ${message || "the tool returned no detail"}.`;
  }
  const data = entry.result.data;
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const content = typeof record.content === "string" ? record.content : null;
  if (content === null) return null;
  const filePath = typeof record.path === "string"
    ? record.path
    : labelPath;
  const size = typeof record.size === "number" ? record.size : content.length;
  // A zero-byte (or whitespace-only) read is a real result, but printing
  // it as "(0 bytes):" with nothing after the colon reads as a missing
  // answer. State it plainly.
  if (content.trim().length === 0) {
    return `\`${filePath}\` is empty (${size} bytes) — it contains no text.`;
  }
  const MAX = 4_000;
  const body = content.length > MAX
    ? `${content.slice(0, MAX)}\n… ${content.length - MAX} more chars`
    : content;
  return `\`${filePath}\` (${size} bytes):\n\n${body}`;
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
  const record = data as Record<string, unknown>;
  const files = record.files;
  if (!Array.isArray(files)) return null;

  // "list directories inside packages" asks for directory NAMES. Presenting
  // every file in the folder (or a repo-wide search count) is a different
  // answer to a different question.
  const dirsOnly = entry.dirsOnly === true;

  const names = files
    .map((f) => {
      if (!f || typeof f !== "object") return null;
      const rec = f as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name : null;
      if (!name) return null;
      if (dirsOnly && rec.type !== "dir") return null;
      return rec.type === "dir" ? `${name}/` : name;
    })
    .filter((n): n is string => n !== null);

  const dirPath = typeof record.path === "string" && record.path.trim() ? record.path.trim() : null;
  const subdir = dirPath !== null && dirPath !== ".";
  const where = subdir ? ` in \`${dirPath}\`` : "";

  if (names.length === 0) {
    return dirsOnly
      ? `No subdirectories${where}.`
      : `The directory${where} is empty.`;
  }

  const MAX_SHOW = 100;
  const shown = names.slice(0, MAX_SHOW);
  const label = dirsOnly
    ? (subdir ? "Subdirectories" : "Directories")
    : (subdir ? "Entries" : "Top-level entries");
  const header = `${label}${where} (${names.length}):`;
  const body = shown.join("  ");
  // A bounded listing that silently hides the manifest is worse than no
  // listing: the repository root has ~160 entries and `package.json` sorts
  // past the first hundred. The remainder still states its size, and names
  // the root manifests it is hiding, so the answer never drops the file the
  // question was really about.
  const hidden = names.slice(MAX_SHOW);
  const hiddenManifests = hidden.filter((name) =>
    /^(?:package\.json|README\.md|AGENTS\.md|pnpm-lock\.yaml|tsconfig\.json|next\.config\.[a-z]+)$/i.test(name),
  );
  const tail = hidden.length > 0
    ? `\n… and ${hidden.length} more${hiddenManifests.length > 0 ? ` (incl. ${hiddenManifests.slice(0, 4).join(", ")})` : ""}`
    : "";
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
