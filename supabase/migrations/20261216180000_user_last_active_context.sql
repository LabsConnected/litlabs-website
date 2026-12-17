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
