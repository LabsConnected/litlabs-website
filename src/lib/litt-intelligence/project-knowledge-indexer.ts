/**
 * Brain V1 Slice 2 — project-knowledge auto-indexer.
 *
 * Writes structured, source-attributed `project_knowledge` records from
 * resolved repository facts (current commit/branch, deploy state, known
 * open items), reusing KnowledgeService's existing store()/search() and its
 * conflict-detection/supersede logic rather than rebuilding it — per
 * "avoid unnecessary refactoring," this is additive, not a KnowledgeService
 * rewrite.
 *
 * Deliberately NOT built here: the actual filesystem/doc-parsing walk
 * ("repo docs, release ledger, acceptance checklist") and the CI/release
 * -pipeline hook that would call this automatically on merge/deploy. Both
 * need live infrastructure (a real deploy pipeline, a release ledger format
 * to parse) this environment doesn't have access to verify against. What's
 * built: the core indexing function, idempotent against unchanged facts,
 * and a thin git-facts gatherer for whichever repo checkout calls it —
 * testable and correct on their own, ready for that wiring once it exists.
 */

import { KnowledgeService } from "./knowledge-service";
import type { KnowledgeCategory, KnowledgeRecord } from "./types";
import { assertTenantAccess } from "@/lib/brain/tenant-isolation";

export interface RepositoryFacts {
  commitSha: string;
  branch: string;
  deployedCommitSha?: string;
  deployedUrl?: string;
  /** One-line descriptions of known open items (defects, open questions). */
  openItems?: string[];
  /**
   * Whether openItems is a complete snapshot of its source. Set false when
   * the source docs could not be read completely (unreadable, partial, or
   * truncated by a cap): absence from an incomplete list is not proof an
   * item resolved, so retirement is skipped and only present items index.
   * Undefined = complete (direct callers supplying an explicit list).
   */
  openItemsComplete?: boolean;
  /** What this run's facts came from, e.g. "git:HEAD" or a ledger file path. */
  sourceReference: string;
}

export interface IndexProjectKnowledgeResult {
  written: number;
  skippedUnchanged: number;
  recordIds: string[];
}

type KnowledgeServiceLike = Pick<KnowledgeService, "search" | "store" | "updateVerification">;

function buildReleaseStateContent(facts: RepositoryFacts): string {
  const parts = [`Current commit: ${facts.commitSha} on branch ${facts.branch}.`];
  parts.push(
    facts.deployedCommitSha
      ? `Deployed commit: ${facts.deployedCommitSha}.`
      : "Deploy state unknown.",
  );
  if (facts.deployedUrl) parts.push(`Deployed at ${facts.deployedUrl}.`);
  return parts.join(" ");
}

async function storeIfChanged(
  knowledgeService: KnowledgeServiceLike,
  ownerId: string,
  projectId: string,
  category: KnowledgeCategory,
  content: string,
  facts: RepositoryFacts,
  result: IndexProjectKnowledgeResult,
): Promise<void> {
  const existing: KnowledgeRecord[] = await knowledgeService.search(ownerId, projectId, {
    category,
    limit: 10,
  });
  // KnowledgeService.store() already supersedes on conflicting content for
  // the same category — this check only avoids the wasted write+supersede
  // churn of re-indexing the exact same fact on an unchanged commit; it's
  // an indexer-level idempotency guard, not a replacement for store()'s own
  // conflict logic.
  if (existing.some((r) => r.content === content)) {
    result.skippedUnchanged++;
    return;
  }

  const { id } = await knowledgeService.store({
    ownerId,
    projectId,
    category,
    content,
    sourceType: "repository",
    sourceReference: facts.sourceReference,
    sourceRevision: facts.commitSha,
    confidence: 0.9,
    verificationStatus: "verified",
  });
  result.written++;
  result.recordIds.push(id);
}

/**
 * Index resolved repository facts into project_knowledge. Safe to call
 * repeatedly with the same facts (idempotent — see storeIfChanged above);
 * call again whenever commit/branch/deploy state actually changes.
 */
export async function indexProjectKnowledge(
  ownerId: string,
  projectId: string,
  facts: RepositoryFacts,
  knowledgeService: KnowledgeServiceLike = new KnowledgeService(),
): Promise<IndexProjectKnowledgeResult> {
  assertTenantAccess({
    table: "project_knowledge",
    actorId: ownerId,
    rowOwnerId: ownerId,
    write: true,
    serviceRole: true,
  });
  const result: IndexProjectKnowledgeResult = { written: 0, skippedUnchanged: 0, recordIds: [] };

  await storeIfChanged(
    knowledgeService,
    ownerId,
    projectId,
    "release_state",
    buildReleaseStateContent(facts),
    facts,
    result,
  );

  if (facts.openItems !== undefined) {
    // Snapshot semantics: items absent from a COMPLETE snapshot are
    // resolved. Retire their previous open_question rows (superseded =
    // excluded from every search) instead of leaving them open
    // indefinitely. An incomplete snapshot (source docs unreadable,
    // partial, or cap-truncated) proves nothing about absent items, so
    // retirement is skipped — unfinished work must not disappear because
    // a doc failed to read.
    if (facts.openItemsComplete !== false) {
      const current = new Set(facts.openItems.map((i) => i.trim()));
      const existingOpen = await knowledgeService.search(ownerId, projectId, {
        category: "open_question",
        limit: 100,
      });
      for (const record of existingOpen) {
        if (!current.has(record.content.trim())) {
          await knowledgeService.updateVerification(record.id, "superseded", ownerId);
        }
      }
    }
    for (const item of facts.openItems) {
      await storeIfChanged(knowledgeService, ownerId, projectId, "open_question", item, facts, result);
    }
  }

  return result;
}
