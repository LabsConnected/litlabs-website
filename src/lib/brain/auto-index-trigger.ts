/**
 * Brain V1 RC integration — automatic project-knowledge indexing trigger.
 *
 * Slice 2 built indexProjectKnowledge() but nothing ever called it. This
 * module is the trigger half: it turns a verified GitHub webhook payload
 * (push, or pull_request closed+merged) into RepositoryFacts and indexes
 * them under the caller's STUDIO project — resolved by
 * (owner, repository_full_name) against the `projects` table, the same
 * project space GET /api/brain/context reads. Indexing under the
 * integration_projects id instead would orphan the records where no
 * Brain read ever looks (audit finding, 2026-12-25).
 *
 * Honesty rules:
 * - A push/merge proves a commit exists on a branch. It does NOT prove
 *   deployment, so deployedCommitSha is never set from a webhook.
 * - Ambiguous or missing studio-project resolution indexes nothing.
 * - Gated OFF by default (LITT_BRAIN_V1_AUTO_INDEX=1): enabling it is a
 *   deliberate act after the tenant/knowledge write path is proven live.
 * - Fail-soft: indexing errors never fail the webhook response.
 */

import {
  indexProjectKnowledge,
  type IndexProjectKnowledgeResult,
  type RepositoryFacts,
} from "@/lib/litt-intelligence/project-knowledge-indexer";

export interface AutoIndexEvent {
  ownerId: string;
  repoFullName: string;
  facts: RepositoryFacts;
}

export interface WebhookPayload {
  repository?: { full_name?: unknown } | null;
  ref?: unknown;
  deleted?: unknown;
  head_commit?: { id?: unknown } | null;
  action?: unknown;
  pull_request?: {
    merged?: unknown;
    merge_commit_sha?: unknown;
    base?: { ref?: unknown } | null;
    number?: unknown;
  } | null;
}

/**
 * Extract indexable facts from a GitHub webhook payload, or null when the
 * event carries no new commit truth (non-push, unmerged PR close, branch
 * deletion with no head commit, missing repo identity).
 */
export function extractAutoIndexEvent(
  event: string,
  data: WebhookPayload,
  ownerId: string,
): AutoIndexEvent | null {
  const repoFullName: unknown = data?.repository?.full_name;
  if (!ownerId || typeof repoFullName !== "string" || !repoFullName.includes("/")) {
    return null;
  }

  if (event === "push") {
    const head = data.head_commit;
    if (typeof data.ref !== "string" || !data.ref.startsWith("refs/heads/")) return null;
    const branch = data.ref.replace("refs/heads/", "");
    if (!head?.id || !branch || data.deleted === true) return null;
    return {
      ownerId,
      repoFullName,
      facts: {
        commitSha: String(head.id),
        branch,
        // deployedCommitSha deliberately unset: push != deployed.
        sourceReference: `github:${repoFullName}@${String(head.id).slice(0, 12)}`,
      },
    };
  }

  if (event === "pull_request") {
    const pr = data.pull_request;
    if (data.action !== "closed" || pr?.merged !== true || !pr?.merge_commit_sha) {
      return null;
    }
    const branch = typeof pr.base?.ref === "string" ? pr.base.ref : "main";
    return {
      ownerId,
      repoFullName,
      facts: {
        commitSha: String(pr.merge_commit_sha),
        branch,
        sourceReference: `github:${repoFullName}#${pr.number ?? "?"} merged`,
      },
    };
  }

  return null;
}

export interface AutoIndexDocFacts {
  openItems?: string[];
  /** False = partial/unreadable/capped source; absent items must not retire. */
  openItemsComplete?: boolean;
  deployedCommitSha?: string;
  deployedUrl?: string;
}

export interface AutoIndexDeps {
  /** Studio project ids owned by ownerId bound to this repo. Exactly one required. */
  resolveStudioProjectIds: (ownerId: string, repoFullName: string) => Promise<string[]>;
  index?: (
    ownerId: string,
    projectId: string,
    facts: RepositoryFacts,
  ) => Promise<IndexProjectKnowledgeResult>;
  /**
   * Optional ledger/doc parsing walk. Returns open items (and an explicit
   * deployed commit when the ledger states one) to merge into the commit
   * facts. Best-effort: a failure here never blocks commit indexing.
   */
  loadDocFacts?: (repoFullName: string) => Promise<AutoIndexDocFacts> | AutoIndexDocFacts;
  /** Configured release branch; defaults to main/master. Other branches never overwrite release_state. */
  releaseBranch?: string | ((repoFullName: string) => Promise<string | undefined> | string | undefined);
  env?: Record<string, string | undefined>;
}

export type AutoIndexOutcome =
  | { status: "disabled" }
  | { status: "not_indexable" }
  | { status: "no_studio_project" }
  | { status: "ambiguous_studio_project"; count: number }
  | { status: "indexed"; projectId: string; result: IndexProjectKnowledgeResult }
  | { status: "failed"; error: string };

export function autoIndexEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.LITT_BRAIN_V1_AUTO_INDEX === "1";
}

/**
 * Run the trigger for one verified webhook delivery. Never throws.
 */
export async function runAutoIndexTrigger(
  event: string,
  data: WebhookPayload,
  ownerId: string,
  deps: AutoIndexDeps,
): Promise<AutoIndexOutcome> {
  if (!autoIndexEnabled(deps.env)) return { status: "disabled" };
  const extracted = extractAutoIndexEvent(event, data, ownerId);
  if (!extracted) return { status: "not_indexable" };
  let configured: string | undefined;
  try {
    configured = typeof deps.releaseBranch === "function"
      ? await deps.releaseBranch(extracted.repoFullName)
      : deps.releaseBranch;
  } catch {
    configured = undefined;
  }
  const releaseBranches = configured ? [configured] : ["main", "master"];
  if (!releaseBranches.includes(extracted.facts.branch)) return { status: "not_indexable" };
  try {
    const projectIds = await deps.resolveStudioProjectIds(ownerId, extracted.repoFullName);
    if (projectIds.length === 0) return { status: "no_studio_project" };
    if (projectIds.length > 1) {
      return { status: "ambiguous_studio_project", count: projectIds.length };
    }
    let facts = extracted.facts;
    if (deps.loadDocFacts) {
      try {
        const docs = await deps.loadDocFacts(extracted.repoFullName);
        if (docs) {
          const seen = new Set<string>();
          const merged = [...(facts.openItems ?? []), ...(docs.openItems ?? [])]
            .map((item) => item.replace(/\s+/g, " ").trim())
            .filter((item) => {
              if (!item) return false;
              const key = item.toLowerCase();
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          const openItems = merged.slice(0, 25);
          facts = {
            ...facts,
            // No doc snapshot at all = no openItems key, so the indexer
            // retires nothing. A snapshot is complete only if the loader
            // says so and the merge cap dropped nothing.
            ...(docs.openItems !== undefined
              ? {
                  openItems,
                  openItemsComplete:
                    docs.openItemsComplete !== false && merged.length <= 25,
                }
              : {}),
            // Only an explicit ledger record (or caller value) proves a
            // deployed commit; the webhook itself still never sets one.
            ...(facts.deployedCommitSha
              ? {}
              : docs.deployedCommitSha
                ? { deployedCommitSha: docs.deployedCommitSha }
                : {}),
            ...(docs.deployedUrl && !facts.deployedUrl ? { deployedUrl: docs.deployedUrl } : {}),
          };
        }
      } catch {
        // Doc enrichment is best-effort — commit facts are still indexed.
      }
    }
    const index = deps.index ?? ((o, p, f) => indexProjectKnowledge(o, p, f));
    const result = await index(ownerId, projectIds[0], facts);
    return { status: "indexed", projectId: projectIds[0], result };
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : "auto-index failed" };
  }
}
