-- ============================================
-- Local Project Bridge — AI-provider consent
-- Explicit per-project consent before file
-- contents from a device-bound folder may be
-- sent to AI providers, plus audit timestamp.
-- ============================================

BEGIN;

ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_ai_consented BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_ai_consented_at TIMESTAMPTZ;

COMMIT;
