/**
 * Brain V1 RC integration — Studio planner + evidence block.
 *
 * Slice 5 built getNextTasksWithPlan() and Slice 6 built claim
 * verification, but neither reached a live surface. This module assembles
 * both into one prompt block for the Studio messages route:
 *   - next actionable tasks (ActionPlanner order, parked listed separately
 *     and never as active),
 *   - release-state evidence with built/merged/deployed kept distinct,
 *     so status answers can be checked against the record instead of
 *     conflating states.
 *
 * Gated OFF by default (LITT_BRAIN_V1_STUDIO_BLOCK=1) and fail-soft:
 * brain_tasks does not exist until its migration is applied, so any
 * store error yields null and the turn proceeds exactly as before.
 * The messages route dynamic-imports this module only when the gate is
 * on, so the default path carries zero new behavior.
 */

import { getAdminSupabase } from "@/lib/supabase-admin";
import type {
  ClaimState,
  EvidenceRecord,
} from "@/lib/litt-intelligence/claim-verification";
import { verifyText } from "@/lib/litt-intelligence/claim-verification";
import type { BrainTasksClient } from "./brain-tasks";
import { getNextTasksWithPlan, type NextTasksResult } from "./task-planner";

export function studioBrainBlockEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.LITT_BRAIN_V1_STUDIO_BLOCK === "1";
}

/**
 * Derive a conservative EvidenceRecord from a release_state knowledge
 * record (the indexer's content shape). "Deployed commit: X" proves
 * deployed; a bare current-commit record proves only built; anything
 * else proves nothing. Never upgrades a state the record does not state.
 */
export function evidenceFromReleaseState(input: {
  subject: string;
  content: string;
  source: string;
  observedAt: string;
}): EvidenceRecord {
  let provenState: ClaimState | null = null;
  let healthCommit: string | undefined;
  const deployed = input.content.match(/Deployed commit:\s*([0-9a-f]{7,40})/i);
  const current = input.content.match(/Current commit:\s*([0-9a-f]{7,40})/i);
  const sameCommit = deployed && current
    ? deployed[1].toLowerCase().startsWith(current[1].toLowerCase())
      || current[1].toLowerCase().startsWith(deployed[1].toLowerCase())
    : false;
  if (deployed && (!current || sameCommit)) {
    provenState = "deployed";
    healthCommit = deployed[1];
  } else if (current) {
    // A newer current commit with only an older deployed commit proves
    // the latest change is built, not deployed.
    if (deployed) healthCommit = deployed[1];
    provenState = "built";
  }
  return {
    subject: input.subject,
    provenState,
    mergeCommit: current?.[1],
    healthCommit,
    source: input.source,
    observedAt: input.observedAt,
  };
}

/**
 * Check assistant final text against evidence records. Used by the
 * finalize-site wiring in both messages-route lanes via
 * final-claim-check.ts. Returns only contradicted/unverified verdicts
 * worth surfacing.
 */
export function checkStatusClaims(
  text: string,
  evidence: readonly EvidenceRecord[],
) {
  const subjects = evidence.map((e) => e.subject);
  return verifyText(text, subjects, evidence).filter((v) => v.kind !== "supported");
}

export function formatStudioBrainBlock(
  next: NextTasksResult,
  evidence: readonly EvidenceRecord[],
): string {
  const lines: string[] = [
    "BRAIN V1 — CROSS-SESSION TASKS AND EVIDENCE (record, not guesswork):",
  ];
  if (next.tasks.length > 0) {
    lines.push("Next actionable tasks, in priority order:");
    for (const task of next.tasks) {
      const blocked = task.blockedOn ? ` (blocked on: ${task.blockedOn})` : "";
      const step = task.nextStep ? ` — next step: ${task.nextStep}` : "";
      lines.push(`- [${task.status}] ${task.title}${blocked}${step}`);
    }
    lines.push(
      `Plan state: planned, not executed (${next.completion.pendingSteps} step(s) pending, verified: ${next.completion.verified}). Never report planned work as done.`,
    );
  } else {
    lines.push("No actionable tasks recorded.");
  }
  if (next.parked.length > 0) {
    lines.push(
      `Parked (never present as active or next): ${next.parked.map((t) => t.title).join("; ")}`,
    );
  }
  for (const record of evidence) {
    lines.push(
      record.provenState
        ? `Evidence: ${record.subject} is ${record.provenState} per ${record.source} (${record.observedAt}). Built, merged, deployed, and live-proven are different states — claim only the proven one.`
        : `Evidence: no record proves a state for ${record.subject}; treat status claims about it as unverified.`,
    );
  }
  return lines.join("\n");
}

export interface StudioBrainBlockDeps {
  client?: BrainTasksClient;
  evidence?: readonly EvidenceRecord[];
  env?: Record<string, string | undefined>;
}

/**
 * Build the block for one Studio turn, or null when gated off or the
 * task store is unavailable (unapplied migration included). Never throws.
 */
export async function getStudioBrainBlock(
  ownerId: string,
  projectId: string,
  deps: StudioBrainBlockDeps = {},
): Promise<string | null> {
  if (!studioBrainBlockEnabled(deps.env)) return null;
  if (!ownerId || !projectId) return null;
  try {
    const client =
      deps.client ?? (getAdminSupabase() as unknown as BrainTasksClient);
    const next = await getNextTasksWithPlan(ownerId, projectId, { client });
    return formatStudioBrainBlock(next, deps.evidence ?? []);
  } catch {
    return null;
  }
}
