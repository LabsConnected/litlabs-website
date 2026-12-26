/**
 * Brain V1 Slice 4 — database isolation including service-role bypass
 * protection.
 *
 * The backend uses `supabaseAdmin` (service_role), which BYPASSES RLS by
 * design. Existing RLS policies on studio_conversations /
 * studio_conversation_messages already deny direct authenticated access
 * (`USING (false)`), so the real gap is: no DB-level backstop against an
 * app-code bug that forgets `.eq("owner_id", userId)`.
 *
 * The migration `20261225130000_brain_v1_tenant_isolation.sql` installs a
 * BEFORE INSERT/UPDATE/DELETE trigger on the new Brain tables (phase 1).
 * Migration `20261225160000_legacy_tenant_isolation.sql` completes phase 2:
 * it attaches the same owner trigger to the legacy tables (memories,
 * project_knowledge, studio_conversations, studio_conversation_messages),
 * revokes their direct table privileges from every API role, and routes
 * reads/writes through actor-scoped SECURITY DEFINER RPCs.
 * Migration `20261225150000_brain_v1_read_isolation.sql` adds the read
 * half for those same Brain tables: actor-scoped read RPCs plus revoked
 * direct SELECT from service_role. The
 * trigger reads `current_setting('app.current_user_id', true)` (set inside
 * the transaction via `SELECT set_config('app.current_user_id', $1, true)`)
 * and rejects any row whose owner_id does not match. If the actor is unset,
 * writes fail closed unless the transaction explicitly opted into
 * maintenance mode with `app.tenant_guard_bypass = 'on'`.
 *
 * This module mirrors those exact rules in TypeScript for app-layer
 * guards and adversarial tests; the SQL trigger is the DB-level backstop.
 */

export const TENANT_SCOPED_TABLES = [
  "memories",
  "project_knowledge",
  "studio_conversations",
  "studio_conversation_messages",
  "brain_tasks",
  "brain_live_checks",
] as const;

export type TenantScopedTable = (typeof TENANT_SCOPED_TABLES)[number];

export interface TenantGuardInput {
  table: TenantScopedTable;
  /** Actor identity (authenticated user id) from the trusted app layer. */
  actorId: string | null | undefined;
  /** Row's owner_id being read/written. */
  rowOwnerId: string | null | undefined;
  /** True when the operation is a write (insert/update/delete). */
  write: boolean;
  /** True when the caller is the service-role admin client (bypasses RLS). */
  serviceRole?: boolean;
  /** Explicit opt-in for migrations/maintenance, off by default. */
  maintenanceBypass?: boolean;
  /** Optional parent row owner for child tables (messages/live checks). */
  parentOwnerId?: string | null;
}

export type TenantGuardDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Mirror of the Postgres trigger. Service role does NOT get a free pass:
 * an actor must be present and match the row owner, unless maintenance
 * mode was explicitly enabled for the transaction.
 */
export function evaluateTenantAccess(input: TenantGuardInput): TenantGuardDecision {
  if (input.maintenanceBypass === true) {
    return { allowed: true };
  }
  const actor = (input.actorId ?? "").trim();
  if (!actor) {
    return {
      allowed: false,
      reason: `tenant scope required for ${input.table} (app.current_user_id is unset; service-role bypass is not a tenant grant)`,
    };
  }
  if (!input.write) {
    // Reads through the admin client are allowed only for the actor's own rows.
    if (input.rowOwnerId !== actor) {
      return { allowed: false, reason: `cross-tenant read denied on ${input.table}` };
    }
    return { allowed: true };
  }
  if (!input.rowOwnerId) {
    return { allowed: false, reason: `owner_id missing on ${input.table} write` };
  }
  if (input.rowOwnerId !== actor) {
    return { allowed: false, reason: `cross-tenant write denied on ${input.table}` };
  }
  if (input.parentOwnerId !== undefined && input.parentOwnerId !== actor) {
    return { allowed: false, reason: `parent owner mismatch denied on ${input.table}` };
  }
  return { allowed: true };
}

/** Throw on any denied tenant operation (use before DB writes in new code). */
export function assertTenantAccess(input: TenantGuardInput): void {
  const decision = evaluateTenantAccess(input);
  if (!decision.allowed) {
    const err = new Error(decision.reason);
    err.name = "TenantIsolationError";
    throw err;
  }
}

/**
 * True when a PostgREST RPC error means the tenant-scope RPC wrapper is
 * not installed yet (migration unapplied / local DB without it). Only then
 * may a brain store fall back to a direct table write — and that fallback
 * still fails closed at the DB trigger if the trigger exists without the
 * RPC, which cannot happen from the shipped migration (same file).
 * PostgREST reports a missing function as PGRST202 / "Could not find the
 * function ... in the schema cache".
 */
export function isMissingTenantRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === "PGRST202" || e.code === "42883") return true;
  return typeof e.message === "string" && /could not find the function/i.test(e.message);
}

/**
 * True when a database/RPC error is a tenant-guard denial (SQLSTATE 42501
 * or one of the trigger/wrapper's denial messages). Missing-RPC errors are
 * NOT denials and must not be audited as such.
 */
export function isTenantDenialError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === "42501") return true;
  return (
    typeof e.message === "string" &&
    /cross-tenant|tenant scope required|tenant-guard denial|does not match conversation/i.test(e.message)
  );
}

export interface TenantQueryResult {
  data: unknown;
  error: { message: string; code?: string } | null;
}

/**
 * Minimal PostgREST query-builder shape the Brain stores use (real
 * supabase-js client or in-memory test fake). Chainable filters return the
 * builder; awaiting it yields { data, error }.
 */
export interface TenantQueryBuilder extends PromiseLike<TenantQueryResult> {
  select(columns?: string): TenantQueryBuilder;
  insert(row: Record<string, unknown>): PromiseLike<TenantQueryResult>;
  update(patch: Record<string, unknown>): TenantQueryBuilder;
  upsert(
    row: Record<string, unknown>,
    options?: { onConflict?: string },
  ): PromiseLike<TenantQueryResult>;
  delete(): TenantQueryBuilder;
  eq(column: string, value: unknown): TenantQueryBuilder;
  is(column: string, value: unknown): TenantQueryBuilder;
  lt(column: string, value: unknown): TenantQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): TenantQueryBuilder;
  limit(count: number): TenantQueryBuilder;
}

export interface TenantGuardAuditClient {
  from(table: string): TenantQueryBuilder;
}

export interface TenantGuardDenialInput {
  table: string;
  operation: string;
  actorId?: string | null;
  rowOwnerId?: string | null;
  detail: string;
}

/**
 * Write one denial row to brain_tenant_guard_audit in its OWN request /
 * transaction. The trigger cannot do this itself (an INSERT before RAISE
 * rolls back with the denied transaction), so app-layer logging is the
 * separate-transaction path. Best-effort by design: an audit failure must
 * never mask or replace the original tenant denial, so this returns false
 * instead of throwing.
 */
export async function recordTenantGuardDenial(
  client: TenantGuardAuditClient | null | undefined,
  denial: TenantGuardDenialInput,
): Promise<boolean> {
  if (!client || typeof client.from !== "function") return false;
  try {
    const { error } = await client.from("brain_tenant_guard_audit").insert({
      table_name: String(denial.table).slice(0, 120),
      operation: String(denial.operation).slice(0, 120),
      actor_id: denial.actorId ? String(denial.actorId).slice(0, 200) : null,
      row_owner_id: denial.rowOwnerId ? String(denial.rowOwnerId).slice(0, 200) : null,
      detail: String(denial.detail).slice(0, 500),
    });
    return !error;
  } catch {
    return false;
  }
}

/**
 * SQL statement the app runs inside a transaction before any query on a
 * tenant-scoped table. `transactional=true` makes it SET LOCAL semantics
 * (safe with pooled connections — cleared at COMMIT/ROLLBACK).
 */
export function tenantScopeStatement(userId: string): string {
  return `SELECT set_config('app.current_user_id', ${sqlLiteral(userId)}, true)`;
}

/** Explicit maintenance bypass (migrations/backfills only). */
export function maintenanceBypassStatement(): string {
  return `SELECT set_config('app.tenant_guard_bypass', 'on', true)`;
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Filter rows to the actor's own rows before handing them to app code.
 * Defense in depth on the read path — a cross-tenant row is dropped even
 * if the query forgot its owner_id filter.
 */
export function filterOwnedRows<T extends { owner_id?: string | null; ownerId?: string | null }>(
  rows: readonly T[],
  actorId: string,
): T[] {
  return rows.filter((row) => (row.owner_id ?? row.ownerId ?? null) === actorId);
}
