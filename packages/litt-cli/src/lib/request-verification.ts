/**
 * Request verification — did the run do what the user asked to WHICH file?
 *
 * Measured failures this guards against (real Ollama, isolated workspace):
 *
 *   "change the greeting in app.js from Hello to Hi"
 *     → model wrote `src/js/app.js`, exited 0, and printed "Files changed".
 *       The requested file was untouched, so the run was not the requested
 *       work no matter how successful the tool call was.
 *
 *   "rename greet to sayHello in missing-file.js"
 *     → model fetched a public API, created `missing-file.js` with 29 junk
 *       bytes and ran a build. Editing a file that does not exist is a
 *       request error, not an invitation to invent the file.
 *
 * Both checks are narrow on purpose: an explicit file path must already
 * exist (unless the request also asks to create it), and an explicit
 * existing target must be modified by the time a run claims completion.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const FILE_PATH_RE = /(?:^|[\s"'`(])([A-Za-z0-9_@%+=.,~\-[\]]+\/[A-Za-z0-9_@%+=.,~\-[\]]+\.[A-Za-z0-9]{1,12}|[A-Za-z0-9_@%+=,~\-[\]]+\.[A-Za-z0-9]{1,12})(?=$|[\s"'`),.:;!?])/g;

const EDIT_VERB_RE = /\b(?:rename|edit|modify|change|update|replace|append|insert|delete|remove|move)\b/i;

/**
 * Negation scoping, matching agent-core's mutation detector: a verb only
 * counts when it is not negated within its own clause.
 *
 * Measured live 2026-12-08: "… Do not modify anything." matched "modify",
 * so the post-flight check snapshotted package.json and failed the run with
 * "Request NOT satisfied: package.json is unchanged" — punishing the run for
 * obeying the instruction.
 */
const CLAUSE_BREAK_RE = /[.;!?\n]/;
const NEGATION_RE = /\b(?:not|never|no|without|don'?t|doesn'?t|won'?t|isn'?t)\b/i;

/** True when the request asks to change an existing artifact. */
export function isEditRequest(question: string): boolean {
  for (const match of question.matchAll(new RegExp(EDIT_VERB_RE.source, "gi"))) {
    const clause = question.slice(0, match.index ?? 0).split(CLAUSE_BREAK_RE).pop() ?? "";
    const words = clause.trim().split(/\s+/).filter(Boolean).slice(-3).join(" ");
    if (!NEGATION_RE.test(words)) return true;
  }
  return false;
}

/** Existing-looking relative paths mentioned in a request. */
export function extractFilePaths(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(FILE_PATH_RE)) {
    const candidate = match[1];
    if (!candidate) continue;
    // Reject bare word.ext tokens that are clearly not paths but keep
    // e.g. app.js, package.json, src/index.ts.
    if (candidate.includes("..")) continue;
    if (!found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * An edit request whose named file does not exist.
 *
 * Returns the missing path, or null when the request also asks to create
 * something (in which case a new file is legitimate).
 */
export function missingEditTarget(question: string, cwd: string): string | null {
  if (!isEditRequest(question)) return null;
  // "create X then edit X" chains create their own target; the deterministic
  // planner handles them step by step.
  if (/\bcreate\b/i.test(question)) return null;
  for (const candidate of extractFilePaths(question)) {
    if (!fs.existsSync(path.resolve(cwd, candidate))) return candidate;
  }
  return null;
}

export interface FileSnapshot {
  bytes: number;
  mtimeMs: number;
  hash: string;
}

export interface NamedTargetSnapshot {
  relative: string;
  before: FileSnapshot;
}

function hashFile(absPath: string): string {
  // Small files only — this is a truth check, not a content index.
  const data = fs.readFileSync(absPath);
  if (data.length > 1_000_000) return `size:${data.length}`;
  let hash = 0;
  for (let i = 0; i < data.length; i += 1) hash = (hash * 31 + data[i]!) | 0;
  return `${data.length}:${hash}`;
}

export function snapshotExistingTargets(question: string, cwd: string): NamedTargetSnapshot[] {
  const snapshots: NamedTargetSnapshot[] = [];
  for (const relative of extractFilePaths(question)) {
    const abs = path.resolve(cwd, relative);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      snapshots.push({
        relative,
        before: { bytes: stat.size, mtimeMs: stat.mtimeMs, hash: hashFile(abs) },
      });
    } catch {
      // Not a file — nothing to verify.
    }
  }
  return snapshots;
}

/** Requested files that still have exactly their pre-run content. */
export function unmodifiedTargets(snapshots: NamedTargetSnapshot[], cwd: string): string[] {
  const unchanged: string[] = [];
  for (const snapshot of snapshots) {
    const abs = path.resolve(cwd, snapshot.relative);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) {
        unchanged.push(snapshot.relative);
        continue;
      }
      const after = hashFile(abs);
      if (after === snapshot.before.hash) unchanged.push(snapshot.relative);
    } catch {
      unchanged.push(snapshot.relative);
    }
  }
  return unchanged;
}
