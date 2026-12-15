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
 * Integrity rules this file exists to uphold (security review,
 * 2026-12-06, two rounds):
 *   1. What is shown must never look safer/smaller than what the real
 *      write would do. Any content this preview can't fully account for
 *      is reported as missing/omitted, never silently dropped into what
 *      looks like an unchanged region.
 *   2. The diff itself is computed on RAW content, identically to what
 *      the real write will do. Sanitization for display happens ONLY on
 *      each hunk's rendered text, AFTER the diff/trim decisions are
 *      made — never before, so a lossy transform (e.g. normalizing CR)
 *      can never make two byte-different inputs look identical to the
 *      comparison itself.
 *   3. Proposed content is attacker-reachable (it's whatever the model
 *      decided to write) and is rendered directly inside the approval
 *      UI — the one surface a human relies on to make a security
 *      decision. Control characters that could draw outside the card,
 *      hide text, or spoof its content are neutralized before display,
 *      but never silently rewritten into a DIFFERENT real character
 *      (e.g. CR is shown as `\x0d`, not folded into `\n`).
 */

import * as fs from "node:fs";
import type { ExecutionRequest } from "@litt/agent-core";
import { resolveSandboxedPath } from "@litt/agent-core";
import { diffLineArrays, toHunks, type HunkEntry } from "./text-diff.js";

/** Files/content larger than this are never read or diffed for a
 *  preview — avoids loading an arbitrarily large string into memory
 *  just to decide what to show. Applies to BOTH the existing file on
 *  disk and the proposed new content. */
const MAX_CONTENT_BYTES = 2_000_000;
/** Hard cap on total hunk entries kept in the general (LCS) diff path. */
const MAX_HUNK_ENTRIES = 2000;
/** In the crude del/add fallback (quadratic cap exceeded), each SIDE
 *  gets its own budget, so a large deletion can never crowd out
 *  showing that something was also added, or vice versa. */
const MAX_FALLBACK_LINES_PER_SIDE = 1000;
/** Hard cap on the LCS diff's cell count (line(old) × line(new)) —
 *  above this, diffLines' O(n*m) table is skipped in favor of the
 *  crude-but-accurate del/add fallback. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * Replace C0/C1 control characters, DEL, and bidi/zero-width characters
 * with a visible `\xNN` escape. Applied ONLY to text already decided
 * for display (never to content used for comparison/diffing) — a
 * control character is shown as itself, never folded into a different
 * real character (CR renders as `\x0d`, it is not treated as a
 * newline). Deliberately includes `\n` (\x0A) too, with no exemption:
 * a hunk's `text` is always a single already-split line and can never
 * legitimately contain one, but the PATH is a single string that is
 * never split — an embedded newline there would otherwise inject an
 * extra, unaccounted-for line into the approval card.
 */
function sanitizeForTerminal(s: string): string {
  return s.replace(
    /[\x00-\x1F\x7F-\x9F​-‏‪-‮⁦-⁩﻿]/g,
    (ch) => `\\x${ch.codePointAt(0)!.toString(16).padStart(2, "0")}`,
  );
}

function sanitizeHunk(h: HunkEntry): HunkEntry {
  return h.type === "skip" || h.type === "omitted" ? h : { type: h.type, text: sanitizeForTerminal(h.text) };
}

export interface ApprovalPreview {
  kind: "create" | "modify";
  /** Relative path as proposed (sanitized for display). */
  path: string;
  hunks: HunkEntry[];
  /** True when some part of the proposed change could not be shown. */
  truncated: boolean;
  /** Set instead of a diff when either side is too large to read/diff
   *  safely — the approval still names the path/action, it just has no
   *  content preview to show. */
  unavailableReason?: string;
}

/** Number of leading array elements `a` and `b` have in common, by
 *  whole-element (whole-line) equality. Operating on arrays rather than
 *  character offsets means there is no "did this land on a line
 *  boundary" question to get wrong — every unit compared already IS a
 *  whole line. */
function commonPrefixCount(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  const max = Math.min(a.length, b.length);
  while (i < max && a[i] === b[i]) i++;
  return i;
}

/** Number of trailing array elements `a` and `b` have in common, not
 *  overlapping the already-trimmed `prefixCount` on either side. */
function commonSuffixCount(a: readonly string[], b: readonly string[], prefixCount: number): number {
  let i = 0;
  const maxA = a.length - prefixCount;
  const maxB = b.length - prefixCount;
  const max = Math.min(maxA, maxB);
  while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * Cap the general (LCS) diff's hunk list. del and add entries are
 * budgeted INDEPENDENTLY (same principle as capSide below) so a diff
 * dominated by deletions can never crowd out showing that something
 * was also added, or vice versa — a flat front-truncation could do
 * exactly that if, say, the first 2000 entries were all "del". ctx/skip
 * markers pass through unbudgeted (toHunks already bounds how many of
 * those can exist, via its own context window). Relative order is
 * preserved for every KEPT entry; the two omitted-count markers (one
 * per side, when needed) are appended at the end.
 */
function capGeneralHunks(hunks: HunkEntry[]): { hunks: HunkEntry[]; truncated: boolean } {
  if (hunks.length <= MAX_HUNK_ENTRIES) return { hunks, truncated: false };
  const perSideBudget = Math.floor(MAX_HUNK_ENTRIES / 2);
  const kept: HunkEntry[] = [];
  let delKept = 0;
  let addKept = 0;
  let delOmitted = 0;
  let addOmitted = 0;
  for (const h of hunks) {
    if (h.type === "del") {
      if (delKept < perSideBudget) { kept.push(h); delKept++; } else { delOmitted++; }
    } else if (h.type === "add") {
      if (addKept < perSideBudget) { kept.push(h); addKept++; } else { addOmitted++; }
    } else {
      kept.push(h);
    }
  }
  if (delOmitted > 0) kept.push({ type: "omitted", count: delOmitted });
  if (addOmitted > 0) kept.push({ type: "omitted", count: addOmitted });
  return { hunks: kept, truncated: delOmitted > 0 || addOmitted > 0 };
}

/** Cap one side (all-del or all-add) of the crude fallback independently,
 *  so capping deletions can never consume the budget that additions
 *  needed too (and vice versa) — each side is represented up to its own
 *  limit regardless of how large the other side is. */
function capSide(lines: readonly string[], type: "del" | "add"): { entries: HunkEntry[]; truncated: boolean } {
  if (lines.length <= MAX_FALLBACK_LINES_PER_SIDE) {
    return { entries: lines.map((text) => ({ type, text })), truncated: false };
  }
  const kept: HunkEntry[] = lines.slice(0, MAX_FALLBACK_LINES_PER_SIDE).map((text) => ({ type, text }));
  kept.push({ type: "omitted", count: lines.length - MAX_FALLBACK_LINES_PER_SIDE });
  return { entries: kept, truncated: true };
}

/**
 * Diff the (already prefix/suffix-trimmed) middle lines. Falls back to
 * a crude but ACCURATE all-del/all-add representation — each side
 * budgeted independently — when the region is too large for the O(n*m)
 * LCS table; never a partial/misleading diff.
 */
function diffMiddle(oldMiddle: readonly string[], newMiddle: readonly string[]): { hunks: HunkEntry[]; truncated: boolean } {
  if (oldMiddle.length * newMiddle.length > MAX_DIFF_CELLS) {
    const del = capSide(oldMiddle, "del");
    const add = capSide(newMiddle, "add");
    return { hunks: [...del.entries, ...add.entries], truncated: del.truncated || add.truncated };
  }
  return capGeneralHunks(toHunks(diffLineArrays(oldMiddle, newMiddle)));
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

    if (rawContent.length > MAX_CONTENT_BYTES) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: `proposed content is ${rawContent.length.toLocaleString()} bytes — too large to preview safely`,
      };
    }

    let existingSize: number | null = null;
    try {
      const stat = fs.statSync(resolved.resolvedPath);
      if (stat.isFile()) existingSize = stat.size;
    } catch {
      existingSize = null; // does not exist (or unreadable) — a create preview
    }

    if (existingSize === null) {
      const lines = rawContent.split("\n");
      const { entries, truncated } = capSide(lines, "add");
      return { kind: "create", path: displayPath, hunks: entries.map(sanitizeHunk), truncated };
    }

    if (existingSize > MAX_CONTENT_BYTES) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: `existing file is ${existingSize.toLocaleString()} bytes — too large to preview safely`,
      };
    }

    let oldBuffer: Buffer;
    try {
      oldBuffer = fs.readFileSync(resolved.resolvedPath);
    } catch (err) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: `could not read the existing file: ${(err as Error).message}`,
      };
    }

    // Decoding bytes to a JS string as UTF-8 is LOSSY for anything that
    // isn't valid UTF-8 (invalid sequences become U+FFFD) — two
    // genuinely different byte strings can decode to the identical JS
    // string, which would make the comparison below, and the whole
    // diff, silently describe the wrong old content. Round-trip the
    // decode and refuse to diff (but still name the path/action) if it
    // doesn't come back byte-identical.
    const oldContentRaw = oldBuffer.toString("utf8");
    if (!Buffer.from(oldContentRaw, "utf8").equals(oldBuffer)) {
      return {
        kind: "modify",
        path: displayPath,
        hunks: [],
        truncated: true,
        unavailableReason: "existing file is not valid UTF-8 — its real content cannot be shown, and the write will overwrite it as given",
      };
    }

    // Byte-exact comparison on the RAW content, before any line
    // splitting or sanitization — "identical" means identical, not
    // "identical after a lossy display transform was applied to both".
    if (oldContentRaw === rawContent) {
      return { kind: "modify", path: displayPath, hunks: [], truncated: false };
    }

    // Trim only WHOLE, identical leading/trailing LINES — comparing
    // whole array elements means there is no byte-offset/newline-
    // alignment arithmetic to get wrong. Anything inside the trimmed
    // region is genuinely unchanged (exact line equality), so dropping
    // it from display can never misrepresent what the write will do.
    // This runs on the FULL (untruncated) raw content, so a change
    // anywhere in an arbitrarily large file is never hidden behind a
    // size cap applied to the wrong end of the string.
    const oldLines = oldContentRaw.split("\n");
    const newLines = rawContent.split("\n");
    const prefixCount = commonPrefixCount(oldLines, newLines);
    const suffixCount = commonSuffixCount(oldLines, newLines, prefixCount);
    const oldMiddle = oldLines.slice(prefixCount, oldLines.length - suffixCount);
    const newMiddle = newLines.slice(prefixCount, newLines.length - suffixCount);

    const { hunks: middleHunks, truncated } = diffMiddle(oldMiddle, newMiddle);
    const hunks: HunkEntry[] = [
      ...(prefixCount > 0 ? [{ type: "skip" as const, count: prefixCount }] : []),
      ...middleHunks,
      ...(suffixCount > 0 ? [{ type: "skip" as const, count: suffixCount }] : []),
    ];
    return { kind: "modify", path: displayPath, hunks: hunks.map(sanitizeHunk), truncated };
  } catch {
    return null;
  }
}
