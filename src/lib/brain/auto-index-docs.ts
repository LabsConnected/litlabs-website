/**
 * Brain V1 — automatic project-knowledge indexing from repository docs.
 *
 * Slice 2 built indexProjectKnowledge(ownerId, projectId, facts), and the
 * RC integration wired a GitHub push/merge webhook to index commit facts.
 * What was still open: the ledger/doc parsing walk that turns the release
 * ledger and acceptance checklist into repository facts (open items, and
 * an explicitly recorded deployed commit when the ledger states one).
 *
 * This module completes that walk. It reuses the existing parsers in
 * brain-tasks.ts (parseLedgerTasks / parseChecklistTasks) rather than
 * duplicating markdown-table parsing, and reuses indexProjectKnowledge's
 * idempotent supersede logic. Writes stay tenant-scoped by ownerId and
 * pass through the indexer's assertTenantAccess + KnowledgeService's
 * canonical secret scan.
 *
 * Honesty rules:
 * - A push/merge still never proves deployment. A deployed commit is set
 *   only when the ledger explicitly records one (or the caller supplies
 *   one). Otherwise deployedCommitSha stays undefined.
 * - File reads are synchronous, size-bounded, and confined to repoPath
 *   (no absolute or parent-relative escape).
 * - Parked and done ledger/checklist rows never become open items.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  indexProjectKnowledge,
  type IndexProjectKnowledgeResult,
  type RepositoryFacts,
} from "@/lib/litt-intelligence/project-knowledge-indexer";
import { gatherGitFacts } from "@/lib/litt-intelligence/repo-git-facts";
import { parseChecklistTasks, parseLedgerTasks } from "./brain-tasks";

/** Hard cap on each doc read (bytes) — keeps a giant doc from being parsed. */
export const MAX_REPO_DOC_BYTES = 512 * 1024;
/** Hard cap on open items indexed per run (keeps the knowledge store bounded). */
export const MAX_INDEXED_OPEN_ITEMS = 25;
const MAX_ITEM_CHARS = 300;

function normalizeItem(item: string): string {
  return item.replace(/\s+/g, " ").trim().slice(0, MAX_ITEM_CHARS);
}

function dedupeItems(items: readonly string[], max = MAX_INDEXED_OPEN_ITEMS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = normalizeItem(raw);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Open items from a release-ledger markdown table: rows whose mapped
 * status is not done and that are not parked. Status text is carried so
 * the indexed record says "BLOCKED" / "IN PROGRESS" instead of flattening
 * everything to "open".
 */
export function extractOpenItemsFromLedger(
  markdown: string,
  max = MAX_INDEXED_OPEN_ITEMS,
): string[] {
  const tasks = parseLedgerTasks(markdown, "RELEASE-COMPLETION-LEDGER.md");
  const items: string[] = [];
  for (const task of tasks) {
    if (task.status === "done" || task.parked) continue;
    const rawStatus = task.rawStatus.replace(/\s+/g, " ").trim();
    items.push(rawStatus ? `${task.title} — ${rawStatus}` : task.title);
  }
  return dedupeItems(items, max);
}

/**
 * Open items from an acceptance checklist (`- [ ] ...`): unchecked rows
 * that are not parked. Checked rows are done and excluded.
 */
export function extractOpenItemsFromChecklist(
  markdown: string,
  max = MAX_INDEXED_OPEN_ITEMS,
): string[] {
  const tasks = parseChecklistTasks(markdown, "acceptance-checklist");
  const items: string[] = [];
  for (const task of tasks) {
    if (task.status === "done" || task.parked) continue;
    items.push(task.title);
  }
  return dedupeItems(items, max);
}

/**
 * Conservative deployed-commit extraction. Only an explicit
 * "Deployed commit: <sha>" / "Production deployment: <sha>" statement
 * counts — a bare commit SHA anywhere in prose does not prove deployment.
 */
export function extractDeployedCommitFromDocs(markdown: string): string | undefined {
  const match = markdown.match(
    /(?:Deployed commit|Production deployment|Deployed SHA)\s*[:|]\s*`?([0-9a-f]{7,40})`?/i,
  );
  return match?.[1];
}

export interface RepoDocFactsInput {
  commitSha: string;
  branch: string;
  ledgerMarkdown?: string | null;
  checklistMarkdown?: string | null;
  deployedCommitSha?: string;
  deployedUrl?: string;
  sourceReference?: string;
  maxOpenItems?: number;
}

/**
 * Collect open items from both source docs, tracking completeness. The
 * snapshot is complete only when BOTH docs were actually read (non-null;
 * an empty string is a successful read of an empty doc) and the cap
 * dropped nothing. Anything else must not retire absent items downstream.
 */
function collectOpenItems(
  ledgerMarkdown: string | null | undefined,
  checklistMarkdown: string | null | undefined,
  max: number,
): { openItems: string[]; openItemsComplete: boolean } {
  const uncapped = dedupeItems(
    [
      ...(ledgerMarkdown ? extractOpenItemsFromLedger(ledgerMarkdown, Infinity) : []),
      ...(checklistMarkdown ? extractOpenItemsFromChecklist(checklistMarkdown, Infinity) : []),
    ],
    Infinity,
  );
  return {
    openItems: uncapped.slice(0, max),
    openItemsComplete:
      ledgerMarkdown != null && checklistMarkdown != null && uncapped.length <= max,
  };
}

/** Build RepositoryFacts from resolved git facts + parsed repo docs. */
export function buildRepoDocFacts(input: RepoDocFactsInput): RepositoryFacts {
  const max = input.maxOpenItems ?? MAX_INDEXED_OPEN_ITEMS;
  const ledger = input.ledgerMarkdown ?? "";
  const { openItems, openItemsComplete } = collectOpenItems(
    input.ledgerMarkdown,
    input.checklistMarkdown,
    max,
  );
  const deployedCommitSha =
    input.deployedCommitSha ?? (ledger ? extractDeployedCommitFromDocs(ledger) : undefined);
  return {
    commitSha: input.commitSha,
    branch: input.branch,
    ...(deployedCommitSha ? { deployedCommitSha } : {}),
    ...(input.deployedUrl ? { deployedUrl: input.deployedUrl } : {}),
    openItems,
    openItemsComplete,
    sourceReference:
      input.sourceReference ?? `repo-docs@${input.commitSha.slice(0, 12)}`,
  };
}

function safeReadConfined(root: string, relPath: string): string | null {
  try {
    const abs = resolve(root, relPath);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    const stat = statSync(abs);
    if (!stat.isFile() || stat.size > MAX_REPO_DOC_BYTES) return null;
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

export interface RepoDocsOptions {
  ledgerPath?: string;
  checklistPath?: string;
}

/** Read the ledger + checklist from a repo checkout (bounded, confined). */
export function readRepoDocs(
  repoPath: string,
  options: RepoDocsOptions = {},
): { ledgerMarkdown: string | null; checklistMarkdown: string | null } {
  const root = resolve(repoPath);
  return {
    ledgerMarkdown: safeReadConfined(root, options.ledgerPath ?? "RELEASE-COMPLETION-LEDGER.md"),
    checklistMarkdown: safeReadConfined(root, options.checklistPath ?? "ACCEPTANCE-MATRIX.md"),
  };
}

export interface DocFactsSummary {
  openItems: string[];
  /**
   * False when either source doc was unreadable/missing or the item cap
   * truncated the list — the indexer must not retire absent items then.
   */
  openItemsComplete: boolean;
  deployedCommitSha?: string;
}

/**
 * Load just the doc-derived facts for a repo checkout. Used by the webhook
 * auto-index trigger to enrich commit facts; fail-soft (returns empty
 * facts when docs are unreadable, marked incomplete so the empty list is
 * never treated as "everything resolved").
 */
export function loadDocFactsFromRepo(
  repoPath: string,
  options: RepoDocsOptions = {},
): DocFactsSummary {
  const docs = readRepoDocs(repoPath, options);
  const { openItems, openItemsComplete } = collectOpenItems(
    docs.ledgerMarkdown,
    docs.checklistMarkdown,
    MAX_INDEXED_OPEN_ITEMS,
  );
  const deployedCommitSha = docs.ledgerMarkdown
    ? extractDeployedCommitFromDocs(docs.ledgerMarkdown)
    : undefined;
  return deployedCommitSha
    ? { openItems, openItemsComplete, deployedCommitSha }
    : { openItems, openItemsComplete };
}

/**
 * Index docs-derived facts for one owner/project. Idempotent through
 * indexProjectKnowledge (unchanged records are skipped; changed ones
 * supersede).
 */
export async function indexProjectKnowledgeFromDocs(
  ownerId: string,
  projectId: string,
  input: RepoDocFactsInput,
  knowledgeService?: Parameters<typeof indexProjectKnowledge>[3],
): Promise<IndexProjectKnowledgeResult> {
  return indexProjectKnowledge(
    ownerId,
    projectId,
    buildRepoDocFacts(input),
    knowledgeService,
  );
}

/**
 * Full automatic run for a local repo checkout: resolve git HEAD, read the
 * ledger + checklist, and index. This is the callable trigger for local/
 * scheduled runs; the GitHub webhook path uses loadDocFactsFromRepo so a
 * push/merge automatically refreshes commit + doc facts too.
 */
export async function indexRepoProjectKnowledge(
  ownerId: string,
  projectId: string,
  repoPath: string,
  options: RepoDocsOptions & {
    knowledgeService?: Parameters<typeof indexProjectKnowledge>[3];
  } = {},
): Promise<IndexProjectKnowledgeResult> {
  const git = gatherGitFacts(repoPath);
  const docs = readRepoDocs(repoPath, options);
  return indexProjectKnowledgeFromDocs(
    ownerId,
    projectId,
    {
      commitSha: git.commitSha,
      branch: git.branch,
      ledgerMarkdown: docs.ledgerMarkdown,
      checklistMarkdown: docs.checklistMarkdown,
    },
    options.knowledgeService,
  );
}
