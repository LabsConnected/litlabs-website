-- BYOK PR B: encrypted provider credential vault + audit trail.
-- One row per account+provider. Ciphertext only (AES-256-GCM, AAD-bound to
-- account+provider in the app layer); plaintext keys never reach the DB.
-- user_id is the Clerk account id (text), matching connector tables.
-- Service-role only: the API layer scopes every read/write to the
-- signed-in account. Idempotent per supabase/MIGRATION_WORKFLOW.md.
--
-- Rollback:
--   DROP TABLE IF EXISTS public.user_provider_credential_audit;
--   DROP TABLE IF EXISTS public.user_provider_credentials;

CREATE TABLE IF NOT EXISTS public.user_provider_credentials (
  user_id text NOT NULL,
  provider text NOT NULL
    CHECK (provider IN ('gemini', 'groq', 'openai', 'claude', 'deepseek', 'openrouter')),
  ciphertext text NOT NULL,
  encryption_iv text NOT NULL,
  encryption_tag text NOT NULL,
  fingerprint text NOT NULL,
  verification text NOT NULL DEFAULT 'unverified'
    CHECK (verification IN ('unverified', 'verified', 'failed')),
  last_tested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);

CREATE TABLE IF NOT EXISTS public.user_provider_credential_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  provider text NOT NULL
    CHECK (provider IN ('gemini', 'groq', 'openai', 'claude', 'deepseek', 'openrouter')),
  action text NOT NULL
    CHECK (action IN (
      'credential_saved', 'credential_rotated', 'credential_tested',
      'credential_deleted', 'credential_resolved', 'credential_access_denied'
    )),
  outcome text NOT NULL
    CHECK (outcome IN ('success', 'failed', 'denied')),
  -- Fingerprint only. Audit rows never carry secret material.
  fingerprint text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_provider_credential_audit_user_idx
  ON public.user_provider_credential_audit (user_id, created_at DESC);

ALTER TABLE public.user_provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_provider_credential_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_all_user_provider_credentials
  ON public.user_provider_credentials;
CREATE POLICY service_role_all_user_provider_credentials
  ON public.user_provider_credentials
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS service_role_all_user_provider_credential_audit
  ON public.user_provider_credential_audit;
CREATE POLICY service_role_all_user_provider_credential_audit
  ON public.user_provider_credential_audit
  FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.user_provider_credentials FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.user_provider_credential_audit FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_provider_credentials TO service_role;
GRANT ALL ON TABLE public.user_provider_credential_audit TO service_role;
