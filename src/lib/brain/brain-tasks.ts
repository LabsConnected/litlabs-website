/**
 * Brain V1 Slice 5 — tasks/blockers store.
 *
 * New `brain_tasks` table (migration written, NOT applied). Seeded from the
 * checklist queue in Larry's priority order. On checklist-vs-ledger
 * disagreement the release ledger wins (it is the automated, same-step-as-
 * merge record) and the disagreement is surfaced — never silently resolved.
 * Parked items (P0-4, place-capture) stay parked and never reappear active.
 *
 * All writes route through the canonical `scanForSecrets` from
 * memory-service (no new ad-hoc secret checks).
 */

import { scanForSecrets } from "@/lib/studio/memory-service";
import { getAdminSupabase } from "@/lib/supabase-admin";
import {
  assertTenantAccess,
  filterOwnedRows,
  isMissingTenantRpcError,
  isTenantDenialError,
  recordTenantGuardDenial,
  type TenantQueryBuilder,
} from "./tenant-isolation";

export type BrainTaskStatus = "queued" | "active" | "blocked" | "done" | "parked";

export interface ChecklistTask {
  title: string;
  priority: string | null;
  priorityRank: number;
  status: BrainTaskStatus;
  source: "checklist" | "ledger";
  sourceReference: string;
  parked: boolean;
  line: number;
}

export interface LedgerTask extends ChecklistTask {
  source: "ledger";
  rawStatus: string;
  blockedOn: string | null;
  nextStep: string | null;
}

export interface TaskDisagreement {
  title: string;
  checklistStatus: BrainTaskStatus;
  ledgerStatus: BrainTaskStatus;
  winner: "ledger";
  resolvedStatus: BrainTaskStatus;
  surfaced: true;
}

export interface ReconciledTask {
  taskKey: string;
  title: string;
  priority: string | null;
  priorityRank: number;
  status: BrainTaskStatus;
  parked: boolean;
  source: "checklist" | "ledger";
  sourceReference: string;
  nextStep: string | null;
  blockedOn: string | null;
}

export interface BrainTaskRow {
  id: string;
  owner_id: string;
  project_id: string;
  task_key: string;
  title: string;
  description: string | null;
  priority: string | null;
  priority_rank: number;
  status: BrainTaskStatus;
  source: string;
  source_reference: string;
  blocked_on: string | null;
  next_step: string | null;
  parked: boolean;
  superseded_by: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface BrainTask {
  id: string;
  ownerId: string;
  projectId: string;
  taskKey: string;
  title: string;
  description: string | null;
  priority: string | null;
  priorityRank: number;
  status: BrainTaskStatus;
  source: string;
  sourceReference: string;
  blockedOn: string | null;
  nextStep: string | null;
  parked: boolean;
  supersededBy: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Minimal Supabase-like client shape (real client or in-memory test fake). */
export interface BrainTasksClient {
  from(table: string): TenantQueryBuilder;
  /**
   * PostgREST RPC (real supabase-js client). When present, brain writes go
   * through the tenant-scope RPC wrappers from migration
   * 20261225130000, which set app.current_user_id and write in ONE
   * transaction — the only way the fail-closed DB trigger can pass, since
   * separate PostgREST requests cannot share SET LOCAL state.
   */
  rpc?(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
}

const PARKED_PATTERN = /\bparked?\b|\bP0-4\b|\bplace[- ]capture\b/i;

export function priorityRank(priority: string | null | undefined): number {
  const p = (priority ?? "").trim().toUpperCase();
  if (p === "P0") return 0;
  if (p === "P1") return 1;
  if (p === "P2") return 2;
  if (p === "P3") return 3;
  return 9;
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

function normalizeTaskKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPriority(text: string): string | null {
  const match = text.match(/\((P[0-3])\)|\b(P[0-3])\b/i);
  const raw = match?.[1] ?? match?.[2];
  return raw ? raw.toUpperCase() : null;
}

function isParkedText(text: string): boolean {
  return PARKED_PATTERN.test(text);
}

function mapLedgerStatus(raw: string): BrainTaskStatus {
  const s = raw.trim().toUpperCase();
  if (!s) return "queued";
  if (/VERIFIED COMPLETE|\bCOMPLETE\b|\bDONE\b/.test(s)) return "done";
  if (/IN PROGRESS|\bACTIVE\b/.test(s)) return "active";
  if (/BLOCKED|OWNER APPROVAL REQUIRED|\bFAILED\b/.test(s)) return "blocked";
  return "queued";
}

/**
 * Parse the acceptance checklist queue (`- [ ] ...` / `- [x] ...`), keeping
 * the checklist's own order (Larry's priority order) and surfacing parked
 * items as parked.
 */
export function parseChecklistTasks(
  markdown: string,
  sourceReference = "checklist",
): ChecklistTask[] {
  const tasks: ChecklistTask[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*[-*]\s*\[([ xX])\]\s+(.+)$/);
    if (!match) continue;
    const text = cleanTitle(match[2]);
    if (!text) continue;
    const parked = isParkedText(text);
    const done = match[1].toLowerCase() === "x";
    const status: BrainTaskStatus = parked ? "parked" : done ? "done" : "queued";
    const priority = extractPriority(text);
    tasks.push({
      title: text,
      priority,
      priorityRank: priorityRank(priority),
      status,
      source: "checklist",
      sourceReference,
      parked,
      line: i + 1,
    });
  }
  return tasks;
}

/**
 * Parse markdown ledger tables (RELEASE-COMPLETION-LEDGER.md shape): columns
 * Task / Priority / Status / remaining blocker / next action. Any table with
 * a Task, Priority, and Status header is recognized.
 */
export function parseLedgerTasks(
  markdown: string,
  sourceReference = "RELEASE-COMPLETION-LEDGER.md",
): LedgerTask[] {
  const tasks: LedgerTask[] = [];
  const lines = markdown.split(/\r?\n/);
  let cols: { task: number; priority: number; status: number; blocker: number; next: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("|")) {
      cols = null;
      continue;
    }
    const cells = line
      .slice(1, line.endsWith("|") ? -1 : undefined)
      .split("|")
      .map((c) => c.trim());
    if (/^[-:\s]+$/.test(cells.join("")) && cells.length > 0) continue; // separator
    const lower = cells.map((c) => c.toLowerCase());
    const taskIdx = lower.findIndex((c) => c === "task");
    const prioIdx = lower.findIndex((c) => c === "priority");
    const statusIdx = lower.findIndex((c) => c === "status");
    if (taskIdx >= 0 && prioIdx >= 0 && statusIdx >= 0) {
      cols = {
        task: taskIdx,
        priority: prioIdx,
        status: statusIdx,
        blocker: lower.findIndex((c) => c.includes("blocker")),
        next: lower.findIndex((c) => c.includes("next action")),
      };
      continue;
    }
    if (!cols) continue;
    const rawTitle = cells[cols.task] ?? "";
    if (!rawTitle) continue;
    const title = cleanTitle(rawTitle);
    const rawStatus = cells[cols.status] ?? "";
    const parked = isParkedText(title) || isParkedText(rawStatus);
    const status = parked ? "parked" : mapLedgerStatus(rawStatus);
    const priority = (cells[cols.priority] ?? "").match(/P[0-3]/i)?.[0]?.toUpperCase() ?? extractPriority(title);
    tasks.push({
      title,
      priority,
      priorityRank: priorityRank(priority),
      status,
      source: "ledger",
      sourceReference,
      parked,
      line: i + 1,
      rawStatus,
      blockedOn: cols.blocker >= 0 ? cleanTitle(cells[cols.blocker] ?? "") || null : null,
      nextStep: cols.next >= 0 ? cleanTitle(cells[cols.next] ?? "") || null : null,
    });
  }
  return tasks;
}

function titleMatches(a: string, b: string): boolean {
  const na = normalizeTaskKey(a);
  const nb = normalizeTaskKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.length >= 8 && nb.length >= 8 && (na.includes(nb) || nb.includes(na));
}

/**
 * Reconcile checklist ordering with ledger truth.
 * - Ledger status wins on every disagreement; the disagreement is surfaced.
 * - Parked items stay parked (never active/queued) even if the other source
 *   says active.
 * - Checklist order is preserved; ledger-only rows are appended in priority
 *   order.
 */
export function reconcileChecklistWithLedger(
  checklist: readonly ChecklistTask[],
  ledger: readonly LedgerTask[],
): { tasks: ReconciledTask[]; disagreements: TaskDisagreement[] } {
  const disagreements: TaskDisagreement[] = [];
  const usedLedger = new Set<number>();
  const tasks: ReconciledTask[] = [];

  for (const item of checklist) {
    const ledgerIdx = ledger.findIndex((l, idx) => !usedLedger.has(idx) && titleMatches(l.title, item.title));
    if (ledgerIdx >= 0) {
      usedLedger.add(ledgerIdx);
      const truth = ledger[ledgerIdx];
      const parked = item.parked || truth.parked;
      if (!parked && item.status !== truth.status) {
        disagreements.push({
          title: truth.title,
          checklistStatus: item.status,
          ledgerStatus: truth.status,
          winner: "ledger",
          resolvedStatus: truth.status,
          surfaced: true,
        });
      }
      const status: BrainTaskStatus = parked ? "parked" : truth.status;
      tasks.push({
        taskKey: normalizeTaskKey(truth.title),
        title: truth.title,
        priority: truth.priority ?? item.priority,
        priorityRank: priorityRank(truth.priority ?? item.priority),
        status,
        parked,
        source: "ledger",
        sourceReference: truth.sourceReference,
        nextStep: truth.nextStep,
        blockedOn: truth.blockedOn,
      });
    } else {
      tasks.push({
        taskKey: normalizeTaskKey(item.title),
        title: item.title,
        priority: item.priority,
        priorityRank: item.priorityRank,
        status: item.parked ? "parked" : item.status,
        parked: item.parked,
        source: "checklist",
        sourceReference: item.sourceReference,
        nextStep: null,
        blockedOn: null,
      });
    }
  }

  const ledgerOnly = ledger
    .map((task, idx) => ({ task, idx }))
    .filter(({ idx }) => !usedLedger.has(idx))
    .sort((a, b) => a.task.priorityRank - b.task.priorityRank || a.idx - b.idx);

  for (const { task } of ledgerOnly) {
    const parked = task.parked;
    tasks.push({
      taskKey: normalizeTaskKey(task.title),
      title: task.title,
      priority: task.priority,
      priorityRank: task.priorityRank,
      status: parked ? "parked" : task.status,
      parked,
      source: "ledger",
      sourceReference: task.sourceReference,
      nextStep: task.nextStep,
      blockedOn: task.blockedOn,
    });
  }

  return { tasks, disagreements };
}

function rowToTask(row: BrainTaskRow): BrainTask {
  return {
    id: row.id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    taskKey: row.task_key,
    title: row.title,
    description: row.description ?? null,
    priority: row.priority ?? null,
    priorityRank: typeof row.priority_rank === "number" ? row.priority_rank : priorityRank(row.priority),
    status: row.status,
    source: row.source,
    sourceReference: row.source_reference,
    blockedOn: row.blocked_on ?? null,
    nextStep: row.next_step ?? null,
    parked: Boolean(row.parked) || row.status === "parked",
    supersededBy: row.superseded_by ?? null,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listBrainTasks(
  client: BrainTasksClient,
  ownerId: string,
  projectId: string,
  options: { limit?: number } = {},
): Promise<BrainTask[]> {
  const limit = options.limit ?? 200;
  // DB-level tenant read isolation: prefer the actor-scoped read RPC
  // (migration 20261225150000), which sets app.current_user_id and
  // filters owner_id = p_actor in SQL. Direct SELECT is revoked from
  // service_role once that migration is applied. Fall back to a direct
  // owner-filtered select ONLY when the RPC is missing (pre-migration).
  if (typeof client.rpc === "function") {
    const { data, error } = await client.rpc("brain_list_tasks", {
      p_actor: ownerId,
      p_project_id: projectId,
      p_limit: limit,
    });
    if (!error) {
      return filterOwnedRows((data ?? []) as BrainTaskRow[], ownerId).map(rowToTask);
    }
    if (!isMissingTenantRpcError(error)) {
      if (isTenantDenialError(error)) {
        await recordTenantGuardDenial(client, {
          table: "brain_tasks",
          operation: "rpc:brain_list_tasks",
          actorId: ownerId,
          rowOwnerId: null,
          detail: error.message,
        });
      }
      throw new Error(`Failed to list brain tasks: ${error.message}`);
    }
  }
  const { data, error } = await client
    .from("brain_tasks")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("project_id", projectId)
    .is("superseded_by", null)
    .order("priority_rank", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`Failed to list brain tasks: ${error.message}`);
  // Defense in depth: drop any cross-tenant row even if the query filter
  // above is ever broken.
  return filterOwnedRows((data ?? []) as BrainTaskRow[], ownerId).map(rowToTask);
}

export interface SeedBrainTasksInput {
  ownerId: string;
  projectId: string;
  checklistMarkdown?: string;
  ledgerMarkdown?: string;
  checklistReference?: string;
  ledgerReference?: string;
}

export interface SeedBrainTasksResult {
  written: number;
  updated: number;
  skippedUnchanged: number;
  disagreements: TaskDisagreement[];
  tasks: ReconciledTask[];
}

/**
 * Seed `brain_tasks` from checklist + ledger markdown. Idempotent: an
 * unchanged row writes nothing. Secrets anywhere in a task payload reject
 * the write (canonical scanForSecrets).
 */
export async function seedBrainTasks(
  input: SeedBrainTasksInput,
  options: { client?: BrainTasksClient; now?: Date } = {},
): Promise<SeedBrainTasksResult> {
  assertTenantAccess({
    table: "brain_tasks",
    actorId: input.ownerId,
    rowOwnerId: input.ownerId,
    write: true,
    serviceRole: true,
  });
  const client = options.client ?? (getAdminSupabase() as unknown as BrainTasksClient);
  const nowIso = (options.now ?? new Date()).toISOString();
  const checklist = parseChecklistTasks(
    input.checklistMarkdown ?? "",
    input.checklistReference ?? "checklist",
  );
  const ledger = parseLedgerTasks(
    input.ledgerMarkdown ?? "",
    input.ledgerReference ?? "RELEASE-COMPLETION-LEDGER.md",
  );
  const { tasks, disagreements } = reconcileChecklistWithLedger(checklist, ledger);

  // Canonical secret scan over the fully-assembled write payloads.
  if (scanForSecrets({ tasks, disagreements })) {
    throw new Error("Brain task content contains secrets and was not stored");
  }

  const existing = await listBrainTasks(client, input.ownerId, input.projectId);
  const byKey = new Map(existing.filter((t) => !t.supersededBy).map((t) => [t.taskKey, t]));
  let written = 0;
  let updated = 0;
  let skippedUnchanged = 0;

  for (const task of tasks) {
    const payload = {
      owner_id: input.ownerId,
      project_id: input.projectId,
      task_key: task.taskKey,
      title: task.title,
      description: null,
      priority: task.priority,
      priority_rank: task.priorityRank,
      status: task.parked ? "parked" : task.status,
      source: task.source,
      source_reference: task.sourceReference,
      blocked_on: task.blockedOn,
      next_step: task.nextStep,
      parked: task.parked,
      superseded_by: null,
      metadata: {},
      updated_at: nowIso,
    };
    if (scanForSecrets(payload)) {
      throw new Error("Brain task content contains secrets and was not stored");
    }
    assertTenantAccess({
      table: "brain_tasks",
      actorId: input.ownerId,
      rowOwnerId: payload.owner_id,
      write: true,
      serviceRole: true,
    });
    const prev = byKey.get(task.taskKey);
    if (prev) {
      const unchanged =
        prev.title === task.title &&
        prev.status === payload.status &&
        prev.priority === payload.priority &&
        prev.blockedOn === task.blockedOn &&
        prev.nextStep === task.nextStep &&
        prev.parked === task.parked &&
        prev.sourceReference === payload.source_reference;
      if (unchanged) {
        skippedUnchanged++;
        continue;
      }
      await writeBrainTaskRow(client, input.ownerId, { id: prev.id, ...payload, created_at: prev.createdAt });
      updated++;
    } else {
      await writeBrainTaskRow(client, input.ownerId, {
        id: brainTaskId(input.ownerId, input.projectId, task.taskKey),
        ...payload,
        created_at: nowIso,
      });
      written++;
    }
  }

  return { written, updated, skippedUnchanged, disagreements, tasks };
}


/**
 * Deterministic brain_tasks primary key. Must be scoped by project as
 * well as owner+task_key (the unique index is owner/project/task_key):
 * the previous `task-<owner>-<taskKey[:40]>` collided on the PK when the
 * same owner seeded the same task key into a second project, and for
 * task keys sharing a 40-char prefix. FNV-1a suffix keeps ids bounded.
 */
export function brainTaskId(ownerId: string, projectId: string, taskKey: string): string {
  const raw = `${ownerId}\u0000${projectId}\u0000${taskKey}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `task-${ownerId}-${projectId}-${taskKey.slice(0, 40)}-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * "What's next" cross-session read: actionable tasks only. Parked items
 * never show active; done items are excluded.
 */
export function actionableTasks(tasks: readonly BrainTask[]): BrainTask[] {
  return tasks.filter(
    (t) => !t.parked && t.status !== "parked" && t.status !== "done" && !t.supersededBy,
  );
}

/**
 * Write one brain_tasks row tenant-scoped. Prefers the
 * brain_upsert_task RPC (sets app.current_user_id + writes atomically, so
 * the fail-closed trigger passes for the right owner and only that owner).
 * Falls back to a direct upsert only when the RPC is not installed yet
 * (pre-migration/local DBs and test fakes without rpc()).
 */
async function writeBrainTaskRow(
  client: BrainTasksClient,
  actorId: string,
  row: Record<string, unknown>,
): Promise<void> {
  if (typeof client.rpc === "function") {
    const { error } = await client.rpc("brain_upsert_task", {
      p_actor: actorId,
      p_row: row,
    });
    if (!error) return;
    if (!isMissingTenantRpcError(error)) {
      if (isTenantDenialError(error)) {
        await recordTenantGuardDenial(client, {
          table: "brain_tasks",
          operation: "rpc:brain_upsert_task",
          actorId,
          rowOwnerId: typeof row.owner_id === "string" ? row.owner_id : null,
          detail: error.message,
        });
      }
      throw new Error(`Failed to write brain task: ${error.message}`);
    }
  }
  const { error } = await client
    .from("brain_tasks")
    .upsert(row, { onConflict: "owner_id,project_id,task_key" });
  if (error) {
    if (isTenantDenialError(error)) {
      await recordTenantGuardDenial(client, {
        table: "brain_tasks",
        operation: "upsert:brain_tasks",
        actorId,
        rowOwnerId: typeof row.owner_id === "string" ? row.owner_id : null,
        detail: error.message,
      });
    }
    throw new Error(`Failed to write brain task: ${error.message}`);
  }
}
