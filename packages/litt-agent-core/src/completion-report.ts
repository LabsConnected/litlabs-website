/**
 * Evidence-backed completion reporting.
 *
 * A completion claim is only as good as the evidence behind it. The model's
 * prose can say "done", but the operator needs to see WHAT was verified:
 * which tool runs actually succeeded, which failed, and whether the runtime
 * verification gate proved the mission at all.
 *
 * This module builds that report from RUNTIME TRUTH — the loop's tool-call
 * ledger and the canonical mission steps — never from model text. It is
 * deliberately conservative:
 *   - a "complete" report requires at least one successful tool result
 *   - a run with only failures reports NOT verified, with the failures shown
 *   - a run with no tool calls reports that no evidence was collected, even
 *     if a caller asks for a verified report
 */

import type { Mission } from "./missions/mission-entities.js";

/** Minimal structural view of a recorded tool call (no agent-loop import). */
export interface EvidenceToolCall {
  toolId: string;
  result: {
    success: boolean;
    message: string;
  };
}

export interface EvidenceCompletionInput {
  /** Runtime verification outcome, if a gate ran. */
  verified: boolean;
  /** Loop termination ("complete", "verification_failed", "max_rounds", ...). */
  termination?: string;
  /** Every tool call the loop executed, in order. */
  toolCalls: EvidenceToolCall[];
  /** Canonical mission (for step-level counts), when available. */
  mission?: Mission | null;
  /** Total mission duration in milliseconds. */
  durationMs?: number;
  /** Max tool-result lines listed in the report (default 8). */
  maxLines?: number;
}

function truncate(text: string, max = 140): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * Build the human-readable, evidence-backed completion report.
 *
 * Truth rules:
 *   - Success is claimed ONLY when the runtime verified the run AND at least
 *     one tool call succeeded.
 *   - Every claim names its evidence (tool id + result summary).
 *   - Failures are listed, not hidden.
 */
export function formatEvidenceBackedCompletion(input: EvidenceCompletionInput): string {
  const maxLines = input.maxLines ?? 8;
  const succeeded = input.toolCalls.filter((tc) => tc.result.success);
  const failed = input.toolCalls.filter((tc) => !tc.result.success);
  const total = input.toolCalls.length;
  const duration = typeof input.durationMs === "number"
    ? ` · ${(input.durationMs / 1000).toFixed(1)}s`
    : "";

  const lines: string[] = [];

  const hasEvidence = succeeded.length > 0;
  const proven = input.verified && hasEvidence;

  if (proven) {
    lines.push(`Verified by ${succeeded.length} successful tool result(s)${duration}.`);
  } else if (!hasEvidence) {
    lines.push(
      `NOT verified — no successful tool evidence was collected${total > 0 ? ` (${total} call(s) ran, all failed)` : ""}${duration}.`,
    );
  } else {
    lines.push(
      `NOT verified — ${succeeded.length} of ${total} tool call(s) succeeded, but runtime verification did not prove the work${duration}.`,
    );
  }

  if (input.termination && input.termination !== "complete") {
    lines.push(`Loop termination: ${input.termination}.`);
  }

  // Step-level truth — only steps the runtime actually passed count.
  if (input.mission && input.mission.steps.length > 0) {
    const passed = input.mission.steps.filter((s) => s.status === "passed").length;
    lines.push(`Mission steps: ${passed}/${input.mission.steps.length} passed.`);
  }

  if (succeeded.length > 0) {
    lines.push("", "Evidence:");
    for (const tc of succeeded.slice(0, maxLines)) {
      lines.push(`  ✓ ${tc.toolId}${tc.result.message ? ` — ${truncate(tc.result.message)}` : ""}`);
    }
    if (succeeded.length > maxLines) {
      lines.push(`  … +${succeeded.length - maxLines} more successful call(s)`);
    }
  }

  if (failed.length > 0) {
    lines.push("", "Failed:");
    for (const tc of failed.slice(0, maxLines)) {
      lines.push(`  ✗ ${tc.toolId} — ${truncate(tc.result.message) || "no message"}`);
    }
    if (failed.length > maxLines) {
      lines.push(`  … +${failed.length - maxLines} more failed call(s)`);
    }
  }

  return lines.join("\n");
}
