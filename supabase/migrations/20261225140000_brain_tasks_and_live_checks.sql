-- LiTT Brain V1, Slice 5: brain_tasks store + brain_live_checks retention.
--
-- WRITTEN ONLY — NOT APPLIED TO ANY DATABASE. Requires Larry's explicit
-- approval and a verified backup before applying.
--
-- Depends on 20261225130000_brain_v1_tenant_isolation.sql (the
-- brain_enforce_tenant_owner trigger function). Both tables carry explicit
-- RLS policies (authenticated denied; service_role policy present but NOT
-- a tenant grant — the tenant trigger still enforces app.current_user_id).

-- ============================================
-- 1. brain_tasks — cross-session tasks/blockers queue
-- ============================================
CREATE TABLE IF NOT EXISTS public.brain_tasks (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  project_id text NOT NULL,
  task_key text NOT NULL,
  title text NOT NULL,
  description text,
  priority text,
  priority_rank integer NOT NULL DEFAULT 9,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'active', 'blocked', 'done', 'parked')),
  source text NOT NULL DEFAULT 'checklist'
    CHECK (source IN ('checklist', 'ledger', 'manual')),
  source_reference text NOT NULL DEFAULT '',
  blocked_on text,
  next_step text,
  parked boolean NOT NULL DEFAULT false,
  -- Parked items never reappear active.
  CONSTRAINT brain_tasks_parked_never_active CHECK (NOT (parked AND status = 'active')),
  superseded_by text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_brain_tasks_owner_project_key
  ON public.brain_tasks(owner_id, project_id, task_key);
CREATE INDEX IF NOT EXISTS idx_brain_tasks_owner_project_status
  ON public.brain_tasks(owner_id, project_id, status, priority_rank);
CREATE INDEX IF NOT EXISTS idx_brain_tasks_parked
  ON public.brain_tasks(owner_id, project_id)
  WHERE parked = true;

ALTER TABLE public.brain_tasks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS brain_tasks_deny_authenticated ON public.brain_tasks;
CREATE POLICY brain_tasks_deny_authenticated ON public.brain_tasks
  FOR ALL TO authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS brain_tasks_service_role ON public.brain_tasks;
CREATE POLICY brain_tasks_service_role ON public.brain_tasks
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Tenant trigger: even service_role cannot write a row whose owner_id
-- differs from app.current_user_id (set per transaction by the app).
DROP TRIGGER IF EXISTS trg_brain_tenant_owner ON public.brain_tasks;
CREATE TRIGGER trg_brain_tenant_owner
  BEFORE INSERT OR UPDATE OR DELETE ON public.brain_tasks
  FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_tenant_owner();

-- ============================================
-- 2. brain_live_checks — 30-day rolling live-check retention
-- ============================================
CREATE TABLE IF NOT EXISTS public.brain_live_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  capability text NOT NULL,
  target text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  result_summary text,
  source text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (owner_id, capability, target)
);

CREATE INDEX IF NOT EXISTS idx_brain_live_checks_claim
  ON public.brain_live_checks(owner_id, capability, target, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_brain_live_checks_expiry
  ON public.brain_live_checks(owner_id, expires_at);

ALTER TABLE public.brain_live_checks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS brain_live_checks_deny_authenticated ON public.brain_live_checks;
CREATE POLICY brain_live_checks_deny_authenticated ON public.brain_live_checks
  FOR ALL TO authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS brain_live_checks_service_role ON public.brain_live_checks;
CREATE POLICY brain_live_checks_service_role ON public.brain_live_checks
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP TRIGGER IF EXISTS trg_brain_tenant_owner ON public.brain_live_checks;
CREATE TRIGGER trg_brain_tenant_owner
  BEFORE INSERT OR UPDATE OR DELETE ON public.brain_live_checks
  FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_tenant_owner();

-- Table privileges (RC audit 2026-12-25): see 20261225130000 — RLS and
-- the row trigger do not stop TRUNCATE, and Supabase default privileges
-- historically grant it to anon/authenticated. Revoke everything from
-- API roles; service_role gets DML only (direct reads/prune fallback),
-- never TRUNCATE/REFERENCES/TRIGGER. The SECURITY DEFINER RPC wrappers
-- run as the table owner and are unaffected.
REVOKE ALL ON TABLE public.brain_tasks FROM PUBLIC, anon, authenticated;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.brain_tasks FROM service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.brain_tasks TO service_role;
REVOKE ALL ON TABLE public.brain_live_checks FROM PUBLIC, anon, authenticated;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.brain_live_checks FROM service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.brain_live_checks TO service_role;
