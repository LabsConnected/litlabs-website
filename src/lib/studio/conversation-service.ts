import { supabaseAdmin } from "@/lib/supabase";
import {
  legacyCreateConversation,
  legacyListConversations,
  legacyGetConversation,
  legacyUpdateConversation,
  legacyCountConversationMessages,
  legacyInsertMessage,
  legacyGetMessageByClientRequest,
  legacyListMessages,
  legacyGetMessage,
  legacyUpdateMessage,
  legacyGetAwaitingApprovalMessage,
  legacyGetActiveAssistantMessage,
} from "@/lib/brain/legacy-tenant-store";
import { resolveProject } from "./project-resolver";
import { MAX_MESSAGE_SOURCES, sourceUrlDedupeKey } from "@/lib/litt-intelligence/search-sources";
import type { TenantQueryBuilder } from "@/lib/brain/tenant-isolation";
import type { Conversation, ConversationMessage, AgentSlug, AgentMode, MessageStatus, MessageSource } from "./types";

interface DbConversation {
  id: string;
  owner_id: string;
  project_id: string;
  title: string | null;
  active_agent_slug: AgentSlug;
  active_agent_mode: AgentMode | null;
  agent_instance_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

interface DbMessage {
  id: string;
  conversation_id: string;
  owner_id: string;
  project_id: string;
  role: string;
  agent_slug: AgentSlug | null;
  agent_mode: AgentMode | null;
  agent_instance_id: string | null;
  content: string;
  status: string;
  parent_message_id: string | null;
  regeneration_of_message_id: string | null;
  client_request_id: string | null;
  /** jsonb — untrusted shape at rest; sanitized in mapMessage. */
  sources?: unknown;
  /**
   * jsonb — untrusted shape at rest; sanitized in mapMessage. The
   * column is additive and may not exist yet (rows then carry no
   * key): check verdicts are re-attached at read time by the
   * messages GET from the action run's durable events, so a missing
   * column degrades to that read-back, never to a lost verdict.
   */
  tool_activity?: unknown;
  created_at: string;
  updated_at: string;
}

/**
 * Stored sources are jsonb written by this service, but the column is
 * additive (migration 20261203000000) and rows may predate it or hold
 * a partial write — keep only well-formed {title, url} entries and
 * degrade to null rather than letting a malformed value break the
 * message list.
 */
function sanitizeMessageSources(value: unknown): MessageSource[] | null {
  if (!Array.isArray(value)) return null;
  const sources: MessageSource[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { title, url, imageUrl, imageAlt, imageCredit } = entry as {
      title?: unknown;
      url?: unknown;
      imageUrl?: unknown;
      imageAlt?: unknown;
      imageCredit?: unknown;
    };
    if (typeof title !== "string" || typeof url !== "string" || !url) continue;
    // Only linkable http(s) sources survive a reload, duplicates of
    // the same page collapse (tracking params / trailing slash /
    // www spelling), and the list caps at the same five the live
    // turn showed — stored jsonb must not resurrect a longer or
    // duplicated Sources list than the answer ever carried.
    const key = sourceUrlDedupeKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    sources.push({
      title,
      url,
      ...(typeof imageUrl === "string" && imageUrl.startsWith("https://")
        ? {
            imageUrl,
            ...(typeof imageAlt === "string" ? { imageAlt } : {}),
            ...(typeof imageCredit === "string" ? { imageCredit } : {}),
          }
        : {}),
    });
    if (sources.length >= MAX_MESSAGE_SOURCES) break;
  }
  return sources.length > 0 ? sources : null;
}

/**
 * Stored tool activity is jsonb written by this service, but the
 * column is additive and rows may predate it or hold a partial
 * write — keep only well-formed {toolId, summary} records (success
 * only when boolean) and degrade to null rather than letting a
 * malformed value break the message list or fake a verdict.
 */
function sanitizeToolActivity(
  value: unknown,
): ConversationMessage["toolActivity"] {
  if (!Array.isArray(value)) return null;
  const records: NonNullable<ConversationMessage["toolActivity"]> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { toolId, success, summary } = entry as {
      toolId?: unknown;
      success?: unknown;
      summary?: unknown;
    };
    if (typeof toolId === "string" && toolId && typeof summary === "string") {
      records.push({
        toolId,
        ...(typeof success === "boolean" ? { success } : {}),
        summary,
      });
    }
  }
  return records.length > 0 ? records : null;
}

function mapConversation(row: DbConversation): Conversation {
  return {
    id: row.id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    title: row.title,
    activeAgentSlug: row.active_agent_slug,
    activeAgentMode: row.active_agent_mode ?? "standard",
    agentInstanceId: row.agent_instance_id ?? null,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

function mapMessage(row: DbMessage): ConversationMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    role: row.role as ConversationMessage["role"],
    agentSlug: row.agent_slug,
    agentMode: (row.agent_mode as AgentMode | null) ?? null,
    agentInstanceId: row.agent_instance_id ?? null,
    content: row.content,
    status: row.status as MessageStatus,
    parentMessageId: row.parent_message_id,
    regenerationOfMessageId: row.regeneration_of_message_id,
    clientRequestId: row.client_request_id,
    sources: sanitizeMessageSources(row.sources),
    toolActivity: sanitizeToolActivity(row.tool_activity),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create a conversation. The server generates the ID and sets ownership.
 * The caller cannot supply owner_id or revision.
 */
export async function createConversation(
  ownerId: string,
  projectId: string,
  title: string | null,
  activeAgentSlug: AgentSlug,
): Promise<Conversation | null> {
  // Validate that the user owns the project before creating a conversation
  const project = await resolveProject(ownerId, projectId);
  if (!project) return null;

  const createViaRpc = await legacyCreateConversation(supabaseAdmin, ownerId, {
    owner_id: ownerId,
    project_id: projectId,
    title,
    active_agent_slug: activeAgentSlug,
    revision: 1,
  });
  if (createViaRpc.handled) {
    if (createViaRpc.error || !createViaRpc.data) return null;
    return mapConversation(createViaRpc.data as unknown as DbConversation);
  }

  const { data, error } = await supabaseAdmin
    .from("studio_conversations")
    .insert({
      owner_id: ownerId,
      project_id: projectId,
      title,
      active_agent_slug: activeAgentSlug,
      revision: 1,
    })
    .select()
    .single();

  if (error || !data) return null;
  return mapConversation(data as DbConversation);
}

/**
 * List conversations for a user, optionally filtered by project.
 * Always scoped by owner_id.
 */
export async function listConversations(
  ownerId: string,
  projectId?: string,
): Promise<Conversation[]> {
  const listViaRpc = await legacyListConversations(supabaseAdmin, ownerId, {
    projectId: projectId ?? null,
    limit: 100,
  });
  if (listViaRpc.handled) {
    if (listViaRpc.error) return [];
    return ((listViaRpc.data ?? []) as unknown as DbConversation[]).map(mapConversation);
  }

  let query = supabaseAdmin
    .from("studio_conversations")
    .select("*")
    .eq("owner_id", ownerId)
    .is("archived_at", null)
    .order("updated_at", { ascending: false })
    .limit(100);

  if (projectId) {
    query = query.eq("project_id", projectId);
  }

  const { data, error } = await query;
  if (error || !data) return [];
  return (data as DbConversation[]).map(mapConversation);
}

/**
 * Placeholder titles minted by eager creation paths ("New Chat" /
 * "New worktab"). A conversation carrying one has never been given a
 * real name — contrast voice-call conversations, which always carry a
 * real "Voice call — …" title.
 */
export function isPlaceholderConversationTitle(title: string | null | undefined): boolean {
  if (title === null || title === undefined) return true;
  const trimmed = title.trim();
  return trimmed === "" || trimmed === "New conversation";
}

/** How many candidate conversations to emptiness-check per lookup. */
const REUSE_CANDIDATE_LIMIT = 10;

async function countConversationMessages(conversationId: string, ownerId: string): Promise<number> {
  const countViaRpc = await legacyCountConversationMessages(supabaseAdmin, ownerId, conversationId);
  if (countViaRpc.handled) {
    if (countViaRpc.error || countViaRpc.data === null || countViaRpc.data === undefined) {
      return Number.POSITIVE_INFINITY;
    }
    const count = Number(countViaRpc.data);
    return Number.isFinite(count) ? count : Number.POSITIVE_INFINITY;
  }
  const { count, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("id", { count: "exact", head: true })
    .eq("conversation_id", conversationId)
    .eq("owner_id", ownerId);
  // Unknown counts as non-empty: never reuse on uncertainty.
  if (error || count === null) return Number.POSITIVE_INFINITY;
  return count;
}

/**
 * Find an existing conversation that a fresh "New Chat" may focus
 * instead of minting another record: same owner + project, not
 * archived, placeholder title, ZERO messages, and — when given — the
 * requested agent slug, so surfaces never adopt each other's shells.
 * Most recently updated wins (listConversations ordering). Returns
 * null when nothing qualifies. Read-only: nothing is created, deleted,
 * or migrated here.
 */
export async function findReusableEmptyConversation(
  ownerId: string,
  projectId: string,
  options?: { activeAgentSlug?: AgentSlug },
): Promise<Conversation | null> {
  const conversations = await listConversations(ownerId, projectId);
  let checked = 0;
  for (const conversation of conversations) {
    if (checked >= REUSE_CANDIDATE_LIMIT) break;
    if (!isPlaceholderConversationTitle(conversation.title)) continue;
    if (options?.activeAgentSlug && conversation.activeAgentSlug !== options.activeAgentSlug) continue;
    checked++;
    if ((await countConversationMessages(conversation.id, ownerId)) === 0) return conversation;
  }
  return null;
}

/**
 * Get a single conversation, scoped by owner_id.
 * Returns null if not found or not owned by the user.
 */
export async function getConversation(
  conversationId: string,
  ownerId: string,
): Promise<Conversation | null> {
  const getViaRpc = await legacyGetConversation(supabaseAdmin, ownerId, conversationId);
  if (getViaRpc.handled) {
    if (getViaRpc.error || !getViaRpc.data) return null;
    return mapConversation(getViaRpc.data as unknown as DbConversation);
  }
  const { data, error } = await supabaseAdmin
    .from("studio_conversations")
    .select("*")
    .eq("id", conversationId)
    .eq("owner_id", ownerId)
    .single();

  if (error || !data) return null;
  return mapConversation(data as DbConversation);
}

/**
 * Update a conversation with optimistic revision control.
 * The query scopes by id, owner_id, AND expected revision.
 * If the revision is stale, no row is returned → 409 conflict.
 */
export async function updateConversation(
  conversationId: string,
  ownerId: string,
  expectedRevision: number,
  patch: { title?: string | null; activeAgentSlug?: AgentSlug },
): Promise<{ conversation: Conversation | null; conflict: boolean }> {
  const updateData: Record<string, unknown> = {
    revision: expectedRevision + 1,
    updated_at: new Date().toISOString(),
  };

  if (patch.title !== undefined) updateData.title = patch.title;
  if (patch.activeAgentSlug !== undefined) updateData.active_agent_slug = patch.activeAgentSlug;

  const updateViaRpc = await legacyUpdateConversation(
    supabaseAdmin,
    ownerId,
    conversationId,
    updateData,
    { expectedRevision },
  );
  if (updateViaRpc.handled) {
    if (updateViaRpc.error || !updateViaRpc.data) {
      const existing = await getConversation(conversationId, ownerId);
      if (existing) return { conversation: null, conflict: true };
      return { conversation: null, conflict: false };
    }
    return {
      conversation: mapConversation(updateViaRpc.data as unknown as DbConversation),
      conflict: false,
    };
  }

  const { data, error } = await supabaseAdmin
    .from("studio_conversations")
    .update(updateData)
    .eq("id", conversationId)
    .eq("owner_id", ownerId)
    .eq("revision", expectedRevision)
    .select()
    .single();

  if (error || !data) {
    // Check if the conversation exists but with a different revision
    const existing = await getConversation(conversationId, ownerId);
    if (existing) {
      return { conversation: null, conflict: true };
    }
    return { conversation: null, conflict: false };
  }

  return { conversation: mapConversation(data as DbConversation), conflict: false };
}

/**
 * Archive a conversation (soft delete). Scoped by owner_id.
 */
export async function archiveConversation(
  conversationId: string,
  ownerId: string,
): Promise<boolean> {
  const patch = {
    archived_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const archiveViaRpc = await legacyUpdateConversation(supabaseAdmin, ownerId, conversationId, patch);
  // No matching row returns an empty set with NO error — that is a
  // failed archive, never a success.
  if (archiveViaRpc.handled) return !archiveViaRpc.error && archiveViaRpc.data != null;
  const { data, error } = await supabaseAdmin
    .from("studio_conversations")
    .update({
      archived_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", conversationId)
    .eq("owner_id", ownerId)
    .select("id");

  return !error && Array.isArray(data) && data.length > 0;
}

async function getMessageByClientRequestId(
  ownerId: string,
  conversationId: string,
  clientRequestId: string,
): Promise<ConversationMessage | null> {
  const existingViaRpc = await legacyGetMessageByClientRequest(
    supabaseAdmin,
    ownerId,
    conversationId,
    clientRequestId,
  );
  if (existingViaRpc.handled) {
    if (!existingViaRpc.error && existingViaRpc.data) {
      return mapMessage(existingViaRpc.data as unknown as DbMessage);
    }
    return null;
  }
  const { data: existing } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("conversation_id", conversationId)
    .eq("client_request_id", clientRequestId)
    .limit(1);
  if (existing && existing.length > 0) {
    return mapMessage(existing[0] as DbMessage);
  }
  return null;
}

/**
 * Insert a message. The server generates the ID and sets ownership.
 * Checks for idempotency via client_request_id.
 */
export async function insertMessage(
  message: {
    conversationId: string;
    ownerId: string;
    projectId: string;
    role: ConversationMessage["role"];
    agentSlug?: AgentSlug | null;
    agentMode?: AgentMode | null;
    agentInstanceId?: string | null;
    content: string;
    status?: MessageStatus;
    parentMessageId?: string | null;
    regenerationOfMessageId?: string | null;
    clientRequestId?: string | null;
    /** Web sources behind the answer (fast-path tool answers insert complete). */
    sources?: MessageSource[] | null;
  },
): Promise<{ message: ConversationMessage | null; duplicate: boolean; error?: string }> {
  // Check for existing message with same client_request_id (idempotency)
  if (message.clientRequestId) {
    const existing = await getMessageByClientRequestId(
      message.ownerId,
      message.conversationId,
      message.clientRequestId,
    );
    if (existing) return { message: existing, duplicate: true };
  }

  // A concurrent send with the same client_request_id can win the
  // unique index between the check above and the insert below. The
  // loser's 23505 is a duplicate, not a failure: resolve it to the
  // winner's row so retries reconcile instead of erroring.
  const resolveUniqueViolation = async (
    error: { code?: string; message?: string } | null | undefined,
  ): Promise<{ message: ConversationMessage; duplicate: true } | null> => {
    if (!message.clientRequestId || error?.code !== "23505") return null;
    const winner = await getMessageByClientRequestId(
      message.ownerId,
      message.conversationId,
      message.clientRequestId,
    );
    return winner ? { message: winner, duplicate: true } : null;
  };

  const insertPayload: Record<string, unknown> = {
    conversation_id: message.conversationId,
    owner_id: message.ownerId,
    project_id: message.projectId,
    role: message.role,
    content: message.content,
    status: message.status ?? "pending",
  };

  if (message.agentSlug != null) {
    insertPayload.agent_slug = message.agentSlug;
  }
  if (message.agentMode != null) {
    insertPayload.agent_mode = message.agentMode;
  }
  if (message.agentInstanceId != null) {
    insertPayload.agent_instance_id = message.agentInstanceId;
  }
  if (message.parentMessageId != null) {
    insertPayload.parent_message_id = message.parentMessageId;
  }
  if (message.regenerationOfMessageId != null) {
    insertPayload.regeneration_of_message_id = message.regenerationOfMessageId;
  }
  if (message.clientRequestId != null) {
    insertPayload.client_request_id = message.clientRequestId;
  }
  if (message.sources != null) {
    insertPayload.sources = message.sources;
  }

  const insertViaRpc = await legacyInsertMessage(supabaseAdmin, message.ownerId, insertPayload);
  if (insertViaRpc.handled) {
    if (insertViaRpc.error || !insertViaRpc.data) {
      const duplicate = await resolveUniqueViolation(insertViaRpc.error);
      if (duplicate) return duplicate;
      const errMsg = insertViaRpc.error?.message || "Unknown error";
      console.error("[conversation-service] insertMessage failed:", errMsg);
      return { message: null, duplicate: false, error: errMsg };
    }
    return {
      message: mapMessage(insertViaRpc.data as unknown as DbMessage),
      duplicate: false,
    };
  }

  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .insert(insertPayload)
    .select()
    .single();

  // Schema drift fallback: if the live DB is missing agent_mode (migration
  // 20260805000000_litt_agent_identity.sql not yet applied) or sources
  // (migration 20261203000000_message_sources.sql not yet applied), retry
  // without the drifted fields. This keeps chat working while a migration
  // is pending — sources are decorative and never worth failing an insert.
  if (
    error &&
    error.code === "42703" &&
    (insertPayload.agent_mode !== undefined || insertPayload.sources !== undefined)
  ) {
    const fallbackPayload = { ...insertPayload };
    delete fallbackPayload.agent_mode;
    delete fallbackPayload.sources;
    const { data: fbData, error: fbError } = await supabaseAdmin
      .from("studio_conversation_messages")
      .insert(fallbackPayload)
      .select()
      .single();

    if (fbError || !fbData) {
      const duplicate = await resolveUniqueViolation(fbError);
      if (duplicate) return duplicate;
      const errMsg = fbError?.message || error.message;
      console.error("[conversation-service] insertMessage fallback failed:", errMsg);
      return { message: null, duplicate: false, error: errMsg };
    }
    return { message: mapMessage(fbData as DbMessage), duplicate: false };
  }

  if (error || !data) {
    const duplicate = await resolveUniqueViolation(error);
    if (duplicate) return duplicate;
    const errMsg = error?.message || "Unknown error";
    console.error("[conversation-service] insertMessage failed:", errMsg);
    return { message: null, duplicate: false, error: errMsg };
  }
  return { message: mapMessage(data as DbMessage), duplicate: false };
}

/**
 * List messages for a conversation, scoped by owner_id.
 * Ordered by created_at ascending.
 */
export async function listMessages(
  conversationId: string,
  ownerId: string,
): Promise<ConversationMessage[]> {
  const listViaRpc = await legacyListMessages(supabaseAdmin, ownerId, conversationId, 500);
  if (listViaRpc.handled) {
    if (listViaRpc.error || !listViaRpc.data) return [];
    return (listViaRpc.data as unknown as DbMessage[]).map(mapMessage);
  }
  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: false })
    .limit(500);

  if (error || !data) return [];
  return (data as DbMessage[]).reverse().map(mapMessage);
}

/**
 * Get a single message, scoped by owner_id.
 */
export async function getMessage(
  messageId: string,
  ownerId: string,
): Promise<ConversationMessage | null> {
  const getViaRpc = await legacyGetMessage(supabaseAdmin, ownerId, messageId);
  if (getViaRpc.handled) {
    if (getViaRpc.error || !getViaRpc.data) return null;
    return mapMessage(getViaRpc.data as unknown as DbMessage);
  }
  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("*")
    .eq("id", messageId)
    .eq("owner_id", ownerId)
    .single();

  if (error || !data) return null;
  return mapMessage(data as DbMessage);
}

/**
 * Update message status (e.g., from streaming to completed).
 *
 * The optional `sources` argument is the sources channel's finalize
 * write (Round 2 diagnosis, defect 2): the agent lane inserts its
 * assistant message as "streaming" and only learns the run's sources
 * at completion, so they ride this existing write instead of a second
 * round trip. Callers that pass no sources produce the exact
 * pre-sources update shape. A 42703 (sources column not yet migrated)
 * retries WITHOUT sources so the status/content write still lands —
 * sources are decorative, the completion state is not.
 */
export async function updateMessageStatus(
  messageId: string,
  ownerId: string,
  status: MessageStatus,
  content?: string,
  sources?: MessageSource[] | null,
): Promise<boolean> {
  const updateData: Record<string, unknown> = {
    status,
    updated_at: new Date().toISOString(),
  };
  if (content !== undefined) updateData.content = content;
  if (sources !== undefined) updateData.sources = sources;

  // brain_update_message returns the updated row count; 0 with no
  // error means the write matched nothing and must not read as a
  // landed completion.
  const updateViaRpc = await legacyUpdateMessage(supabaseAdmin, ownerId, messageId, updateData);
  if (updateViaRpc.handled) {
    if (updateViaRpc.error && updateViaRpc.error.code === "42703" && updateData.sources !== undefined) {
      const fallbackData = { ...updateData };
      delete fallbackData.sources;
      const retry = await legacyUpdateMessage(supabaseAdmin, ownerId, messageId, fallbackData);
      if (retry.handled) return !retry.error && Number(retry.data ?? 0) > 0;
    }
    return !updateViaRpc.error && Number(updateViaRpc.data ?? 0) > 0;
  }

  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .update(updateData)
    .eq("id", messageId)
    .eq("owner_id", ownerId)
    .select("id");

  if (error && error.code === "42703" && updateData.sources !== undefined) {
    const fallbackData = { ...updateData };
    delete fallbackData.sources;
    const { data: fallbackDataRows, error: fallbackError } = await supabaseAdmin
      .from("studio_conversation_messages")
      .update(fallbackData)
      .eq("id", messageId)
      .eq("owner_id", ownerId)
      .select("id");
    return !fallbackError && Array.isArray(fallbackDataRows) && fallbackDataRows.length > 0;
  }

  return !error && Array.isArray(data) && data.length > 0;
}

/**
 * Liveness heartbeat for an in-flight run: bumps `updated_at` on the
 * assistant message while its status is still 'streaming'.
 *
 * The GET reconciler condemns a 'streaming' message once `updated_at` is
 * older than STALE_STREAMING_MESSAGE_MS. Without this heartbeat the
 * timestamp only moves on terminal writeback, so staleness could not
 * distinguish "run is alive and working" from "the process is gone" — and
 * a GET on a different instance (or after the in-memory registry pruned a
 * long run) could mark a live run failed.
 *
 * The update is guarded by `status = 'streaming'`: it can never resurrect
 * a terminal or 'awaiting_approval' write that landed between beats.
 */
export async function touchStreamingMessage(
  messageId: string,
  ownerId: string,
): Promise<boolean> {
  const touchViaRpc = await legacyUpdateMessage(
    supabaseAdmin,
    ownerId,
    messageId,
    { updated_at: new Date().toISOString() },
    "streaming",
  );
  if (touchViaRpc.handled) return !touchViaRpc.error && Number(touchViaRpc.data ?? 0) > 0;
  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", messageId)
    .eq("owner_id", ownerId)
    .eq("status", "streaming")
    .select("id");

  return !error && Array.isArray(data) && data.length > 0;
}

/**
 * Get the latest assistant message still awaiting approval in a
 * conversation. Used when a paused run resumes — the resumed result is
 * written back onto the message that originally paused, so the transcript
 * reflects the real outcome instead of a forever-"awaiting_approval" stub.
 */
export async function getAwaitingApprovalAssistantMessage(
  conversationId: string,
  ownerId: string,
): Promise<ConversationMessage | null> {
  const awaitingViaRpc = await legacyGetAwaitingApprovalMessage(
    supabaseAdmin,
    ownerId,
    conversationId,
  );
  if (awaitingViaRpc.handled) {
    if (awaitingViaRpc.error || !awaitingViaRpc.data) return null;
    return mapMessage(awaitingViaRpc.data as unknown as DbMessage);
  }
  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("owner_id", ownerId)
    .eq("role", "assistant")
    .eq("status", "awaiting_approval")
    .order("created_at", { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0) return null;
  return mapMessage(data[0] as DbMessage);
}

/**
 * Get the active assistant message for a conversation.
 * When regenerations exist, the latest regeneration is the active one.
 */
export async function getActiveAssistantMessage(
  conversationId: string,
  ownerId: string,
  parentMessageId: string,
): Promise<ConversationMessage | null> {
  const activeViaRpc = await legacyGetActiveAssistantMessage(
    supabaseAdmin,
    ownerId,
    conversationId,
    parentMessageId,
  );
  if (activeViaRpc.handled) {
    if (activeViaRpc.error || !activeViaRpc.data) return null;
    return mapMessage(activeViaRpc.data as unknown as DbMessage);
  }
  // Find the latest assistant message that is a regeneration of a previous one,
  // or the original assistant message for this parent.
  const { data, error } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("owner_id", ownerId)
    .eq("role", "assistant")
    .or(`parent_message_id.eq.${parentMessageId},regeneration_of_message_id.eq.${parentMessageId}`)
    .order("created_at", { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0) return null;
  return mapMessage(data[0] as DbMessage);
}

/**
 * Scoped conversation field update for route paths that already hold an
 * admin client. Prefers the actor-scoped RPC, falls back to the caller's
 * client only when the RPC is unavailable (pre-migration / test fakes).
 */
export async function updateConversationFields(
  client: unknown,
  conversationId: string,
  ownerId: string,
  patch: Record<string, unknown>,
  opts: { expectedRevision?: number | null; matchRevision?: number | null } = {},
): Promise<boolean> {
  const viaRpc = await legacyUpdateConversation(client, ownerId, conversationId, patch, opts);
  // Empty set + no error = revision mismatch or no such conversation.
  // Reporting success there is how a project rebind "landed" while
  // the conversation stayed bound to the old project.
  if (viaRpc.handled) return !viaRpc.error && viaRpc.data != null;
  if (!client || typeof (client as { from?: unknown }).from !== "function") return false;
  let query = (client as { from: (table: string) => TenantQueryBuilder })
    .from("studio_conversations")
    .update(patch)
    .eq("id", conversationId)
    .eq("owner_id", ownerId);
  if (opts.expectedRevision != null) query = query.eq("revision", opts.expectedRevision);
  if (opts.matchRevision != null) query = query.eq("revision", opts.matchRevision);
  const { data, error } = await query.select("id");
  return !error && Array.isArray(data) && data.length > 0;
}
