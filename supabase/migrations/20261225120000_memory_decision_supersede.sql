-- LiTT Brain V1, Slice 1: decision discipline on the memories table.
--
-- Adds decided_at / scope_statement / superseded_by to `memories`, mirroring
-- the existing superseded_by convention already used by `project_knowledge`
-- (supabase/migrations/20260802040000_project_knowledge.sql). A decision
-- memory that replaces an older ruling points the OLD record's
-- superseded_by at the NEW record's id — the old row stays readable, never
-- deleted or silently overwritten.

ALTER TABLE memories ADD COLUMN IF NOT EXISTS decided_at timestamptz;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS scope_statement text;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS superseded_by uuid REFERENCES memories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_memories_superseded_by
  ON memories(superseded_by)
  WHERE superseded_by IS NOT NULL;

-- Fast lookup of a project's live (non-superseded) decisions by recency.
CREATE INDEX IF NOT EXISTS idx_memories_decided_at
  ON memories(owner_id, project_id, decided_at DESC)
  WHERE memory_type = 'project_decision';
