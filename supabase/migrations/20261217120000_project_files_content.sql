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
