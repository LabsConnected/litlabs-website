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
 */

import * as fs from "node:fs";
import type { ExecutionRequest } from "@litt/agent-core";
import { resolveSandboxedPath } from "@litt/agent-core";
import { diffLines, toHunks, type HunkEntry } from "./text-diff.js";

/** Hard cap on how much file content this preview will ever diff/read. */
const MAX_PREVIEW_CHARS = 100_000;

export interface ApprovalPreview {
  kind: "create" | "modify";
  /** Relative path as proposed (what the approval card names). */
  path: string;
  hunks: HunkEntry[];
  /** True when the content fed to the diff was cut short for size. */
  truncated: boolean;
}

/**
 * Build a preview for an ExecutionRequest, or null when there is nothing
 * to preview (not a write, missing args, unsafe path, or unreadable
 * existing file). Never throws — a failure here must never interfere
 * with the approval flow itself.
 */
export function buildApprovalPreview(request: ExecutionRequest): ApprovalPreview | null {
  try {
    if (request.toolId !== "project.write_file") return null;
    const relPath = request.inputs.path;
    const content = request.inputs.content;
    if (typeof relPath !== "string" || !relPath || typeof content !== "string") return null;

    const resolved = resolveSandboxedPath(request.cwd, relPath);
    if (!resolved.ok) return null;

    let truncated = false;
    let newContent = content;
    if (newContent.length > MAX_PREVIEW_CHARS) {
      newContent = newContent.slice(0, MAX_PREVIEW_CHARS);
      truncated = true;
    }

    let oldContent: string | null = null;
    try {
      if (fs.existsSync(resolved.resolvedPath) && fs.statSync(resolved.resolvedPath).isFile()) {
        oldContent = fs.readFileSync(resolved.resolvedPath, "utf8");
        if (oldContent.length > MAX_PREVIEW_CHARS) {
          oldContent = oldContent.slice(0, MAX_PREVIEW_CHARS);
          truncated = true;
        }
      }
    } catch {
      oldContent = null; // unreadable existing file — treat as a fresh create preview
    }

    if (oldContent === null) {
      const addLines = newContent.split("\n").map((text) => ({ type: "add" as const, text }));
      return { kind: "create", path: relPath, hunks: addLines, truncated };
    }

    const hunks = toHunks(diffLines(oldContent, newContent));
    return { kind: "modify", path: relPath, hunks, truncated };
  } catch {
    return null;
  }
}
