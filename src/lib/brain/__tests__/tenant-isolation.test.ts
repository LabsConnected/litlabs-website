import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  TENANT_SCOPED_TABLES,
  assertTenantAccess,
  evaluateTenantAccess,
  filterOwnedRows,
  tenantScopeStatement,
} from "../tenant-isolation";

const MIGRATION_TENANT = path.resolve(
  process.cwd(),
  "supabase/migrations/20261225130000_brain_v1_tenant_isolation.sql",
);
const MIGRATION_TASKS = path.resolve(
  process.cwd(),
  "supabase/migrations/20261225140000_brain_tasks_and_live_checks.sql",
);
const MIGRATION_LEGACY = path.resolve(
  process.cwd(),
  "supabase/migrations/20261225160000_legacy_tenant_isolation.sql",
);
const MIGRATION_STUDIO = path.resolve(
  process.cwd(),
  "supabase/migrations/20260728200000_command_studio_v12_conversations_memory.sql",
);
const MIGRATION_DRIFT_REPAIR = path.resolve(
  process.cwd(),
  "supabase/migrations/20261226170000_brain_prod_schema_drift_repair.sql",
);

describe("adversarial cross-customer isolation (service-role bypass)", () => {
  it("denies a cross-customer write even when serviceRole=true (RLS bypass is not a tenant grant)", () => {
    const decision = evaluateTenantAccess({
      table: "studio_conversations",
      actorId: "customer_a",
      rowOwnerId: "customer_b",
      write: true,
      serviceRole: true,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toMatch(/cross-tenant write/i);
  });

  it("denies a cross-customer read through the admin client", () => {
    const decision = evaluateTenantAccess({
      table: "memories",
      actorId: "customer_a",
      rowOwnerId: "customer_b",
      write: false,
      serviceRole: true,
    });
    expect(decision.allowed).toBe(false);
  });

  it("fails closed when the actor scope is unset, even with service role", () => {
    for (const table of TENANT_SCOPED_TABLES) {
      const decision = evaluateTenantAccess({
        table,
        actorId: null,
        rowOwnerId: "customer_a",
        write: true,
        serviceRole: true,
      });
      expect(decision.allowed).toBe(false);
    }
  });

  it("denies a child row whose parent belongs to another customer", () => {
    const decision = evaluateTenantAccess({
      table: "studio_conversation_messages",
      actorId: "customer_a",
      rowOwnerId: "customer_a",
      parentOwnerId: "customer_b",
      write: true,
      serviceRole: true,
    });
    expect(decision.allowed).toBe(false);
  });

  it("allows the owner's own write/read and an explicit maintenance bypass only", () => {
    expect(
      evaluateTenantAccess({
        table: "brain_tasks",
        actorId: "customer_a",
        rowOwnerId: "customer_a",
        write: true,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateTenantAccess({
        table: "brain_tasks",
        actorId: null,
        rowOwnerId: "customer_a",
        write: true,
        maintenanceBypass: true,
      }).allowed,
    ).toBe(true);
  });

  it("assertTenantAccess throws TenantIsolationError on cross-tenant access", () => {
    expect(() =>
      assertTenantAccess({
        table: "project_knowledge",
        actorId: "customer_a",
        rowOwnerId: "customer_b",
        write: false,
        serviceRole: true,
      }),
    ).toThrow(/cross-tenant read denied/i);
  });

  it("filters out another customer's rows on the read path", () => {
    const rows = [
      { id: 1, owner_id: "customer_a" },
      { id: 2, owner_id: "customer_b" },
    ];
    expect(filterOwnedRows(rows, "customer_a").map((r) => r.id)).toEqual([1]);
  });

  it("sets transaction-local tenant scope with an escaped SQL literal", () => {
    expect(tenantScopeStatement("user'x")).toContain("set_config('app.current_user_id', 'user''x', true)");
  });
});

describe("migrations encode the DB-level backstop (written, not applied)", () => {
  const tenantSql = readFileSync(MIGRATION_TENANT, "utf8");
  const tasksSql = readFileSync(MIGRATION_TASKS, "utf8");

  it("installs the fail-closed trigger phase-1 style: brain tables + RPC wrappers, existing tables phase 2", () => {
    expect(tenantSql).toContain("app.current_user_id");
    expect(tenantSql).toContain("brain_enforce_tenant_owner");
    expect(tenantSql).toMatch(/NEW\.owner_id\s*<>\s*actor/);
    expect(tenantSql).toMatch(/RAISE EXCEPTION 'cross-tenant/);
    // RC audit: PostgREST writers cannot set app.current_user_id for a
    // following request, so attaching the fail-closed trigger to existing
    // Studio tables now would brick writes, not isolate them. Phase 1
    // attaches only to the new Brain tables, whose writers use the RPC
    // wrappers (set_config + write in one transaction).
    const attachStart = tenantSql.indexOf("FOREACH t IN ARRAY", tenantSql.indexOf("Attach the owner guard ONLY"));
    const attachBlock = tenantSql.slice(attachStart, tenantSql.indexOf("END;", attachStart));
    expect(attachBlock).toContain("'brain_tasks'");
    expect(attachBlock).toContain("'brain_live_checks'");
    for (const table of ["studio_conversations", "memories", "project_knowledge"]) {
      expect(attachBlock).not.toContain(`'${table}'`);
    }
    expect(tenantSql).toContain("brain_upsert_task");
    expect(tenantSql).toContain("brain_save_live_check");
    expect(tenantSql).toMatch(/REVOKE ALL ON FUNCTION public\.brain_upsert_task[\s\S]*?FROM PUBLIC, anon, authenticated/);
    expect(tenantSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.brain_upsert_task[\s\S]*?TO service_role/);
    // Service role does not get a free pass: no bypass branch keyed on role.
    expect(tenantSql).not.toMatch(/current_user\s*=\s*'service_role'/);
  });

  it("requires an explicit maintenance bypass instead of silently allowing unset actors", () => {
    expect(tenantSql).toContain("app.tenant_guard_bypass");
    expect(tenantSql).toMatch(/IF actor IS NULL THEN[\s\S]*?RAISE EXCEPTION 'tenant scope required/);
  });

  it("enforces message parent ownership in the database", () => {
    expect(tenantSql).toContain("brain_enforce_message_parent_owner");
    expect(tenantSql).toMatch(/NEW\.owner_id\s*<>\s*parent_owner/);
    // RC audit: project must match the parent conversation too.
    expect(tenantSql).toMatch(/NEW\.project_id IS DISTINCT FROM parent_project/);
  });

  it("studio_conversations authenticated policy stays deny-by-default (USING false)", () => {
    const studioSql = readFileSync(MIGRATION_STUDIO, "utf8");
    expect(studioSql).toMatch(/studio_conversations_owner_select[\s\S]*?USING \(false\)/);
  });

  it("brain_tasks and brain_live_checks have scoped RLS, deny authenticated direct access, and tenant trigger", () => {
    expect(tasksSql).toMatch(/ALTER TABLE public\.brain_tasks ENABLE ROW LEVEL SECURITY/);
    expect(tasksSql).toMatch(/brain_tasks_deny_authenticated[\s\S]*?USING \(false\) WITH CHECK \(false\)/);
    expect(tasksSql).toMatch(/ALTER TABLE public\.brain_live_checks ENABLE ROW LEVEL SECURITY/);
    expect(tasksSql).toMatch(/brain_live_checks_deny_authenticated[\s\S]*?USING \(false\)/);
    expect(tasksSql).toContain("trg_brain_tenant_owner");
    expect(tasksSql).toMatch(/NOT \(parked AND status = 'active'\)/);
    expect(tasksSql).toContain("interval '30 days'");
    // RC audit: RLS/row triggers do not govern TRUNCATE and Supabase
    // default privileges historically grant it to API roles — both
    // migrations must revoke table privileges explicitly.
    for (const sql of [tenantSql, tasksSql]) {
      expect(sql).toMatch(/REVOKE ALL ON TABLE public\.brain_(tasks|live_checks|tenant_guard_audit) FROM PUBLIC, anon, authenticated/);
      expect(sql).toMatch(/REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public\.brain_/);
    }
    expect(tenantSql).toMatch(/REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public\.%I FROM PUBLIC, anon, authenticated/);
  });
});

describe("phase-2 legacy table isolation migration", () => {
  const legacySql = readFileSync(MIGRATION_LEGACY, "utf8");

  it("installs actor-scoped SECURITY DEFINER RPCs for legacy reads and writes", () => {
    for (const fn of [
      "brain_require_actor",
      "brain_list_memories",
      "brain_get_memory",
      "brain_upsert_memory",
      "brain_update_memory",
      "brain_supersede_memory",
      "brain_delete_memory",
      "brain_list_knowledge",
      "brain_get_knowledge",
      "brain_store_knowledge",
      "brain_update_knowledge",
      "brain_mark_all_knowledge_stale",
      "brain_delete_knowledge",
      "brain_create_conversation",
      "brain_list_conversations",
      "brain_get_conversation",
      "brain_update_conversation",
      "brain_count_project_messages",
      "brain_insert_message",
      "brain_get_message_by_client_request",
      "brain_list_messages",
      "brain_get_message",
      "brain_get_awaiting_approval_message",
      "brain_get_active_assistant_message",
      "brain_update_message",
      "brain_count_conversation_messages",
    ]) {
      expect(legacySql).toContain(`CREATE OR REPLACE FUNCTION public.${fn}(`);
    }
    expect(legacySql).toMatch(/SECURITY DEFINER/);
    expect(legacySql).toMatch(/IF p_actor IS NULL OR btrim\(p_actor\) = '' THEN[\s\S]*?RAISE EXCEPTION 'tenant scope required/);
    expect(legacySql).toMatch(/IS DISTINCT FROM actor[\s\S]*?cross-tenant write denied/);
  });

  it("revokes direct legacy table privileges from every API role and grants RPCs only to service_role", () => {
    expect(legacySql).toContain("memories");
    expect(legacySql).toContain("project_knowledge");
    expect(legacySql).toContain("studio_conversations");
    expect(legacySql).toContain("'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role'");
    expect(legacySql).toContain("'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated'");
    expect(legacySql).toContain("'GRANT EXECUTE ON FUNCTION %s TO service_role'");
  });

  it("attaches the owner trigger to all four legacy tables and replaces the revision RPC", () => {
    expect(legacySql).toContain("trg_brain_tenant_owner");
    for (const table of ["memories", "project_knowledge", "studio_conversations", "studio_conversation_messages"]) {
      expect(legacySql).toContain(`'${table}'`);
    }
    expect(legacySql).toContain("CREATE OR REPLACE FUNCTION public.try_increment_conversation_revision");
    expect(legacySql).toMatch(/app\.current_user_id/);
  });

  it("re-asserts the corrected phase-1 trigger bodies for the upgrade path", () => {
    // 20261225130000 may already be recorded as applied with the pre-fix
    // bodies; the runner will not re-run it, so this last migration must
    // CREATE OR REPLACE the corrected bodies itself, byte-identical to
    // 20261225130000, or agent removal (FK ON DELETE SET NULL) keeps
    // failing on upgrade.
    const tenantSql = readFileSync(MIGRATION_TENANT, "utf8");
    const extract = (sql: string, name: string) => {
      const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
      expect(start, `${name} definition`).toBeGreaterThanOrEqual(0);
      const end = sql.indexOf("\n$$;\n", start);
      expect(end, `${name} body end`).toBeGreaterThan(start);
      return sql.slice(start, end + "\n$$;\n".length);
    };
    for (const fn of [
      "brain_current_actor",
      "brain_tenant_guard_enabled",
      "brain_enforce_tenant_owner",
      "brain_enforce_message_parent_owner",
    ]) {
      expect(extract(legacySql, fn)).toBe(extract(tenantSql, fn));
    }
    // The corrected tenant-owner body carries the FK SET NULL allowance.
    expect(extract(legacySql, "brain_enforce_tenant_owner")).toContain("agent_instance_id");
    // Parent-owner body allows untouched pre-existing project mismatches
    // (status updates / FK cleanup) but still rejects introducing one.
    expect(extract(legacySql, "brain_enforce_message_parent_owner")).toMatch(
      /NEW\.project_id IS NOT DISTINCT FROM OLD\.project_id/,
    );
    expect(legacySql).toContain("trg_brain_message_parent_owner");
  });

  it("rebind moves the conversation's messages to the new project in the same RPC", () => {
    const start = legacySql.indexOf("CREATE OR REPLACE FUNCTION public.brain_update_conversation(");
    const end = legacySql.indexOf("\n$$;\n", start);
    const body = legacySql.slice(start, end);
    // Without the sync, messages keep the old project_id and the
    // parent-owner trigger rejects every later message update.
    expect(body).toMatch(/IF p_patch \? 'project_id' THEN[\s\S]*?UPDATE public\.studio_conversation_messages[\s\S]*?SET project_id = result\.project_id[\s\S]*?WHERE conversation_id = p_id[\s\S]*?AND owner_id = actor/);
    // The sync needs the messages immutable-fields trigger relaxed the
    // same actor-scoped way as conversations, or it rejects the sync.
    expect(legacySql).toContain("CREATE OR REPLACE FUNCTION public.studio_messages_immutable_fields()");
    expect(legacySql).toContain("CREATE OR REPLACE FUNCTION public.studio_conversations_immutable_fields()");
  });
});

describe("production schema-drift repair migration", () => {
  const repairSql = readFileSync(MIGRATION_DRIFT_REPAIR, "utf8");
  const legacySql = readFileSync(MIGRATION_LEGACY, "utf8");

  it("adds every post-history column the Brain RPC bodies reference", () => {
    // RPC bodies resolve columns at call time; production history stops
    // 2026-11-26, so sources (20261203) may be absent there and every
    // chat insert fails 42703 once direct-table fallback is revoked.
    expect(legacySql).toContain("sources");
    expect(repairSql).toMatch(/studio_conversation_messages[\s\S]*?ADD COLUMN IF NOT EXISTS sources jsonb/);
    expect(repairSql).toMatch(/ADD COLUMN IF NOT EXISTS agent_mode text/);
    expect(repairSql).toMatch(/studio_conversations[\s\S]*?ADD COLUMN IF NOT EXISTS active_agent_mode text/);
    // Memory decision columns (120000) re-asserted idempotently.
    expect(repairSql).toMatch(/memories ADD COLUMN IF NOT EXISTS decided_at/);
    expect(repairSql).toMatch(/memories ADD COLUMN IF NOT EXISTS scope_statement/);
    expect(repairSql).toMatch(/memories ADD COLUMN IF NOT EXISTS superseded_by/);
  });

  it("reloads the PostgREST schema cache after hand-applied DDL", () => {
    expect(repairSql).toContain("NOTIFY pgrst, 'reload schema'");
  });
});
