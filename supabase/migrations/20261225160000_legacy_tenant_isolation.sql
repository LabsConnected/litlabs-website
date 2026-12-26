-- LiTT Brain V1, phase 2: database tenant isolation for the legacy
-- tenant-owned tables (memories, project_knowledge, studio_conversations,
-- studio_conversation_messages), including service-role bypass protection.
--
-- WRITTEN ONLY — NOT APPLIED TO ANY DATABASE. Requires Larry's explicit
-- approval and a verified backup before applying.
--
-- Why this phase exists: the backend uses supabaseAdmin (service_role),
-- which BYPASSES RLS. Phase 1 (20261225130000) closed writes on the new
-- Brain tables via the actor-scoped RPC + owner trigger pattern and
-- 20261225150000 closed reads via actor-scoped read RPCs + revoked direct
-- SELECT. The four legacy tables still relied on app-layer owner filters.
--
-- This migration moves every legacy read/write path to actor-scoped
-- SECURITY DEFINER RPCs that:
--   1. require a non-blank p_actor (fail closed, no service_role bypass),
--   2. validate row owner_id == p_actor on every write,
--   3. set app.current_user_id transaction-locally so the existing
--      brain_enforce_tenant_owner trigger passes for the right owner,
--   4. filter every read by owner_id = p_actor in SQL,
-- then revokes direct table privileges from PUBLIC, anon, authenticated,
-- and service_role, and attaches the phase-1 owner trigger to the four
-- legacy tables. App code keeps its old direct path only as a fallback
-- when the RPC is missing (pre-migration / test fakes without rpc()).

CREATE OR REPLACE FUNCTION public.brain_require_actor(p_actor text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'tenant scope required (actor unset)' USING ERRCODE = '42501';
  END IF;
  RETURN p_actor;
END;
$$;

-- ============================================
-- 1. memories RPCs
-- ============================================

CREATE OR REPLACE FUNCTION public.brain_list_memories(
  p_actor text,
  p_project_id uuid DEFAULT NULL,
  p_memory_types text[] DEFAULT NULL,
  p_scope text DEFAULT NULL,
  p_conversation_id uuid DEFAULT NULL,
  p_conversation_null boolean DEFAULT false,
  p_agent_slug text DEFAULT NULL,
  p_agent_mode text DEFAULT NULL,
  p_memory_namespace text DEFAULT NULL,
  p_ids uuid[] DEFAULT NULL,
  p_query text DEFAULT NULL,
  p_include_superseded boolean DEFAULT false,
  p_limit integer DEFAULT 50
)
RETURNS SETOF public.memories
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.*
    FROM public.memories m
   WHERE m.owner_id = actor
     AND (p_project_id IS NULL OR m.project_id = p_project_id)
     AND (p_memory_types IS NULL OR m.memory_type = ANY(p_memory_types))
     AND (p_scope IS NULL OR m.scope = p_scope)
     AND (p_conversation_id IS NULL OR m.conversation_id = p_conversation_id)
     AND (NOT p_conversation_null OR m.conversation_id IS NULL)
     AND (p_agent_slug IS NULL OR m.agent_slug = p_agent_slug)
     AND (p_agent_mode IS NULL OR m.agent_mode = p_agent_mode)
     AND (p_memory_namespace IS NULL OR m.memory_namespace = p_memory_namespace)
     AND (p_ids IS NULL OR m.id = ANY(p_ids))
     AND (p_query IS NULL OR p_query = '' OR m.content ILIKE ('%' || p_query || '%'))
     AND (p_include_superseded OR m.superseded_by IS NULL)
   ORDER BY m.created_at DESC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 1000));
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_upsert_memory(
  p_actor text,
  p_row jsonb
)
RETURNS SETOF public.memories
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.memories;
  v_agent_id uuid;
  v_project_id uuid;
  v_conversation_id uuid;
  v_agent_instance_id uuid;
  v_expires_at timestamptz;
  v_decided_at timestamptz;
  v_confidence real;
  v_metadata jsonb;
BEGIN
  IF p_row IS NULL THEN
    RAISE EXCEPTION 'memory row required' USING ERRCODE = '22023';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on memories' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);

  v_agent_id := NULLIF(p_row ->> 'agent_id', '')::uuid;
  v_project_id := NULLIF(p_row ->> 'project_id', '')::uuid;
  v_conversation_id := NULLIF(p_row ->> 'conversation_id', '')::uuid;
  v_agent_instance_id := NULLIF(p_row ->> 'agent_instance_id', '')::uuid;
  v_expires_at := (p_row ->> 'expires_at')::timestamptz;
  v_decided_at := (p_row ->> 'decided_at')::timestamptz;
  v_confidence := COALESCE((p_row ->> 'confidence')::real, 1.0);
  v_metadata := CASE
    WHEN p_row ? 'metadata' AND jsonb_typeof(p_row -> 'metadata') <> 'null'
      THEN p_row -> 'metadata'
    ELSE '{}'::jsonb
  END;

  BEGIN
    INSERT INTO public.memories (
      owner_id, agent_id, content, scope, source, source_id, reason, confidence,
      expires_at, supermemory_id, sync_status, project_id, conversation_id,
      agent_slug, memory_type, dedupe_key, metadata, agent_instance_id,
      memory_namespace, agent_mode, decided_at, scope_statement
    ) VALUES (
      actor, v_agent_id,
      COALESCE(p_row ->> 'content', ''),
      COALESCE(NULLIF(p_row ->> 'scope', ''), 'profile'),
      p_row ->> 'source', p_row ->> 'source_id', p_row ->> 'reason', v_confidence,
      v_expires_at, p_row ->> 'supermemory_id',
      COALESCE(NULLIF(p_row ->> 'sync_status', ''), 'pending'),
      v_project_id, v_conversation_id, p_row ->> 'agent_slug',
      COALESCE(NULLIF(p_row ->> 'memory_type', ''), 'agent_note'),
      p_row ->> 'dedupe_key', v_metadata, v_agent_instance_id,
      p_row ->> 'memory_namespace', p_row ->> 'agent_mode',
      v_decided_at, p_row ->> 'scope_statement'
    )
    ON CONFLICT (owner_id, project_id, agent_slug, memory_type, dedupe_key)
    WHERE dedupe_key IS NOT NULL
    DO UPDATE SET
      content = EXCLUDED.content,
      metadata = EXCLUDED.metadata,
      sync_status = EXCLUDED.sync_status,
      agent_instance_id = COALESCE(EXCLUDED.agent_instance_id, public.memories.agent_instance_id),
      memory_namespace = COALESCE(EXCLUDED.memory_namespace, public.memories.memory_namespace),
      agent_mode = COALESCE(EXCLUDED.agent_mode, public.memories.agent_mode),
      decided_at = COALESCE(EXCLUDED.decided_at, public.memories.decided_at),
      scope_statement = COALESCE(EXCLUDED.scope_statement, public.memories.scope_statement),
      updated_at = now()
    WHERE public.memories.owner_id = actor
    RETURNING * INTO result;
  EXCEPTION WHEN SQLSTATE '42P10' THEN
    INSERT INTO public.memories (
      owner_id, agent_id, content, scope, source, source_id, reason, confidence,
      expires_at, supermemory_id, sync_status, project_id, conversation_id,
      agent_slug, memory_type, dedupe_key, metadata, agent_instance_id,
      memory_namespace, agent_mode, decided_at, scope_statement
    ) VALUES (
      actor, v_agent_id,
      COALESCE(p_row ->> 'content', ''),
      COALESCE(NULLIF(p_row ->> 'scope', ''), 'profile'),
      p_row ->> 'source', p_row ->> 'source_id', p_row ->> 'reason', v_confidence,
      v_expires_at, p_row ->> 'supermemory_id',
      COALESCE(NULLIF(p_row ->> 'sync_status', ''), 'pending'),
      v_project_id, v_conversation_id, p_row ->> 'agent_slug',
      COALESCE(NULLIF(p_row ->> 'memory_type', ''), 'agent_note'),
      p_row ->> 'dedupe_key', v_metadata, v_agent_instance_id,
      p_row ->> 'memory_namespace', p_row ->> 'agent_mode',
      v_decided_at, p_row ->> 'scope_statement'
    )
    RETURNING * INTO result;
  END;

  RETURN NEXT result;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_memory(p_actor text, p_id uuid)
RETURNS SETOF public.memories
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.* FROM public.memories m
   WHERE m.id = p_id 
AND m.owner_id = actor
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_update_memory(
  p_actor text,
  p_id uuid,
  p_patch jsonb
)
RETURNS SETOF public.memories
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.memories;
BEGIN
  IF p_patch IS NULL THEN
    RAISE EXCEPTION 'memory patch required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.memories SET
    content = CASE WHEN p_patch ? 'content' THEN p_patch ->> 'content' ELSE content END,
    scope = CASE WHEN p_patch ? 'scope' THEN COALESCE(NULLIF(p_patch ->> 'scope', ''), scope) ELSE scope END,
    sync_status = CASE WHEN p_patch ? 'sync_status' THEN COALESCE(NULLIF(p_patch ->> 'sync_status', ''), sync_status) ELSE sync_status END,
    supermemory_id = CASE WHEN p_patch ? 'supermemory_id' THEN p_patch ->> 'supermemory_id' ELSE supermemory_id END,
    metadata = CASE WHEN p_patch ? 'metadata' AND jsonb_typeof(p_patch -> 'metadata') <> 'null' THEN p_patch -> 'metadata' ELSE metadata END,
    superseded_by = CASE WHEN p_patch ? 'superseded_by' THEN NULLIF(p_patch ->> 'superseded_by', '')::uuid ELSE superseded_by END,
    updated_at = COALESCE((p_patch ->> 'updated_at')::timestamptz, now())
  WHERE id = p_id AND owner_id = actor
  RETURNING * INTO result;
  IF FOUND THEN
    RETURN NEXT result;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_supersede_memory(
  p_actor text,
  p_old_id uuid,
  p_new_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  updated integer;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  IF NOT EXISTS (
    SELECT 1 FROM public.memories WHERE id = p_new_id AND owner_id = actor
  ) THEN
    RAISE EXCEPTION 'cross-tenant write denied on memories' USING ERRCODE = '42501';
  END IF;
  UPDATE public.memories
     SET superseded_by = p_new_id, updated_at = now()
   WHERE id = p_old_id
     AND owner_id = actor
     AND superseded_by IS NULL;
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_delete_memory(p_actor text, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  deleted integer;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  DELETE FROM public.memories WHERE id = p_id AND owner_id = actor;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_list_knowledge(
  p_actor text,
  p_project_id text DEFAULT NULL,
  p_category text DEFAULT NULL,
  p_verification_status text DEFAULT NULL,
  p_exclude_superseded boolean DEFAULT true,
  p_limit integer DEFAULT 20
)
RETURNS SETOF public.project_knowledge
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT k.*
    FROM public.project_knowledge k
   WHERE k.owner_id = actor
     AND (p_project_id IS NULL OR k.project_id = p_project_id)
     AND (p_category IS NULL OR k.category = p_category)
     AND (p_verification_status IS NULL OR k.verification_status = p_verification_status)
     AND (NOT p_exclude_superseded OR k.verification_status <> 'superseded')
   ORDER BY k.updated_at DESC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 1000));
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_knowledge(p_actor text, p_id text)
RETURNS SETOF public.project_knowledge
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT k.* FROM public.project_knowledge k
   WHERE k.id = p_id AND k.owner_id = actor
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_store_knowledge(
  p_actor text,
  p_row jsonb,
  p_supersede_id text DEFAULT NULL
)
RETURNS SETOF public.project_knowledge
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.project_knowledge;
  v_metadata jsonb;
BEGIN
  IF p_row IS NULL THEN
    RAISE EXCEPTION 'knowledge row required' USING ERRCODE = '22023';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on project_knowledge' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  v_metadata := CASE
    WHEN p_row ? 'metadata' AND jsonb_typeof(p_row -> 'metadata') <> 'null'
      THEN p_row -> 'metadata'
    ELSE '{}'::jsonb
  END;

  INSERT INTO public.project_knowledge (
    id, owner_id, project_id, category, content, source_type,
    source_reference, source_revision, confidence, verification_status,
    expires_at, superseded_by, metadata
  ) VALUES (
    COALESCE(p_row ->> 'id', gen_random_uuid()::text),
    actor,
    p_row ->> 'project_id',
    p_row ->> 'category',
    p_row ->> 'content',
    p_row ->> 'source_type',
    p_row ->> 'source_reference',
    p_row ->> 'source_revision',
    COALESCE((p_row ->> 'confidence')::real, 0.5),
    COALESCE(NULLIF(p_row ->> 'verification_status', ''), 'unverified'),
    (p_row ->> 'expires_at')::timestamptz,
    NULL,
    v_metadata
  )
  RETURNING * INTO result;

  IF p_supersede_id IS NOT NULL AND p_supersede_id <> '' THEN
    UPDATE public.project_knowledge
       SET verification_status = 'superseded',
           superseded_by = result.id,
           updated_at = now()
     WHERE id = p_supersede_id
       AND owner_id = actor
       AND project_id = result.project_id;
  END IF;

  RETURN NEXT result;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_update_knowledge(
  p_actor text,
  p_id text,
  p_patch jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  updated integer;
BEGIN
  IF p_patch IS NULL THEN
    RAISE EXCEPTION 'knowledge patch required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.project_knowledge SET
    verification_status = CASE
      WHEN p_patch ? 'verification_status'
        THEN COALESCE(NULLIF(p_patch ->> 'verification_status', ''), verification_status)
      ELSE verification_status
    END,
    superseded_by = CASE
      WHEN p_patch ? 'superseded_by' THEN p_patch ->> 'superseded_by'
      ELSE superseded_by
    END,
    updated_at = COALESCE((p_patch ->> 'updated_at')::timestamptz, now())
  WHERE id = p_id AND owner_id = actor;
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_mark_all_knowledge_stale(
  p_actor text,
  p_project_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  updated integer;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.project_knowledge
     SET verification_status = 'stale', updated_at = now()
   WHERE owner_id = actor
     AND project_id = p_project_id
     AND verification_status = 'verified';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_delete_knowledge(p_actor text, p_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  deleted integer;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  DELETE FROM public.project_knowledge WHERE id = p_id AND owner_id = actor;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_create_conversation(
  p_actor text,
  p_row jsonb
)
RETURNS SETOF public.studio_conversations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.studio_conversations;
BEGIN
  IF p_row IS NULL THEN
    RAISE EXCEPTION 'conversation row required' USING ERRCODE = '22023';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on studio_conversations' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  INSERT INTO public.studio_conversations (
    owner_id, project_id, title, active_agent_slug, active_agent_mode,
    revision
  ) VALUES (
    actor,
    (p_row ->> 'project_id')::uuid,
    p_row ->> 'title',
    COALESCE(NULLIF(p_row ->> 'active_agent_slug', ''), 'litt'),
    COALESCE(NULLIF(p_row ->> 'active_agent_mode', ''), 'standard'),
    COALESCE((p_row ->> 'revision')::bigint, 1)
  )
  RETURNING * INTO result;
  RETURN NEXT result;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_list_conversations(
  p_actor text,
  p_project_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS SETOF public.studio_conversations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT c.*
    FROM public.studio_conversations c
   WHERE c.owner_id = actor
     AND c.archived_at IS NULL
     AND (p_project_id IS NULL OR c.project_id = p_project_id)
   ORDER BY c.updated_at DESC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_conversation(p_actor text, p_id uuid)
RETURNS SETOF public.studio_conversations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT c.* FROM public.studio_conversations c
   WHERE c.id = p_id AND c.owner_id = actor
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_update_conversation(
  p_actor text,
  p_id uuid,
  p_patch jsonb,
  p_expected_revision bigint DEFAULT NULL,
  p_match_revision bigint DEFAULT NULL
)
RETURNS SETOF public.studio_conversations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.studio_conversations;
BEGIN
  IF p_patch IS NULL THEN
    RAISE EXCEPTION 'conversation patch required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.studio_conversations SET
    title = CASE WHEN p_patch ? 'title' THEN p_patch ->> 'title' ELSE title END,
    active_agent_slug = CASE
      WHEN p_patch ? 'active_agent_slug'
        THEN COALESCE(NULLIF(p_patch ->> 'active_agent_slug', ''), active_agent_slug)
      ELSE active_agent_slug
    END,
    active_agent_mode = CASE
      WHEN p_patch ? 'active_agent_mode'
        THEN COALESCE(NULLIF(p_patch ->> 'active_agent_mode', ''), active_agent_mode)
      ELSE active_agent_mode
    END,
    revision = CASE
      WHEN p_patch ? 'revision'
        THEN COALESCE((p_patch ->> 'revision')::bigint, revision)
      ELSE revision
    END,
    updated_at = CASE
      WHEN p_patch ? 'updated_at'
        THEN COALESCE((p_patch ->> 'updated_at')::timestamptz, updated_at)
      ELSE updated_at
    END,
    archived_at = CASE
      WHEN p_patch ? 'archived_at' THEN NULLIF(p_patch ->> 'archived_at', '')::timestamptz
      ELSE archived_at
    END,
    project_id = CASE
      WHEN p_patch ? 'project_id'
        THEN COALESCE(NULLIF(p_patch ->> 'project_id', '')::uuid, project_id)
      ELSE project_id
    END
  WHERE id = p_id
    AND owner_id = actor
    AND (p_expected_revision IS NULL OR revision = p_expected_revision)
    AND (p_match_revision IS NULL OR revision = p_match_revision)
  RETURNING * INTO result;
  IF FOUND THEN
    -- Confirmed project rebind: move the conversation's messages with it,
    -- in the same transaction. Leaving them on the old project_id makes
    -- brain_enforce_message_parent_owner reject every later message
    -- update (status-only writes, FK SET NULL agent cleanup). Actor is
    -- already set to the owner above, so the tenant-owner trigger passes,
    -- and the conversation row already carries the new project_id, so
    -- the parent-owner trigger passes for the synced messages. Scoped to
    -- this conversation + owner; also heals rows mismatched by a rebind
    -- that predates this sync when the rebind is re-issued.
    IF p_patch ? 'project_id' THEN
      UPDATE public.studio_conversation_messages
         SET project_id = result.project_id
       WHERE conversation_id = p_id
         AND owner_id = actor
         AND project_id IS DISTINCT FROM result.project_id;
    END IF;
    RETURN NEXT result;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_count_project_messages(
  p_actor text,
  p_project_id uuid
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  total bigint;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  SELECT count(*)
    INTO total
    FROM public.studio_conversation_messages m
    JOIN public.studio_conversations c
      ON c.id = m.conversation_id
     AND c.owner_id = actor
   WHERE c.owner_id = actor
     AND c.project_id = p_project_id
     AND m.owner_id = actor;
  RETURN total;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_insert_message(
  p_actor text,
  p_row jsonb
)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  result public.studio_conversation_messages;
  v_sources jsonb;
BEGIN
  IF p_row IS NULL THEN
    RAISE EXCEPTION 'message row required' USING ERRCODE = '22023';
  END IF;
  IF (p_row ->> 'owner_id') IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'cross-tenant write denied on studio_conversation_messages' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  v_sources := CASE
    WHEN p_row ? 'sources' AND jsonb_typeof(p_row -> 'sources') <> 'null'
      THEN p_row -> 'sources'
    ELSE NULL
  END;

  INSERT INTO public.studio_conversation_messages (
    conversation_id, owner_id, project_id, role, agent_slug, agent_mode,
    agent_instance_id, content, status, parent_message_id,
    regeneration_of_message_id, client_request_id, sources
  ) VALUES (
    (p_row ->> 'conversation_id')::uuid,
    actor,
    (p_row ->> 'project_id')::uuid,
    p_row ->> 'role',
    p_row ->> 'agent_slug',
    p_row ->> 'agent_mode',
    NULLIF(p_row ->> 'agent_instance_id', '')::uuid,
    COALESCE(p_row ->> 'content', ''),
    COALESCE(NULLIF(p_row ->> 'status', ''), 'pending'),
    NULLIF(p_row ->> 'parent_message_id', '')::uuid,
    NULLIF(p_row ->> 'regeneration_of_message_id', '')::uuid,
    p_row ->> 'client_request_id',
    v_sources
  )
  RETURNING * INTO result;
  RETURN NEXT result;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_message_by_client_request(
  p_actor text,
  p_conversation_id uuid,
  p_client_request_id text
)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.* FROM public.studio_conversation_messages m
   WHERE m.owner_id = actor
     AND m.conversation_id = p_conversation_id
     AND m.client_request_id = p_client_request_id
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_list_messages(
  p_actor text,
  p_conversation_id uuid,
  p_limit integer DEFAULT 500
)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT recent.* FROM (
    SELECT m.* FROM public.studio_conversation_messages m
     WHERE m.owner_id = actor
       AND m.conversation_id = p_conversation_id
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000))
  ) recent
  ORDER BY recent.created_at ASC, recent.id ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_message(p_actor text, p_id uuid)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.* FROM public.studio_conversation_messages m
   WHERE m.id = p_id AND m.owner_id = actor
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_awaiting_approval_message(
  p_actor text,
  p_conversation_id uuid
)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.* FROM public.studio_conversation_messages m
   WHERE m.owner_id = actor
     AND m.conversation_id = p_conversation_id
     AND m.role = 'assistant'
     AND m.status = 'awaiting_approval'
   ORDER BY m.created_at DESC
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_get_active_assistant_message(
  p_actor text,
  p_conversation_id uuid,
  p_parent_message_id uuid
)
RETURNS SETOF public.studio_conversation_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  RETURN QUERY
  SELECT m.* FROM public.studio_conversation_messages m
   WHERE m.owner_id = actor
     AND m.conversation_id = p_conversation_id
     AND m.role = 'assistant'
     AND (m.parent_message_id = p_parent_message_id
          OR m.regeneration_of_message_id = p_parent_message_id)
   ORDER BY m.created_at DESC
   LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_update_message(
  p_actor text,
  p_id uuid,
  p_patch jsonb,
  p_status_guard text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  updated integer;
BEGIN
  IF p_patch IS NULL THEN
    RAISE EXCEPTION 'message patch required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.studio_conversation_messages SET
    status = CASE WHEN p_patch ? 'status' THEN p_patch ->> 'status' ELSE status END,
    content = CASE WHEN p_patch ? 'content' THEN p_patch ->> 'content' ELSE content END,
    sources = CASE
      WHEN p_patch ? 'sources' THEN
        CASE WHEN jsonb_typeof(p_patch -> 'sources') = 'null' THEN NULL ELSE p_patch -> 'sources' END
      ELSE sources
    END,
    updated_at = COALESCE((p_patch ->> 'updated_at')::timestamptz, now())
  WHERE id = p_id
    AND owner_id = actor
    AND (p_status_guard IS NULL OR status = p_status_guard);
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_count_conversation_messages(
  p_actor text,
  p_conversation_id uuid
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_actor);
  total bigint;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  SELECT count(*)
    INTO total
    FROM public.studio_conversation_messages m
    JOIN public.studio_conversations c
      ON c.id = m.conversation_id
     AND c.owner_id = actor
   WHERE m.owner_id = actor
     AND m.conversation_id = p_conversation_id;
  RETURN total;
END;
$$;

CREATE OR REPLACE FUNCTION public.try_increment_conversation_revision(
  p_conversation_id uuid,
  p_owner_id text,
  p_expected_revision bigint
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_require_actor(p_owner_id);
  new_revision bigint;
BEGIN
  PERFORM set_config('app.current_user_id', actor, true);
  UPDATE public.studio_conversations
     SET revision = revision + 1
   WHERE id = p_conversation_id
     AND owner_id = actor
     AND revision = p_expected_revision
  RETURNING revision INTO new_revision;
  RETURN new_revision;
END;
$$;

DO $$
DECLARE
  fn record;
  legacy text;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN (
         'brain_require_actor',
         'brain_list_memories', 'brain_upsert_memory', 'brain_get_memory',
         'brain_update_memory', 'brain_supersede_memory', 'brain_delete_memory',
         'brain_list_knowledge', 'brain_get_knowledge', 'brain_store_knowledge',
         'brain_update_knowledge', 'brain_mark_all_knowledge_stale', 'brain_delete_knowledge',
         'brain_create_conversation', 'brain_list_conversations', 'brain_get_conversation',
         'brain_update_conversation', 'brain_count_project_messages',
         'brain_insert_message', 'brain_get_message_by_client_request',
         'brain_list_messages', 'brain_get_message', 'brain_get_awaiting_approval_message',
         'brain_get_active_assistant_message', 'brain_update_message',
         'brain_count_conversation_messages', 'try_increment_conversation_revision'
       )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.sig);
  END LOOP;

  FOREACH legacy IN ARRAY ARRAY[
    'memories',
    'project_knowledge',
    'studio_conversations',
    'studio_conversation_messages'
  ]
  LOOP
    IF to_regclass(format('public.%I', legacy)) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role',
        legacy
      );
      EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM service_role', legacy);
    END IF;
  END LOOP;
END;
$$;

-- Upgrade-path re-assertion of the phase-1 trigger functions.
-- 20261225130000 may already be recorded as applied with the pre-fix
-- bodies (no FK ON DELETE SET NULL allowance in
-- brain_enforce_tenant_owner, no pre-existing-mismatch allowance in
-- brain_enforce_message_parent_owner); a migration runner will not
-- re-run a recorded migration, so attaching those old bodies to the
-- legacy tables below would keep agent removal failing on upgrade.
-- This last migration therefore CREATE OR REPLACEs the corrected
-- bodies — byte-identical to 20261225130000 — before attaching them.
-- Helpers are re-asserted too so this file is self-sufficient if
-- 20261225130000 was only partially applied by hand.

CREATE OR REPLACE FUNCTION public.brain_current_actor()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '');
$$;

CREATE OR REPLACE FUNCTION public.brain_tenant_guard_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(current_setting('app.tenant_guard_bypass', true), 'off') = 'on';
$$;

CREATE OR REPLACE FUNCTION public.brain_enforce_tenant_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  actor text := public.brain_current_actor();
BEGIN
  -- Explicit maintenance bypass only (transaction-local, off by default).
  IF public.brain_tenant_guard_enabled() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- FK ON DELETE SET NULL maintenance (agent removal): an UPDATE that
  -- only nulls agent reference columns, owner unchanged, is not a
  -- tenant write and must not roll back the parent delete. Each FK
  -- fires its own UPDATE, so a table with two agent references
  -- (memories.agent_id + agent_instance_id) nulls one column per
  -- update; allow each column to be nulled or left unchanged.
  IF actor IS NULL AND TG_OP = 'UPDATE' AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id
     AND (to_jsonb(NEW) - 'agent_id' - 'agent_instance_id' - 'updated_at')
       = (to_jsonb(OLD) - 'agent_id' - 'agent_instance_id' - 'updated_at')
     AND ((to_jsonb(NEW)->>'agent_id') IS NULL
          OR (to_jsonb(NEW)->>'agent_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->>'agent_id'))
     AND ((to_jsonb(NEW)->>'agent_instance_id') IS NULL
          OR (to_jsonb(NEW)->>'agent_instance_id') IS NOT DISTINCT FROM (to_jsonb(OLD)->>'agent_instance_id'))
     AND ((to_jsonb(OLD)->>'agent_id') IS NOT NULL
          OR (to_jsonb(OLD)->>'agent_instance_id') IS NOT NULL) THEN
    RETURN NEW;
  END IF;

  IF actor IS NULL THEN
    RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=<unset>', TG_TABLE_NAME, TG_OP;
    RAISE EXCEPTION 'tenant scope required on % (set app.current_user_id; service-role bypass is not a tenant grant)', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.owner_id IS NULL OR NEW.owner_id <> actor THEN
      RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=% row_owner=%', TG_TABLE_NAME, TG_OP, actor, NEW.owner_id;
      RAISE EXCEPTION 'cross-tenant write denied on %', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.owner_id IS NULL OR OLD.owner_id <> actor THEN
      RAISE WARNING 'brain tenant-guard denial: table=% op=% actor=% row_owner=%', TG_TABLE_NAME, TG_OP, actor, OLD.owner_id;
      RAISE EXCEPTION 'cross-tenant mutation denied on %', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE OR REPLACE FUNCTION public.brain_enforce_message_parent_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  parent_owner text;
  parent_project uuid;
BEGIN
  IF public.brain_tenant_guard_enabled() THEN
    RETURN NEW;
  END IF;
  SELECT owner_id, project_id INTO parent_owner, parent_project
    FROM public.studio_conversations
   WHERE id = NEW.conversation_id;
  IF parent_owner IS NULL THEN
    RAISE EXCEPTION 'message references missing conversation' USING ERRCODE = '23503';
  END IF;
  IF NEW.owner_id <> parent_owner THEN
    RAISE WARNING 'brain tenant-guard denial: message owner % <> conversation owner %', NEW.owner_id, parent_owner;
    RAISE EXCEPTION 'message owner does not match conversation owner' USING ERRCODE = '42501';
  END IF;
  IF NEW.project_id IS DISTINCT FROM parent_project THEN
    -- Pre-existing mismatch, untouched by this update: a conversation
    -- rebind (brain_update_conversation) that predates the message-sync
    -- fix left messages on the old project_id. Owner already matched the
    -- parent above, and conversation_id/owner_id/project_id are all
    -- unchanged, so this is a status/content update or FK ON DELETE
    -- SET NULL cleanup (agent_instance_id) on a legacy row — allow it
    -- rather than bricking the row or rolling back the agent delete.
    -- INTRODUCING a mismatch (INSERT, or an UPDATE that changes any of
    -- conversation_id/owner_id/project_id into a mismatch) still fails.
    IF TG_OP = 'UPDATE'
       AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
       AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id
       AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id THEN
      RETURN NEW;
    END IF;
    RAISE WARNING 'brain tenant-guard denial: message project % <> conversation project %', NEW.project_id, parent_project;
    RAISE EXCEPTION 'message project does not match conversation project' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Re-attach the parent-owner trigger too (idempotent; covers a
-- hand-applied 20261225130000 that created the function but not the
-- trigger). Guarded for databases missing the messages table.
DO $$
BEGIN
  IF to_regclass('public.studio_conversation_messages') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_brain_message_parent_owner ON public.studio_conversation_messages;
    CREATE TRIGGER trg_brain_message_parent_owner
      BEFORE INSERT OR UPDATE ON public.studio_conversation_messages
      FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_message_parent_owner();
  END IF;
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'memories',
    'project_knowledge',
    'studio_conversations',
    'studio_conversation_messages'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_brain_tenant_owner ON public.%I', t);
      EXECUTE format(
        'CREATE TRIGGER trg_brain_tenant_owner BEFORE INSERT OR UPDATE OR DELETE ON public.%I ' ||
        'FOR EACH ROW EXECUTE FUNCTION public.brain_enforce_tenant_owner()',
        t
      );
    END IF;
  END LOOP;
END;
$$;

-- Confirmed project rebind: the immutable-fields triggers (20260728210000)
-- block every project_id change, including the user-confirmed rebind the
-- messages route persists through brain_update_conversation (which sets
-- app.current_user_id to the owner) and that RPC's sync of the
-- conversation's messages to the new project_id. Allow that one
-- actor-scoped change on both tables; owner_id stays immutable and
-- direct updates without actor still fail. The parent-owner trigger
-- still constrains a message's project_id to its conversation's.
DO $$
BEGIN
  IF to_regprocedure('public.studio_conversations_immutable_fields()') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.studio_conversations_immutable_fields()
      RETURNS TRIGGER AS $body$
      BEGIN
        IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
          RAISE EXCEPTION 'Cannot modify owner_id on studio_conversations (immutable)';
        END IF;
        IF NEW.project_id IS DISTINCT FROM OLD.project_id
           AND NULLIF(current_setting('app.current_user_id', true), '') IS DISTINCT FROM OLD.owner_id THEN
          RAISE EXCEPTION 'Cannot modify project_id on studio_conversations (immutable)';
        END IF;
        RETURN NEW;
      END;
      $body$ LANGUAGE plpgsql
    $fn$;
  END IF;
  IF to_regprocedure('public.studio_messages_immutable_fields()') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.studio_messages_immutable_fields()
      RETURNS TRIGGER AS $body$
      BEGIN
        IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
          RAISE EXCEPTION 'Cannot modify owner_id on studio_conversation_messages (immutable)';
        END IF;
        IF NEW.project_id IS DISTINCT FROM OLD.project_id
           AND NULLIF(current_setting('app.current_user_id', true), '') IS DISTINCT FROM OLD.owner_id THEN
          RAISE EXCEPTION 'Cannot modify project_id on studio_conversation_messages (immutable)';
        END IF;
        RETURN NEW;
      END;
      $body$ LANGUAGE plpgsql
    $fn$;
  END IF;
END;
$$;
