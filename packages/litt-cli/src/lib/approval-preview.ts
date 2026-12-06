/**
 * approval-preview — what the ApprovalUX card shows BEFORE a mutation is
 * approved: the exact target path, whether it's a new file or a
 * modification, and the content/diff itself.
 *
 * Presentational only. Uses the SAME path-safety boundary the real
 * project.write_file tool handler uses (resolveSandboxedPath) purely to
 * decide what to preview — it never grants or blocks anything. The
 * actual authorization decision (ApprovalBridge.decide, the gateway's
 * verifyApproval) is completely unchanged by this file; an unsafe or
 * unreadable path here just means no preview is shown, not that the
 * request is treated any differently.
 *
 * Two integrity rules this file exists to uphold (security review,
 * 2026-12-06):
 *   1. What is shown must never look safer/smaller than what the real
 *      write would do. Any content this preview can't fully account for
 *      is reported as missing, never silently dropped into what looks
 *      like an unchanged region.
 *   2. Proposed content is attacker-reachable (it's whatever the model
 *      decided to write) and is rendered directly inside the approval
 *      UI — the one surface a human is relying on to make a security
 *      decision. Control characters that could draw outside the card,
 *      hide text, or spoof its content are neutralized before display.
 */

import * as fs from "node:fs";
import type { ExecutionRequest } from "@litt/agent-core";
import { resolveSandboxedPath } from "@litt/agent-core";
import { diffLines, toHunks, type HunkEntry } from "./text-diff.js";

/** Files larger than this are never read for a preview — avoids loading
 *  an arbitrarily large file into memory just to decide what to show. */
const MAX_READ_BYTES = 2_000_000;
/** Hard cap on total hunk entries kept, even after prefix/suffix trimming —
 *  protects memory/render time against a change that is itself huge. */
const MAX_HUNK_ENTRIES = 2000;
/** Hard cap on the LCS diff's cell count (line(old) × line(new)) — above
 *  this, diffLines' O(n*m) table is skipped in favor of a crude but
 *  still-ACCURATE all-del/all-add fallback for the differing region. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * Replace C0/C1 control characters (other than the newline used as the
 * line separator), DEL, and bidi/zero-width characters with a visible
 * `\xNN` escape. Applied to all file content and the display path before
 * either ever reaches the approval UI — proposed content is effectively
 * untrusted input rendered into a security-decision surface.
 */
function sanitizeForTerminal(s: string): string {
  const normalized = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.replace(
    /[\x00-\x09\x0B-\x1F\x7F-\x9F​-‏‪-‮⁦-⁩﻿]/g,
    (ch) => `\\x${ch.codePointAt(0)!.toString(16).padStart(2, "0")}`,
  );
}

export interface ApprovalPreview {
  kind: "create" | "modify";
  /** Relative path as proposed (sanitized for display). */
  path: string;
  hunks: HunkEntry[];
  /** True when some part of the proposed change could not be shown. */
  truncated: boolean;
  /** Set instead of a diff when the existing file is too large to read
   *  safely for a preview — the approval still names the path/action,
   *  it just has no content preview to show. */
  unavailableReason?: string;
}

/** Length of the common leading run between `a` and `b`, extended
 *  backward to the nearest preceding newline so trimming never splits
 *  a line — only WHOLE unchanged lines are ever dropped from display. */
function commonPrefixLines(a: string, b: string): number {
  let i = 0;
  const max = Math.min(a.length, b.length);
  while (i < max && a[i] === b[i]) i++;
  const lastNewline = a.lastIndexOf("\n", i - 1);
  return lastNewline === -1 ? 0 : lastNewline + 1;
}

/** Length of the common trailing run between `a` and `b` (not overlapping
 *  `prefixLen` on either side), shrunk forward to the nearest following
 *  newline so trimming never splits a line. If the raw character match
 *  never reaches a newline (it's entirely inside the final, unterminated
 *  line — e.g. two different last lines that happen to share a tail
 *  substring like "_TAIL"), there is no whole-line boundary inside the
 *  match at all, so the safe answer is 0: fail closed to NOT trimming,
 *  never trim a partial line as if it were a common whole line. */
function commonSuffixLines(a: string, b: string, prefixLen: number): number {
  let i = 0;
  const maxA = a.length - prefixLen;
  const maxB = b.length - prefixLen;
  const max = Math.min(maxA, maxB);
  while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  const boundary = a.length - i;
  // The match reaches back to (or past) where the prefix trim already
  // ended — nothing but matched content lies between them, so this
  // boundary is already valid (it's the prefix's own line boundary, or
  // the whole remainder is one total match) without needing a newline
  // search of its own.
  if (boundary <= prefixLen) return i;
  const nextNewline = a.indexOf("\n", boundary);
  if (nextNewline === -1) return 0;
  return a.length - (nextNewline + 1);
}

/** Number of WHOLE lines in `s`, where `s` is known to consist only of
 *  complete lines (as produced by the prefix/suffix trims above): each
 *  "\n" terminates one line, and a non-empty remainder with no trailing
 *  "\n" is one more. Deliberately NOT `s.split("\n").length`, which
 *  counts a trailing empty segment after a final "\n" as an extra line. */
function countLines(s: string): number {
  if (s.length === 0) return 0;
  const newlines = (s.match(/\n/g) ?? []).length;
  return s.endsWith("\n") ? newlines : newlines + 1;
}

function capHunks(hunks: HunkEntry[]): { hunks: HunkEntry[]; truncated: boolean } {
  if (hunks.length <= MAX_HUNK_ENTRIES) return { hunks, truncated: false };
  const kept = hunks.slice(0, MAX_HUNK_ENTRIES);
  const omitted = hunks.length - MAX_HUNK_ENTRIES;
  kept.push({ type: "skip", count: omitted });
  return { hunks: kept, truncated: true };
}

/**
 * Diff the (already prefix/suffix-trimmed) middle region. Falls back to
 * a crude but ACCURATE all-del/all-add representation when the region is
 * too large for the O(n*m) LCS table — never a partial/misleading diff.
 */
function diffMiddle(oldMiddle: string, newMiddle: string): { hunks: HunkEntry[]; truncated: boolean } {
  const nLines = countLines(oldMiddle);
  const mLines = countLines(newMiddle);
  if (nLines * mLines > MAX_DIFF_CELLS) {
    const hunks: HunkEntry[] = [
      ...(oldMiddle.length ? oldMiddle.split("\n").map((text) => ({ type: "del" as const, text })) : []),
      ...(newMiddle.length ? newMiddle.split("\n").map((text) => ({ type: "add" as const, text })) : []),
    ];
    const capped = capHunks(hunks);
    return { hunks: capped.hunks, truncated: true };
  }
  const capped = capHunks(toHunks(diffLines(oldMiddle, newMiddle)));
  return capped;
}

/**
 * Build a preview for an ExecutionRequest, or null when there is nothing
 * to preview (not a write, missing args, or an unsafe path). Never
 * throws — a failure here must never interfere with the approval flow
 * itself.
 */
export function buildApprovalPreview(request: ExecutionRequest): ApprovalPreview | null {
  try {
    if (request.toolId !== "project.write_file") return null;
    const relPath = request.inputs.path;
    const rawContent = request.inputs.content;
    if (typeof relPath !== "string" || !relPath || typeof rawContent !== "string") return null;

    const resolved = resolveSandboxedPath(request.cwd, relPath);
    if (!resolved.ok) return null;

    const displayPath = sanitizeForTerminal(relPath);
    const newContent = sanitizeForTerminal(rawContent);

    let existingSize: number | null = null;
    try {
      const stat = fs.statSync(resolved.resolvedPath);
      if (stat.isFile()) existingSize = stat.size;
    } catch {
      existingSize = null; // does not exist (or unreadable) — a create preview
    }

    if (existingSize === null) {
      const capped = capHunks(newContent.split("\n").map((text) => ({ type: "add" as const, text })));
      return { kind: "create", path: displayPath, hunks: capped.hunks, truncated: capped.truncated };
    }

    if (existingSize > MAX_READ_BYTES) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: `existing file is ${existingSize.toLocaleString()} bytes — too large to preview safely`,
      };
    }

    let oldContent: string;
    try {
      oldContent = sanitizeForTerminal(fs.readFileSync(resolved.resolvedPath, "utf8"));
    } catch (err) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: `could not read the existing file: ${(err as Error).message}`,
      };
    }

    // Trim only WHOLE, byte-identical leading/trailing lines — anything
    // inside this trimmed region is genuinely unchanged, so dropping it
    // from display can never misrepresent what the write will do. This
    // runs on the FULL (untruncated) content, so a change anywhere in an
    // arbitrarily large file is never hidden behind a size cap applied
    // to the wrong end of the string.
    const prefixLen = commonPrefixLines(oldContent, newContent);
    const suffixLen = commonSuffixLines(oldContent, newContent, prefixLen);
    const oldMiddle = oldContent.slice(prefixLen, oldContent.length - suffixLen);
    const newMiddle = newContent.slice(prefixLen, newContent.length - suffixLen);

    if (oldMiddle.length === 0 && newMiddle.length === 0) {
      // Fully identical content — an honest empty diff, not a truncation
      // artifact (we trimmed byte-identical lines, nothing was cut off).
      return { kind: "modify", path: displayPath, hunks: [], truncated: false };
    }

    const { hunks: middleHunks, truncated: middleTruncated } = diffMiddle(oldMiddle, newMiddle);
    const prefixLineCount = countLines(oldContent.slice(0, prefixLen));
    const suffixLineCount = countLines(oldContent.slice(oldContent.length - suffixLen));
    const hunks: HunkEntry[] = [
      ...(prefixLineCount > 0 ? [{ type: "skip" as const, count: prefixLineCount }] : []),
      ...middleHunks,
      ...(suffixLineCount > 0 ? [{ type: "skip" as const, count: suffixLineCount }] : []),
    ];
    return { kind: "modify", path: displayPath, hunks, truncated: middleTruncated };
  } catch {
    return null;
  }
}
