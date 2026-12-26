-- Brain V1 production schema-drift repair (2026-12-26 live failure).
--
-- Production migration history stops 2026-11-26, so columns added by
-- later migrations may be absent there even though the Brain RPCs
-- (20261225160000) reference them unconditionally in their bodies:
--   brain_insert_message / brain_update_message -> messages.sources
--     (20261203000000), messages.agent_mode (20260805000000)
--   brain_create_conversation / brain_update_conversation
--     -> conversations.active_agent_mode (20260805000000)
-- plpgsql resolves column references at call time, so the functions
-- created cleanly, then every chat insert failed (42703) once the
-- legacy table revokes removed the direct-table fallback that used
-- to absorb schema drift. User-visible: "We hit a snag" on every send.
--
-- Idempotent: adds each column only if missing, matching the types
-- and checks of the original migrations, then reloads the PostgREST
-- schema cache so hand-applied DDL is visible to the API layer.

ALTER TABLE public.studio_conversation_messages
  ADD COLUMN IF NOT EXISTS sources jsonb;

ALTER TABLE public.studio_conversation_messages
  ADD COLUMN IF NOT EXISTS agent_mode text
  CHECK (agent_mode IS NULL OR agent_mode IN ('standard', 'builder', 'research', 'spark'));

ALTER TABLE public.studio_conversations
  ADD COLUMN IF NOT EXISTS active_agent_mode text NOT NULL DEFAULT 'standard'
  CHECK (active_agent_mode IN ('standard', 'builder', 'research', 'spark'));

-- Memory decision columns (20261225120000): idempotent re-assert so a
-- partial Brain migration (120000 interrupted) self-heals here instead
-- of failing memory reads/writes on missing columns.
ALTER TABLE public.memories ADD COLUMN IF NOT EXISTS decided_at timestamptz;
ALTER TABLE public.memories ADD COLUMN IF NOT EXISTS scope_statement text;
ALTER TABLE public.memories ADD COLUMN IF NOT EXISTS superseded_by uuid REFERENCES public.memories(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_memories_superseded_by ON public.memories(superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_decided_at ON public.memories(owner_id, project_id, decided_at DESC) WHERE decided_at IS NOT NULL;

NOTIFY pgrst, 'reload schema';

-- === Full post-2026-11-26 drift sweep (verbatim idempotent migrations) ===

-- --- 20261127170000_deployment_verification_token.sql ---
-- ============================================================
-- Publication integrity: per-publish verification token.
--
-- The deploy service verifies a deployment's live URL BEFORE marking
-- it ready. The serving read only answers `ready` deployments, so
-- verification used to require flipping the row to `ready` first —
-- publicly serving unverified content, and letting one transient
-- verification fetch permanently fail the deployment (2026-09-13).
--
-- verification_token breaks that circle: a fresh random token is
-- minted per publish and stored on the row; while the deployment is
-- `deploying`, the serving read answers ONLY requests carrying that
-- deployment's token. The row flips to `ready` only after artifact
-- read-back and the token-gated serving check both pass.
--
-- Nullable and additive: older rows leave it null (the gate never
-- opens for them). The deployment store tolerates the column being
-- absent (create retries without it; the serving read falls back to
-- the ready-only select), so code and migration can land in either
-- order.
-- ============================================================

ALTER TABLE public.user_project_deployments
  ADD COLUMN IF NOT EXISTS verification_token text;

-- --- 20261215160000_user_provider_preferences.sql ---
-- BYOK PR A: account-scoped provider preference contract.
-- One row per account: routing mode, preferred provider/model, spend cap.
-- No credentials here (PR B vault). Service-role only, like media_cap_holds;
-- the API layer scopes every read/write to the signed-in account.
-- Idempotent per supabase/MIGRATION_WORKFLOW.md.
--
-- Rollback: DROP TABLE IF EXISTS public.user_provider_preferences;

CREATE TABLE IF NOT EXISTS public.user_provider_preferences (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'FREE_ONLY'
    CHECK (mode IN ('LOCAL_ONLY', 'FREE_ONLY', 'PREMIUM', 'AUTO')),
  preferred_provider text
    CHECK (preferred_provider IS NULL OR preferred_provider IN
      ('gemini', 'groq', 'openai', 'claude', 'deepseek', 'openrouter', 'ollama')),
  preferred_model text,
  monthly_spend_cap_cents integer NOT NULL DEFAULT 0
    CHECK (monthly_spend_cap_cents >= 0),
  allow_paid boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Paid modes require an explicit cap; never silent paid.
  CHECK (NOT allow_paid OR monthly_spend_cap_cents > 0),
  CHECK (mode <> 'PREMIUM' OR monthly_spend_cap_cents > 0)
);

ALTER TABLE public.user_provider_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_all_user_provider_preferences
  ON public.user_provider_preferences;
CREATE POLICY service_role_all_user_provider_preferences
  ON public.user_provider_preferences
  FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.user_provider_preferences FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_provider_preferences TO service_role;

-- --- 20261215170000_user_provider_credentials.sql ---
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

-- --- 20261216180000_user_last_active_context.sql ---
-- Last-active context for intelligent project resolution
-- (Larry, 2026-12-16). Extends the existing per-user
-- user_active_project row so phone/PC/Studio restore the same
-- project + conversation + tool. Restore is context only;
-- nothing executes on restore. Written on explicit
-- switch/send/create, never passive load.
-- Rollback: drop the three added columns.

ALTER TABLE public.user_active_project
  ADD COLUMN IF NOT EXISTS conversation_id text,
  ADD COLUMN IF NOT EXISTS workspace_tool text,
  ADD COLUMN IF NOT EXISTS device_id text;

-- --- 20261217120000_project_files_content.sql ---
-- ============================================
-- Project Files — file content for www-hosted static workspaces
--
-- Option B (2026-12-17): static/managed projects get a file layer that
-- lives with www instead of the terminal service, so a new static
-- project can provision, save files, and serve its static preview
-- while the terminal service is asleep. project_files already exists
-- as the per-project file index (20260720000000) but never stored
-- content — the terminal volume did. These two columns let the same
-- table hold the bytes for www-hosted static workspaces:
--
--   content          — the file body: utf-8 text, or base64 for binary
--   content_encoding — 'utf-8' | 'base64', how content is encoded
--
-- Terminal-backed projects keep their files on the terminal volume;
-- their index rows (if any) simply leave content NULL.
-- ============================================

ALTER TABLE public.project_files
  ADD COLUMN IF NOT EXISTS content text;

ALTER TABLE public.project_files
  ADD COLUMN IF NOT EXISTS content_encoding text NOT NULL DEFAULT 'utf-8';

ALTER TABLE public.project_files
  DROP CONSTRAINT IF EXISTS project_files_content_encoding_check;

ALTER TABLE public.project_files
  ADD CONSTRAINT project_files_content_encoding_check
  CHECK (content_encoding IN ('utf-8', 'base64'));

NOTIFY pgrst, 'reload schema';
