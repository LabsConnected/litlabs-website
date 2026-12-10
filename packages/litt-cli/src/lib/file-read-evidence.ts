/**
 * File-read grounding — a read answer must come from the file, not memory.
 *
 * Measured on physical Android: asking about a repository file produced a
 * response that described contents the file did not have. The model had
 * not opened it (or had opened it and then quoted text that was not there),
 * and nothing in the pipeline compared the answer with the bytes on disk.
 *
 * This module is the post-flight check for read-only file questions. It is
 * PURE: it never touches the filesystem. Every byte it trusts comes from a
 * `project.read_file` result that already executed through the
 * ExecutionGateway — so workspace ownership, path confinement, secret
 * redaction and read permissions apply exactly as they do for any other
 * tool call. A missing read is reported as unverified, never replaced by a
 * direct disk read here.
 *
 * Rules:
 *   - A query that is not about a named file's contents is not checked.
 *   - Mutating runs are exempt: a proposed fix may quote code that is not
 *     in the file yet.
 *   - Every quoted passage the answer attributes to the file (a fenced
 *     block, or a backtick span introduced as content) must appear in the
 *     bytes the gated read returned.
 *   - A named file the run never read is ungrounded by definition; the
 *     caller may perform a gated read and re-verify.
 *   - On failure the invented answer is discarded and the real bytes are
 *     returned instead — the rejected text is not echoed back.
 */

import * as path from "node:path";
import { extractFilePaths } from "./request-verification.js";

/** Structural slice of an agent tool-call record this check needs. */
export interface FileReadToolCall {
  toolId: string;
  inputs?: Record<string, unknown>;
  result: { success: boolean; data?: Record<string, unknown> };
}

/** Bytes of one file returned by a successful, gateway-gated read. */
export interface FileReadEvidence {
  path: string;
  content: string;
}

export interface RepositoryReadVerdict {
  /** False when the question is not a read-content question (nothing checked). */
  checked: boolean;
  /** True when the answer is grounded (or nothing needed checking). */
  verified: boolean;
  /** The answer to present — the original when verified, real bytes otherwise. */
  content: string;
  reason?: string;
  /**
   * True when the presented content is the file's own bytes because the
   * request asked for them verbatim and the answer did not contain them.
   * The requested work IS satisfied — this is a presentation correction,
   * not a failed run.
   */
  replaced?: boolean;
}

/** Read verbs that ask for a file's contents. Deliberately narrow. */
const READ_CONTENT_VERB =
  /\b(?:read|cat|print|display|show|open|view|dump)\b|\bcontents?\b|\bwhat(?:'s| is| are)\s+in\b|\bwhat\s+does\b[^?]{0,80}\b(?:say|contain|include|hold)\b/i;

/** True when the request asks for the contents of a named file. */
export function isFileContentQuestion(question: string): boolean {
  return READ_CONTENT_VERB.test(question) && extractFilePaths(question).length > 0;
}

/**
 * Quoted content the answer attributes to the file.
 *
 * Two shapes count: fenced code blocks (the usual way file contents are
 * reproduced) and inline spans the sentence introduces as content
 * ("the file says `seed line`"). Filenames, symbols and commands quoted in
 * ordinary prose are NOT content claims — treating them as such would
 * reject correct answers.
 */
export function contentClaims(answer: string): string[] {
  const claims: string[] = [];
  const add = (raw: string) => {
    const claim = raw.trim();
    if (claim.length < 3) return;
    if (!claims.includes(claim)) claims.push(claim);
  };

  for (const match of answer.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    add(match[1] ?? "");
  }

  const INTRO =
    /\b(?:contains?|says?|reads?|saying|content(?:s)?\s+(?:is|are)|the\s+line\s+is|the\s+file\s+is)\b/i;
  const sentenceStart = (index: number): number => {
    for (let i = index; i > 0; i -= 1) {
      const ch = answer[i - 1];
      if (ch === "." || ch === "!" || ch === "?" || ch === "\n") return i;
    }
    return 0;
  };
  for (const match of answer.matchAll(/`([^`\n]+)`/g)) {
    const index = match.index ?? 0;
    // The sentence prefix, with earlier quoted spans blanked, decides
    // whether this quote was introduced as file content — so every span
    // in "it contains `a`, `b` and `c`" counts, while a filename in
    // ordinary prose does not.
    const prefix = answer
      .slice(sentenceStart(index), index)
      .replace(/`[^`\n]*`/g, " ");
    if (INTRO.test(prefix)) add(match[1] ?? "");
  }

  return claims;
}

/** Claims in `answer` that do not appear verbatim in `content`. */
export function unverifiedClaims(answer: string, content: string): string[] {
  return contentClaims(answer).filter((claim) => !content.includes(claim));
}

/** Successful `project.read_file` results, keyed by the path that was read. */
export function collectFileReadEvidence(toolCalls: FileReadToolCall[]): FileReadEvidence[] {
  const evidence: FileReadEvidence[] = [];
  for (const call of toolCalls) {
    if (call.toolId !== "project.read_file" || !call.result.success) continue;
    const content = call.result.data?.content;
    const filePath = call.inputs?.path;
    if (typeof content !== "string") continue;
    if (typeof filePath !== "string" || !filePath.trim()) continue;
    evidence.push({ path: filePath.trim(), content });
  }
  return evidence;
}

function samePath(a: string, b: string, root: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(root, value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

/**
 * Named files in the question that no gated read covered. The caller is
 * expected to read these through the gateway and re-verify; this module
 * never reads them itself.
 */
export function missingReadPaths(
  question: string,
  evidence: FileReadEvidence[],
  root: string,
): string[] {
  return extractFilePaths(question).filter(
    (relative) => !evidence.some((entry) => samePath(entry.path, relative, root)),
  );
}

function bounded(text: string, max = 4000): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

/**
 * Verify a read-only file answer against the bytes a gated read returned.
 *
 * When a named file has no evidence the verdict is unverified and contains
 * NO file contents — a caller that wants to answer must perform the gated
 * read first and call this again.
 */
export function verifyRepositoryFileRead(params: {
  question: string;
  answer: string;
  evidence: FileReadEvidence[];
  root: string;
  /** False for runs that mutate files (a proposed fix may quote new code). */
  readOnly: boolean;
  /**
   * The request asked for the file itself ("verbatim", "in full", "word for
   * word"). A summary is then not an acceptable answer even if it is
   * grounded: the project's own words are the deliverable.
   */
  verbatim?: boolean;
}): RepositoryReadVerdict {
  const { question, answer, evidence, root, readOnly, verbatim = false } = params;
  if (!readOnly || !isFileContentQuestion(question)) {
    return { checked: false, verified: true, content: answer };
  }
  const named = extractFilePaths(question);
  if (named.length === 0) return { checked: false, verified: true, content: answer };

  const unread = missingReadPaths(question, evidence, root);
  if (unread.length > 0) {
    return {
      checked: true,
      verified: false,
      content:
        `No verified read of ${unread.join(", ")} was performed, so its contents cannot be ` +
        `reported. Nothing was reconstructed.`,
      reason: `${unread.join(", ")} was never read`,
    };
  }

  const files = evidence.filter((entry) =>
    named.some((relative) => samePath(entry.path, relative, root)),
  );

  // Verbatim request: the answer must CONTAIN the file's bytes. Measured
  // live: "Read package.json verbatim" returned a package summary — a
  // grounded paraphrase is still not the file the user asked to see.
  if (verbatim && files.length > 0) {
    const complete = files.every((file) => answer.includes(file.content.trim()));
    if (complete) return { checked: true, verified: true, content: answer };
    const raw = files
      .map((file) => (files.length === 1
        ? file.content
        : `--- ${file.path} (${file.content.length} bytes) ---\n${file.content}`))
      .join("\n");
    return {
      checked: true,
      verified: true,
      replaced: true,
      content: raw.length > 40_000 ? `${raw.slice(0, 40_000)}\n… (truncated)` : raw,
      reason: `${files.map((f) => f.path).join(", ")} was summarized instead of returned verbatim`,
    };
  }

  const failures: Array<{ path: string; claim: string }> = [];
  for (const file of files) {
    for (const claim of unverifiedClaims(answer, file.content)) {
      failures.push({ path: file.path, claim });
    }
  }
  if (failures.length === 0) return { checked: true, verified: true, content: answer };

  const lines = [
    "The answer could not be verified against the file, so it was replaced with the actual contents:",
  ];
  // The rejected text is NOT repeated — echoing invented content would put
  // it back in front of the user.
  const paths = [...new Set(failures.map((failure) => failure.path))];
  lines.push(
    `- ${paths.join(", ")}: ${failures.length} quoted passage` +
      `${failures.length === 1 ? " is" : "s are"} not in the file`,
  );
  for (const file of files) {
    lines.push("", `--- ${file.path} (read via project.read_file) ---`, bounded(file.content));
  }

  return {
    checked: true,
    verified: false,
    content: lines.join("\n"),
    reason: `${failures.length} unverified quote${failures.length === 1 ? "" : "s"}`,
  };
}
