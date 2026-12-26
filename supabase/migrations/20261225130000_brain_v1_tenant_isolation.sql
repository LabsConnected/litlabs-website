-- LiTT Brain V1, Slice 4 mandatory security gate:
-- database isolation including service-role bypass protection.
--
-- RLS alone does NOT close this gap: the backend uses the service_role
-- key (supabaseAdmin), and service_role BYPASSES RLS by design. The
-- existing authenticated policies on studio_conversations /
-- studio_conversation_messages are already restrictive (USING false).
--
-- This migration adds a DB-level backstop independent of RLS: a trigger
-- on every tenant-owned table that checks the transaction-scoped
-- `app.current_user_id` setting against the row's owner_id. WRITES
-- without a matching actor fail closed. READS are NOT guarded by this
-- trigger (a row trigger cannot see SELECTs): service-role reads still
-- return every tenant's rows, so read isolation remains app-layer
-- owner_id filtering + filterOwnedRows until a read RPC/RLS phase lands.
-- Maintenance/migration jobs must
-- explicitly opt in with set_config('app.tenant_guard_bypass','on',true).
--
-- WRITTEN ONLY — NOT APPLIED TO ANY DATABASE. Requires Larry's explicit
-- approval and a verified backup before applying.
--
-- RC INTEGRATION CORRECTION (2026-12-25 audit): as first written, this
-- migration attached the fail-closed trigger to EXISTING tables
-- (memories, project_knowledge, studio_conversations,
-- studio_conversation_messages) whose writers all use supabase-js /
-- PostgREST. PostgREST runs each request in its own transaction, so an
-- app-side brain_set_tenant_scope() RPC call can NEVER set
-- app.current_user_id for a following insert — SET LOCAL dies with its
-- transaction. Applying that version would have bricked every Studio
-- conversation/memory write (actor unset -> 42501), not isolated them.
--
-- Phased design shipped here instead:
--   Phase 1 (this file): fail-closed trigger ONLY on the new Brain tables
--     (brain_tasks, brain_live_checks, created by 20261225140000), whose
--     writers (src/lib/brain/*) call the brain_upsert_task /
--     brain_save_live_check RPC wrappers below — set_config + write in
--     ONE transaction, the only shape that can pass the trigger.
--     NOTE ORDER: 20261225140000 creates those tables and attaches the
--     same trigger; this file's DO block is a no-op for tables that do
--     not exist yet, so applying 130000 before 140000 is safe.
--   Phase 2 (NOT in this file, needs its own approval + writer audit):
--     attach the trigger to the existing tables only after every writer
--     (memory-service, conversation-service, knowledge-service, memory
--     routes) moves to an equivalent RPC wrapper or a direct-pg
--     transaction. Until then those tables rely on app-layer
--     assertTenantAccess/filterOwnedRows + owner_id filters, which the
--     RC integration wired into the Brain write paths.
-- brain_set_tenant_scope() is kept for direct-pg/maintenance sessions
-- only; it is NOT a PostgREST wiring path and must not be called as one.

CREATE OR REPLACE FUNCTION public.brain_current_actor()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '');
$$;

CREATE OR REPLACE FUNCTION public.brain_tenant_guard_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(current_setting('app.tenant_guard_bypass', true), 'off') = 'on';
$$;

CREATE OR REPLACE FUNCTION public.brain_enforce_tenant_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_current_actor();
BEGIN
  -- Explicit maintenance bypass only (transaction-local, off by default).
  IF public.brain_tenant_guard_enabled() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- FK ON DELETE SET NULL maintenance (agent removal): an UPDATE that
  -- only nulls agent reference columns, owner unchanged, is not a
  -- tenant write and must not roll back the parent delete. Each FK
  -- fires its own UPDATE, so a table with two agent references
  -- (memories.agent_id + agent_instance_id) nulls one column per
  -- update; allow each column to be nulled or left unchanged.
  IF actor IS NULL AND TG_OP = 'UPDATE' AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id
     AND (to_jsonb(NEW) - 'agent_id' - 'agent_instance_id' - 'updated_at')
       = (to_jsonb(OLD) - 'agent_id' - 'agent_instance_id' - 'updated_at')
     AND ((to_jsonb(NEW)->>'agent_id') IS NULL
          OR (to_jsonb(NEW)->>'agent_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->>'agent_id'))
     AND ((to_jsonb(NEW)->>'agent_instance_id') IS NULL
          OR (to_jsonb(NEW)->>'agent_instance_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->>'agent_instance_id'))
     AND ((to_jsonb(OLD)->>'agent_id') IS NOT NULL
          OR (to_jsonb(OLD)->>'agent_instance_id') IS NOT NULL) THEN
    RETURN NEW;
  END IF;

  IF actor IS NULL THEN
    RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=<unset>', TG_TABLE_NAME, TG_OP;
    RAISE EXCEPTION 'tenant scope required on % (set app.current_user_id; service-role bypass is not a tenant grant)', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.owner_id IS NULL OR NEW.owner_id <> actor THEN
      RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=% row_owner=%', TG_TABLE_NAME, TG_OP, actor, NEW.owner_id;
      RAISE EXCEPTION 'cross-tenant write denied on %', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.owner_id IS NULL OR OLD.owner_id <> actor THEN
      RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=% row_owner=%', TG_TABLE_NAME, TG_OP, actor, OLD.owner_id;
      RAISE EXCEPTION 'cross-tenant mutation denied on %', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- Child-table invariant: a message can only belong to its parent
-- conversation's owner (blocks a mismatched owner_id/project_id write).
CREATE OR REPLACE FUNCTION public.brain_enforce_message_parent_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  parent_owner text;
  parent_project uuid;
BEGIN
  IF public.brain_tenant_guard_enabled() THEN
    RETURN NEW;
  END IF;
  SELECT owner_id, project_id INTO parent_owner, parent_project
    FROM public.studio_conversations
   WHERE id = NEW.conversation_id;
  IF parent_owner IS NULL THEN
    RAISE EXCEPTION 'message references missing conversation' USING ERRCODE = '23503';
  END IF;
  IF NEW.owner_id <> parent_owner THEN
    RAISE WARNING 'brain tenant-guard denial: message owner % <> conversation owner %', NEW.owner_id, parent_owner;
    RAISE EXCEPTION 'message owner does not match conversation owner' USING ERRCODE = '42501';
  END IF;
  IF NEW.project_id IS DISTINCT FROM parent_project THEN
    -- Pre-existing mismatch, untouched by this update: a conversation
    -- rebind (brain_update_conversation) that predates the message-sync
    -- fix left messages on the old project_id. Owner already matched the
    -- parent above, and conversation_id/owner_id/project_id are all
    -- unchanged, so this is a status/content update or FK ON DELETE
    -- SET NULL cleanup (agent_instance_id) on a legacy row — allow it
    -- rather than bricking the row or rolling back the agent delete.
    -- INTRODUCING a mismatch (INSERT, or an UPDATE that changes any of
    -- conversation_id/owner_id/project_id into a mismatch) still fails.
    IF TG_OP = 'UPDATE'
       AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
       AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id
       AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id THEN
      RETURN NEW;
    END IF;
    RAISE WARNING 'brain tenant-guard denial: message project % <> conversation project %', NEW.project_id, parent_project;
    RAISE EXCEPTION 'message project does not match conversation project' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Audit sink for tenant-guard denials. NOTE (RC audit 2026-12-25): the
-- trigger CANNOT write here itself — an INSERT followed by RAISE rolls
-- back with the denied transaction, so denial rows would never survive.
-- Denials are emitted as RAISE WARNING (Postgres log) instead; this
-- table is for app-layer logging in a separate transaction, which is
-- NOT wired yet. Do not claim denial auditing until that lands.
CREATE TABLE IF NOT EXISTS public.brain_tenant_guard_audit (
  id bigserial PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  table_name text NOT NULL,
  operation text NOT NULL,
  actor_id text,
  row_owner_id text,
  detail text
);

ALTER TABLE public.brain_tenant_guard_audit ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brain_tenant_guard_audit_deny_client ON public.brain_tenant_guard_audit;
CREATE POLICY brain_tenant_guard_audit_deny_client ON public.brain_tenant_guard_audit
  FOR ALL TO authenticated USING (false) WITH CHECK (false);
DROP POLICY IF EXISTS brain_tenant_guard_audit_service ON public.brain_tenant_guard_audit;
CREATE POLICY brain_tenant_guard_audit_service ON public.brain_tenant_guard_audit
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Table privileges (RC audit 2026-12-25): RLS does NOT govern TRUNCATE,
-- and Supabase default privileges historically grant ALL (incl. TRUNCATE,
-- REFERENCES, TRIGGER) on new public tables to anon/authenticated/
-- service_role — verified in isolated Postgres: anon could TRUNCATE the
-- new Brain tables despite the deny policies and row trigger (TRUNCATE
-- fires no row trigger). House pattern: 20261118231844 billing lockdown,
-- 20261215160000 provider preferences. Least privilege for service_role:
-- the backend needs DML only, never TRUNCATE/REFERENCES/TRIGGER.
REVOKE ALL ON TABLE public.brain_tenant_guard_audit FROM PUBLIC, anon, authenticated;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.brain_tenant_guard_audit FROM service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.brain_tenant_guard_audit TO service_role;
REVOKE ALL ON SEQUENCE public.brain_tenant_guard_audit_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.brain_tenant_guard_audit_id_seq TO service_role;

-- Same TRUNCATE exposure on the pre-existing tenant tables (historic
-- grants; no legitimate API-role truncate exists). Guarded so a database
-- missing one of these tables does not fail the whole migration.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'memories',
    'project_knowledge',
    'studio_conversations',
    'studio_conversation_messages',
    'brain_tasks',
    'brain_live_checks'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    END IF;
  END LOOP;
END;
$$;

-- Attach the owner guard ONLY to the new Brain tables (phase 1 — see
-- header). Existing tables are phase 2 and deliberately excluded here:
-- their PostgREST writers cannot set app.current_user_id, so a
-- fail-closed trigger on them today would break Studio, not isolate it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'brain_tasks',
    'brain_live_checks'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_brain_tenant_owner ON public.%I', t);
      EXECUTE format(
        'CREATE TRIGGER trg_brain_tenant_owner BEFORE INSERT OR UPDATE OR DELETE ON public.%I ' ||
        'FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_tenant_owner()', t
      );
    END IF;
  END LOOP;
END;
$$;

DROP TRIGGER IF EXISTS trg_brain_message_parent_owner ON public.studio_conversation_messages;
CREATE TRIGGER trg_brain_message_parent_owner
  BEFORE INSERT OR UPDATE ON public.studio_conversation_messages
  FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_message_parent_owner();

-- RPC used by the app layer to set tenant scope inside a transaction.
CREATE OR REPLACE FUNCTION public.brain_set_tenant_scope(p_user_id text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT set_config('app.current_user_id', p_user_id, true);
$$;

-- ── Tenant-scope RPC wrappers (phase 1 writers) ─────────────────────
-- Each wrapper validates actor == row owner, sets app.current_user_id
-- transaction-locally, then writes — all in the RPC's one transaction,
-- so trg_brain_tenant_owner passes for the right owner and only them.
-- SECURITY DEFINER with pinned search_path; execute granted to
-- service_role only (the backend client), revoked from anon/authenticated
-- so a direct client call cannot impersonate an actor.

CREATE OR REPLACE FUNCTION public.brain_upsert_task(p_actor text, p_row jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'tenant scope required (actor unset)' USING ERRCODE = '42501';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on brain_tasks' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', p_actor, true);
  INSERT INTO public.brain_tasks (
    id, owner_id, project_id, task_key, title, description, priority,
    priority_rank, status, source, source_reference, blocked_on,
    next_step, parked, superseded_by, metadata, created_at, updated_at
  ) VALUES (
    p_row ->> 'id',
    p_row ->> 'owner_id',
    p_row ->> 'project_id',
    p_row ->> 'task_key',
    p_row ->> 'title',
    p_row ->> 'description',
    p_row ->> 'priority',
    coalesce((p_row ->> 'priority_rank')::integer, 9),
    coalesce(p_row ->> 'status', 'queued'),
    coalesce(p_row ->> 'source', 'checklist'),
    coalesce(p_row ->> 'source_reference', ''),
    p_row ->> 'blocked_on',
    p_row ->> 'next_step',
    coalesce((p_row ->> 'parked')::boolean, false),
    p_row ->> 'superseded_by',
    coalesce(p_row -> 'metadata', '{}'::jsonb),
    coalesce((p_row ->> 'created_at')::timestamptz, now()),
    coalesce((p_row ->> 'updated_at')::timestamptz, now())
  )
  ON CONFLICT (owner_id, project_id, task_key) DO UPDATE SET
    title = EXCLUDED.title,
    description = EXCLUDED.description,
    priority = EXCLUDED.priority,
    priority_rank = EXCLUDED.priority_rank,
    status = EXCLUDED.status,
    source = EXCLUDED.source,
    source_reference = EXCLUDED.source_reference,
    blocked_on = EXCLUDED.blocked_on,
    next_step = EXCLUDED.next_step,
    parked = EXCLUDED.parked,
    superseded_by = EXCLUDED.superseded_by,
    metadata = EXCLUDED.metadata,
    updated_at = EXCLUDED.updated_at
  WHERE public.brain_tasks.owner_id = p_actor;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_save_live_check(
  p_actor text,
  p_row jsonb,
  p_prune_before timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'tenant scope required (actor unset)' USING ERRCODE = '42501';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on brain_live_checks' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', p_actor, true);
  INSERT INTO public.brain_live_checks (
    owner_id, capability, target, checked_at, expires_at,
    result_summary, source, metadata
  ) VALUES (
    p_row ->> 'owner_id',
    p_row ->> 'capability',
    p_row ->> 'target',
    (p_row ->> 'checked_at')::timestamptz,
    (p_row ->> 'expires_at')::timestamptz,
    p_row ->> 'result_summary',
    p_row ->> 'source',
    coalesce(p_row -> 'metadata', '{}'::jsonb)
  )
  ON CONFLICT (owner_id, capability, target) DO UPDATE SET
    checked_at = EXCLUDED.checked_at,
    expires_at = EXCLUDED.expires_at,
    result_summary = EXCLUDED.result_summary,
    source = EXCLUDED.source,
    metadata = EXCLUDED.metadata
  WHERE public.brain_live_checks.owner_id = p_actor;
  -- 30-day rolling retention prune, same transaction, own rows only.
  DELETE FROM public.brain_live_checks
   WHERE owner_id = p_actor AND expires_at < p_prune_before;
END;
$$;

REVOKE ALL ON FUNCTION public.brain_upsert_task(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.brain_save_live_check(text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.brain_set_tenant_scope(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.brain_upsert_task(text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.brain_save_live_check(text, jsonb, timestamptz) TO service_role;
