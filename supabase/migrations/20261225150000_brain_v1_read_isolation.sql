-- LiTT Brain V1 — DB-level tenant READ isolation (phase 1 read RPCs).
--
-- WRITTEN ONLY — NOT APPLIED TO ANY PRODUCTION DATABASE. Requires Larry's
-- explicit approval and a verified backup before applying.
--
-- Why this is needed: the backend uses the service_role key, which
-- BYPASSES RLS. Migration 20261225130000 added a fail-closed write
-- trigger on the new Brain tables, but a row trigger cannot see SELECTs:
-- service_role could still read every tenant's rows from brain_tasks /
-- brain_live_checks. App-layer owner_id filters were the only guard.
--
-- This migration closes that read gap for the Brain tables:
--   1. actor-scoped SECURITY DEFINER read RPCs set app.current_user_id
--      and filter owner_id = p_actor in SQL (same pattern as the write
--      RPCs in 20261225130000); execute is granted to service_role only.
--   2. direct SELECT on brain_tasks / brain_live_checks is revoked from
--      service_role (and PUBLIC/anon/authenticated). A stray direct
--      SELECT fails closed with "permission denied" instead of returning
--      every tenant's rows.
--   3. the audit table becomes write-only for service_role (INSERT
--      only): denial rows are append-only and cannot be read/edited by
--      the API role.
--
-- The app stores (src/lib/brain/brain-tasks.ts, live-check-store.ts)
-- prefer these read RPCs and fall back to direct reads ONLY when the
-- RPC is missing (pre-migration DBs), preserving the old direct-write
-- fallback for already-granted columns.
--
-- Scope note: existing tenant tables (memories, project_knowledge,
-- studio_conversations, studio_conversation_messages) still rely on
-- app-layer owner_id filters until every one of their read AND write
-- paths moves to transaction-scoped RPCs (phase 2 — see the
-- 20261225130000 header). Do not claim those are DB-read-isolated.
--
-- Idempotent: re-running is safe. If 20261225140000 is ever re-applied
-- after this file it re-grants SELECT on the Brain tables, so apply
-- 150000 last (normal migration order does this).

-- ============================================
-- 1. Actor-scoped read RPCs
-- ============================================

CREATE OR REPLACE FUNCTION public.brain_list_tasks(
  p_actor text,
  p_project_id text,
  p_limit integer DEFAULT 200
)
RETURNS SETOF public.brain_tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'tenant scope required (actor unset)' USING ERRCODE = '42501';
  END IF;
  IF p_project_id IS NULL OR btrim(p_project_id) = '' THEN
    RAISE EXCEPTION 'project scope required (project unset)' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', p_actor, true);
  RETURN QUERY
  SELECT t.*
    FROM public.brain_tasks t
   WHERE t.owner_id = p_actor
     AND t.project_id = p_project_id
     AND t.superseded_by IS NULL
   ORDER BY t.priority_rank ASC, t.created_at ASC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_list_live_checks(
  p_actor text,
  p_capability text,
  p_target text,
  p_limit integer DEFAULT 10
)
RETURNS SETOF public.brain_live_checks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'tenant scope required (actor unset)' USING ERRCODE = '42501';
  END IF;
  IF p_capability IS NULL OR btrim(p_capability) = '' THEN
    RAISE EXCEPTION 'capability scope required (capability unset)' USING ERRCODE = '42501';
  END IF;
  IF p_target IS NULL OR btrim(p_target) = '' THEN
    RAISE EXCEPTION 'target scope required (target unset)' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', p_actor, true);
  RETURN QUERY
  SELECT l.*
    FROM public.brain_live_checks l
   WHERE l.owner_id = p_actor
     AND l.capability = p_capability
     AND l.target = p_target
   ORDER BY l.checked_at DESC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 100));
END;
$$;

REVOKE ALL ON FUNCTION public.brain_list_tasks(text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.brain_list_live_checks(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.brain_list_tasks(text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.brain_list_live_checks(text, text, text, integer) TO service_role;

-- ============================================
-- 2. Revoke direct reads (fail closed, not filter)
-- ============================================
REVOKE SELECT ON TABLE public.brain_tasks FROM PUBLIC, anon, authenticated, service_role;
REVOKE SELECT ON TABLE public.brain_live_checks FROM PUBLIC, anon, authenticated, service_role;

-- ============================================
-- 3. Audit table is append-only for the API role
-- ============================================
REVOKE ALL ON TABLE public.brain_tenant_guard_audit FROM PUBLIC, anon, authenticated;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.brain_tenant_guard_audit FROM service_role;
GRANT INSERT ON TABLE public.brain_tenant_guard_audit TO service_role;
REVOKE ALL ON SEQUENCE public.brain_tenant_guard_audit_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.brain_tenant_guard_audit_id_seq TO service_role;
