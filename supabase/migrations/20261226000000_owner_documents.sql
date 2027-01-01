-- Migration: owner_documents
-- Owner Command Center — Files & Documents library (sub-project 1).
--
-- Single-owner document metadata table backing /api/owner/documents.
-- File bytes live in the private "owner-documents" Supabase Storage
-- bucket (src/lib/owner/documents-storage.ts); this table is the
-- searchable/taggable metadata layer Storage itself doesn't provide.
-- Deny-all RLS — only the service-role admin client (used by every
-- /api/owner/* route, already owner-gated at the API layer) may touch it.

CREATE TABLE IF NOT EXISTS public.owner_documents (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title          TEXT        NOT NULL,
  storage_path   TEXT        NOT NULL,
  mime_type      TEXT        NOT NULL,
  file_type      TEXT        NOT NULL CHECK (file_type IN ('markdown','pdf','html','zip','json','image','other')),
  category       TEXT,
  tags           TEXT[]      NOT NULL DEFAULT '{}',
  is_favorite    BOOLEAN     NOT NULL DEFAULT false,
  project_id     UUID,
  agent_id       UUID,
  source         TEXT        NOT NULL DEFAULT 'upload' CHECK (source IN ('upload','generated','local-bridge')),
  content_hash   TEXT        NOT NULL,
  -- Version history is schema-only / not yet implemented (no POST field, no UI reads it).
  version_of     UUID        REFERENCES public.owner_documents(id) ON DELETE SET NULL,
  created_by     TEXT        NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS owner_documents_content_hash_idx ON public.owner_documents (content_hash);
CREATE INDEX IF NOT EXISTS owner_documents_category_idx ON public.owner_documents (category);
CREATE INDEX IF NOT EXISTS owner_documents_tags_idx ON public.owner_documents USING GIN (tags);
CREATE INDEX IF NOT EXISTS owner_documents_created_at_idx ON public.owner_documents (created_at DESC);

ALTER TABLE public.owner_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Deny all client access to owner documents" ON public.owner_documents;
CREATE POLICY "Deny all client access to owner documents"
  ON public.owner_documents
  FOR ALL
  USING (false)
  WITH CHECK (false);
