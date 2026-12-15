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
