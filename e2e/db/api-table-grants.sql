-- api-table-grants.sql — E2E-ISOLATED disposable stack only. NEVER a migration.
--
-- Why this exists: `supabase start` applies this schema's migrations under
-- the migrator role without the default-privilege grants the stock local
-- stack normally applies, so PostgREST roles hit 42501 "permission denied
-- for table" — even for service_role.
--
-- Scope is deliberately narrow:
--   * service_role ONLY — every Studio API route resolves through the
--     server-side `supabaseAdmin` client. anon/authenticated get NOTHING
--     here.
--   * RLS is unchanged: existing service_role_all_* policies already model
--     service access; table GRANTs are the missing layer *below* RLS.
--     Authorization testing stays meaningful — anon remains denied at RLS,
--     auth-gating and off-allowlist tests still exercise real denial, and
--     the RPC EXECUTE lockdown (rpc-exec-lockdown.sql) is untouched.
--
-- Applied via: docker exec supabase_db_LiTTreeLabStudio_E2E psql ... < this file
-- Rollback: disposable DB is destroyed with the container; no cleanup needed.

BEGIN;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.studio_projects TO service_role;
GRANT SELECT ON TABLE public.projects TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_active_project TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.studio_conversations TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.studio_conversation_messages TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.studio_tasks TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_paused_runs TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.action_runs TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.action_events TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_runs TO service_role;
GRANT SELECT ON TABLE public.github_installations TO service_role;
GRANT SELECT ON TABLE public.memories TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.users TO service_role;
GRANT SELECT ON TABLE public.subscriptions TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.wallets TO service_role;
GRANT SELECT, INSERT ON TABLE public.credit_ledger TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.credit_reservations TO service_role;
GRANT SELECT, INSERT ON TABLE public.billing_reconciliations TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.project_checkpoints TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.project_check_runs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_project_deployments TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_project_deployment_files TO service_role;

COMMIT;

-- Self-check: fail the step if any granted table still lacks service_role
-- SELECT. Mirrors the verify pattern used for the RPC lockdown. A table that
-- does not exist on the current schema raises here too (undefined_table),
-- which is correct: schema drift must fail loudly, not silently pass.
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(t, ', ') INTO missing
  FROM (VALUES
    ('studio_projects'), ('projects'), ('user_active_project'),
    ('studio_conversations'), ('studio_conversation_messages'),
    ('studio_tasks'), ('agent_paused_runs'), ('action_runs'), ('action_events'), ('agent_runs'), ('github_installations'), ('memories'),
    ('users'), ('subscriptions'),
    ('wallets'), ('credit_ledger'), ('credit_reservations'),
    ('billing_reconciliations'), ('project_checkpoints'), ('project_check_runs'),
    ('user_project_deployments'), ('user_project_deployment_files')
  ) AS v(t)
  WHERE NOT has_table_privilege('service_role', format('public.%I', v.t), 'SELECT');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'service_role still lacks SELECT on: %', missing;
  END IF;
END $$;
