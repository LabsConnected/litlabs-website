/**
 * Brain V1 — final-text claim verification (Slice 6 wiring).
 *
 * The chat messages route finalizes assistant text in two lanes (V1 and
 * V2). Both now call `applyFinalClaimCheck` before the response is
 * persisted and sent as `done`. When stored release-state evidence
 * contradicts a status claim (or cannot prove it), a short evidence-check
 * note is appended to the final text. Pure prose with no status claim is
 * never changed.
 *
 * Fail-soft: evidence loading returns [] on any error (missing table,
 * env, network), and an empty evidence list changes nothing. The check is
 * idempotent — verdict text already present is not appended twice.
 */

import type { ClaimVerdict, EvidenceRecord } from "@/lib/litt-intelligence/claim-verification";
import { checkStatusClaims, evidenceFromReleaseState } from "./studio-brain-block";

export interface FinalClaimCheckResult {
  text: string;
  /** The suffix appended, or null when the text is unchanged. */
  appended: string | null;
  verdicts: ClaimVerdict[];
}

/**
 * Append plain corrections for contradicted/unverified status claims.
 * Supported claims, ordinary prose, and empty evidence leave text intact.
 */
export function applyFinalClaimCheck(
  text: string,
  evidence: readonly EvidenceRecord[],
): FinalClaimCheckResult {
  if (!text || !text.trim() || evidence.length === 0) {
    return { text, appended: null, verdicts: [] };
  }
  const verdicts = checkStatusClaims(text, evidence);
  if (verdicts.length === 0) return { text, appended: null, verdicts };

  const seen = new Set<string>();
  const lines: string[] = [];
  for (const verdict of verdicts) {
    const key = `${verdict.claim.subject.toLowerCase()}|${verdict.claim.claimedState}|${verdict.message.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (text.includes(verdict.message)) continue;
    lines.push(`- ${verdict.message}`);
    if (lines.length >= 4) break;
  }
  if (lines.length === 0) return { text, appended: null, verdicts };

  const appended = `\n\nEvidence check (stored records):\n${lines.join("\n")}`;
  return { text: `${text}${appended}`, appended, verdicts };
}

/**
 * Load conservative evidence records from the project's `release_state`
 * knowledge rows. Returns [] when the store is unavailable — the caller
 * then leaves the final text unchanged.
 */
export async function loadFinalClaimEvidence(
  ownerId: string,
  projectId: string,
  subject: string,
): Promise<EvidenceRecord[]> {
  if (!ownerId || !projectId || !subject.trim()) return [];
  try {
    const { KnowledgeService } = await import("@/lib/litt-intelligence/knowledge-service");
    const records = await new KnowledgeService().search(ownerId, projectId, { limit: 20 });
    return records
      .filter((record) => record.category === "release_state")
      .map((record) =>
        evidenceFromReleaseState({
          subject,
          content: record.content,
          source: record.sourceReference,
          observedAt: record.updatedAt,
        }),
      );
  } catch {
    return [];
  }
}
