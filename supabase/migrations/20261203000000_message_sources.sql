-- Sources channel (Round 2 diagnosis, defect 2, 2026-12-03): Studio
-- chat answered factual questions correctly but showed NO sources —
-- the agent loop extracted grounded evidence from web search results
-- and discarded it whenever synthesis succeeded, and no lane had a
-- structured place to carry {title, url} pairs to the UI. The channel
-- now runs loop/executor → chat route → persisted message → Studio
-- transcript, and this column is its durable leg:
--   sources — the web sources behind an assistant answer, as a jsonb
--             array of {"title": string, "url": string} (at most 5,
--             titles cleaned of provider markup at extraction time).
--             Rendered as the compact Sources list under the answer.
-- Absent (NULL) means the turn never searched (or predates the
-- channel): the transcript renders no Sources block, exactly as
-- before. Additive only: one nullable column, no type or policy
-- changes, safe to re-run. The code degrades safely before this
-- migration is applied (inserts and the finalize write drop the
-- column and retry on 42703), so deployment order is code-first safe.
alter table public.studio_conversation_messages
  add column if not exists sources jsonb;

comment on column public.studio_conversation_messages.sources is
  'Sources channel: web sources behind the answer as [{"title","url"}] (max 5). NULL = the turn never searched; the transcript renders no Sources block';
