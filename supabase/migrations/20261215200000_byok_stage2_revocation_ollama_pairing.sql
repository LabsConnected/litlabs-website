-- BYOK Stage 2 (revocation/status) + Stage 3 (Ollama pairing/relay).
-- NOT applied by this PR; no production migration without Larry approval.
-- Idempotent per supabase/MIGRATION_WORKFLOW.md. Service-role only.
--
-- Rollback:
--   DROP TABLE IF EXISTS public.user_ollama_relay_jobs;
--   DROP TABLE IF EXISTS public.user_ollama_devices;
--   (credential columns below are additive; leave in place on rollback)

-- Stage 2: revocation tombstone + live/mocked validation label.
ALTER TABLE public.user_provider_credentials
  ADD COLUMN IF NOT EXISTS last_validation_mode text NOT NULL DEFAULT 'none'
    CHECK (last_validation_mode IN ('live', 'mocked', 'none'));
ALTER TABLE public.user_provider_credentials
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

ALTER TABLE public.user_provider_credentials
  DROP CONSTRAINT IF EXISTS user_provider_credentials_verification_check;
ALTER TABLE public.user_provider_credentials
  ADD CONSTRAINT user_provider_credentials_verification_check
    CHECK (verification IN ('unverified', 'verified', 'failed', 'revoked'));

ALTER TABLE public.user_provider_credential_audit
  DROP CONSTRAINT IF EXISTS user_provider_credential_audit_action_check;
ALTER TABLE public.user_provider_credential_audit
  ADD CONSTRAINT user_provider_credential_audit_action_check
    CHECK (action IN (
      'credential_saved', 'credential_rotated', 'credential_tested',
      'credential_deleted', 'credential_revoked',
      'credential_resolved', 'credential_access_denied'
    ));

-- Stage 3: paired Ollama devices. Pairing codes and device tokens are
-- stored only as SHA-256 hashes. No Ollama URL/host column exists by
-- design: the local agent dials out and polls; Ollama stays private.
CREATE TABLE IF NOT EXISTS public.user_ollama_devices (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'revoked')),
  pairing_code_hash text,
  pairing_expires_at timestamptz,
  token_hash text,
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS user_ollama_devices_user_idx
  ON public.user_ollama_devices (user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS user_ollama_devices_pairing_hash_idx
  ON public.user_ollama_devices (pairing_code_hash) WHERE pairing_code_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS user_ollama_devices_token_hash_idx
  ON public.user_ollama_devices (token_hash) WHERE token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.user_ollama_relay_jobs (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  device_id text NOT NULL REFERENCES public.user_ollama_devices(id),
  model text NOT NULL,
  prompt text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'completed', 'failed', 'expired')),
  result text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS user_ollama_relay_jobs_device_idx
  ON public.user_ollama_relay_jobs (device_id, status, created_at);
CREATE INDEX IF NOT EXISTS user_ollama_relay_jobs_user_idx
  ON public.user_ollama_relay_jobs (user_id, created_at DESC);

ALTER TABLE public.user_ollama_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_ollama_relay_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_all_user_ollama_devices ON public.user_ollama_devices;
CREATE POLICY service_role_all_user_ollama_devices
  ON public.user_ollama_devices
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS service_role_all_user_ollama_relay_jobs ON public.user_ollama_relay_jobs;
CREATE POLICY service_role_all_user_ollama_relay_jobs
  ON public.user_ollama_relay_jobs
  FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.user_ollama_devices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.user_ollama_relay_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_ollama_devices TO service_role;
GRANT ALL ON TABLE public.user_ollama_relay_jobs TO service_role;
