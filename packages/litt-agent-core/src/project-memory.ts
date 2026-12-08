/**
 * PROJECT MEMORY — repository conventions carried into every run.
 *
 * Every professional assistant lets a repository state its own rules
 * (AGENTS.md / CLAUDE.md). LiTT had no such loader: conventions had to be
 * re-stated in each prompt or re-derived from tool output.
 *
 * This reads ONE file, bounded, from the project root and appends it to
 * the system prompt. It never walks parents (a workspace's own file wins,
 * an unrelated parent's does not leak in), never executes anything, and
 * never fails a run — a missing or unreadable file simply yields null.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** First match wins. AGENTS.md is the cross-agent convention. */
const MEMORY_FILES = ["AGENTS.md", "LITT.md"] as const;

export const PROJECT_MEMORY_MAX_CHARS = 4000;

export interface ProjectMemory {
  file: string;
  text: string;
  truncated: boolean;
}

/**
 * Load the project's memory file, or null when there is none.
 *
 * `maxChars` bounds what reaches the prompt. Truncation is explicit in the
 * returned text so neither the model nor the user is misled about having
 * seen the whole file.
 */
export function loadProjectMemory(
  cwd: string | null | undefined,
  options: { maxChars?: number } = {},
): ProjectMemory | null {
  if (!cwd) return null;
  const maxChars = options.maxChars ?? PROJECT_MEMORY_MAX_CHARS;
  for (const file of MEMORY_FILES) {
    const full = path.join(cwd, file);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size === 0) continue;
      const raw = fs.readFileSync(full, "utf8");
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.length <= maxChars) {
        return { file, text: trimmed, truncated: false };
      }
      return {
        file,
        text: `${trimmed.slice(0, maxChars)}\n…[truncated at ${maxChars} chars — read ${file} for the rest]`,
        truncated: true,
      };
    } catch {
      // Missing/unreadable — try the next candidate.
    }
  }
  return null;
}

/** Render the memory block appended to the system prompt. */
export function formatProjectMemory(memory: ProjectMemory | null): string {
  if (!memory) return "";
  return (
    `\n\nProject memory (${memory.file}) — repository conventions, follow these unless the user says otherwise:\n` +
    memory.text
  );
}
