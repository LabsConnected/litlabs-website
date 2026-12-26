/**
 * Legacy tenant table RPC wrappers (Brain V1 phase 2, migration
 * 20261225160000). The backend's service_role client bypasses RLS, so the
 * legacy tables (memories, project_knowledge, studio_conversations,
 * studio_conversation_messages) are isolated at the database layer by
 * actor-scoped RPCs plus revoked direct table privileges.
 *
 * Every wrapper returns `{ handled, data, error }`:
 *   - handled=false: the client has no rpc() (unit-test fakes), the RPC
 *     returned no result object, or PostgREST says the function is missing
 *     (pre-migration DB). The service then keeps its old owner-filtered
 *     direct path as a compatibility fallback.
 *   - handled=true: the RPC ran (success or a real error). Callers must
 *     not fall back to direct table access; a tenant denial or DB error is
 *     surfaced/failed closed.
 */
import { isMissingTenantRpcError } from "./tenant-isolation";

export interface LegacyRpcError {
  message?: string;
  code?: string;
}

export interface LegacyRpcCallResult<T = unknown> {
  handled: boolean;
  data: T | null;
  error: LegacyRpcError | null;
}

type RpcCapableClient = {
  rpc?: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data?: unknown; error?: LegacyRpcError | null } | undefined> | { data?: unknown; error?: LegacyRpcError | null } | undefined;
};

export async function callLegacyRpc<T = unknown>(
  client: unknown,
  fn: string,
  args: Record<string, unknown>,
  options: { single?: boolean } = {},
): Promise<LegacyRpcCallResult<T>> {
  const rpc = (client as RpcCapableClient | null)?.rpc;
  if (typeof rpc !== "function") {
    return { handled: false, data: null, error: null };
  }
  let result: unknown;
  try {
    const builder = rpc.call(client, fn, args) as unknown;
    if (options.single && builder && typeof (builder as { maybeSingle?: unknown }).maybeSingle === "function") {
      result = await (builder as { maybeSingle: () => PromiseLike<unknown> }).maybeSingle();
    } else {
      result = await builder;
    }
  } catch (err) {
    return {
      handled: true,
      data: null,
      error: { message: err instanceof Error ? err.message : String(err) },
    };
  }
  if (!result || typeof result !== "object") {
    return { handled: false, data: null, error: null };
  }
  const r = result as { data?: unknown; error?: LegacyRpcError | null };
  const error = r.error ?? null;
  if (error) {
    const code = error.code ?? "";
    const message = error.message ?? "";
    const isAuthorizationError =
      code === "42501" ||
      code === "28000" ||
      code === "PGRST301" ||
      code === "PGRST302" ||
      /\b(permission denied|not authorized|unauthorized|forbidden|jwt|tenant scope|cross-tenant)\b/i.test(message);
    // Authorization / tenant-denial errors must fail closed. Never treat
    // them as "RPC missing" and never fall through to a direct table path.
    if (isAuthorizationError) {
      return { handled: true, data: null, error };
    }
    if (isMissingTenantRpcError(error)) {
      return { handled: false, data: null, error };
    }
  }
  return { handled: true, data: (r.data ?? null) as T | null, error };
}

export async function legacyListMemories(
  client: unknown,
  actor: string,
  opts: {
    projectId?: string | null;
    memoryTypes?: string[] | null;
    scope?: string | null;
    conversationId?: string | null;
    conversationNull?: boolean;
    agentSlug?: string | null;
    agentMode?: string | null;
    memoryNamespace?: string | null;
    ids?: string[] | null;
    query?: string | null;
    includeSuperseded?: boolean;
    limit?: number;
  } = {},
): Promise<LegacyRpcCallResult<unknown[]>> {
  return callLegacyRpc<unknown[]>(client, "brain_list_memories", {
    p_actor: actor,
    p_project_id: opts.projectId ?? null,
    p_memory_types: opts.memoryTypes ?? null,
    p_scope: opts.scope ?? null,
    p_conversation_id: opts.conversationId ?? null,
    p_conversation_null: opts.conversationNull ?? false,
    p_agent_slug: opts.agentSlug ?? null,
    p_agent_mode: opts.agentMode ?? null,
    p_memory_namespace: opts.memoryNamespace ?? null,
    p_ids: opts.ids ?? null,
    p_query: opts.query ?? null,
    p_include_superseded: opts.includeSuperseded ?? false,
    p_limit: opts.limit ?? 50,
  });
}

export async function legacyGetMemory(client: unknown, actor: string, id: string) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_memory", {
    p_actor: actor,
    p_id: id,
  }, { single: true });
}

export async function legacyUpsertMemory(
  client: unknown,
  actor: string,
  row: Record<string, unknown>,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_upsert_memory", {
    p_actor: actor,
    p_row: row,
  }, { single: true });
}

export async function legacyUpdateMemory(
  client: unknown,
  actor: string,
  id: string,
  patch: Record<string, unknown>,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_update_memory", {
    p_actor: actor,
    p_id: id,
    p_patch: patch,
  }, { single: true });
}

export async function legacySupersedeMemory(
  client: unknown,
  actor: string,
  oldId: string,
  newId: string,
) {
  return callLegacyRpc<boolean>(client, "brain_supersede_memory", {
    p_actor: actor,
    p_old_id: oldId,
    p_new_id: newId,
  });
}

export async function legacyDeleteMemory(client: unknown, actor: string, id: string) {
  return callLegacyRpc<boolean>(client, "brain_delete_memory", {
    p_actor: actor,
    p_id: id,
  });
}

export async function legacyListKnowledge(
  client: unknown,
  actor: string,
  opts: {
    projectId?: string | null;
    category?: string | null;
    verificationStatus?: string | null;
    excludeSuperseded?: boolean;
    limit?: number;
  } = {},
) {
  return callLegacyRpc<Record<string, unknown>[]>(client, "brain_list_knowledge", {
    p_actor: actor,
    p_project_id: opts.projectId ?? null,
    p_category: opts.category ?? null,
    p_verification_status: opts.verificationStatus ?? null,
    p_exclude_superseded: opts.excludeSuperseded ?? true,
    p_limit: opts.limit ?? 20,
  });
}

export async function legacyGetKnowledge(client: unknown, actor: string, id: string) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_knowledge", {
    p_actor: actor,
    p_id: id,
  }, { single: true });
}

export async function legacyStoreKnowledge(
  client: unknown,
  actor: string,
  row: Record<string, unknown>,
  supersedeId?: string | null,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_store_knowledge", {
    p_actor: actor,
    p_row: row,
    p_supersede_id: supersedeId ?? null,
  }, { single: true });
}

export async function legacyUpdateKnowledge(
  client: unknown,
  actor: string,
  id: string,
  patch: Record<string, unknown>,
) {
  return callLegacyRpc<boolean>(client, "brain_update_knowledge", {
    p_actor: actor,
    p_id: id,
    p_patch: patch,
  });
}

export async function legacyMarkAllKnowledgeStale(
  client: unknown,
  actor: string,
  projectId: string,
) {
  return callLegacyRpc<number>(client, "brain_mark_all_knowledge_stale", {
    p_actor: actor,
    p_project_id: projectId,
  });
}

export async function legacyDeleteKnowledge(client: unknown, actor: string, id: string) {
  return callLegacyRpc<boolean>(client, "brain_delete_knowledge", {
    p_actor: actor,
    p_id: id,
  });
}

export async function legacyCreateConversation(
  client: unknown,
  actor: string,
  row: Record<string, unknown>,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_create_conversation", {
    p_actor: actor,
    p_row: row,
  }, { single: true });
}

export async function legacyListConversations(
  client: unknown,
  actor: string,
  opts: { projectId?: string | null; limit?: number } = {},
) {
  return callLegacyRpc<Record<string, unknown>[]>(client, "brain_list_conversations", {
    p_actor: actor,
    p_project_id: opts.projectId ?? null,
    p_limit: opts.limit ?? 100,
  });
}

export async function legacyGetConversation(client: unknown, actor: string, id: string) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_conversation", {
    p_actor: actor,
    p_id: id,
  }, { single: true });
}

export async function legacyUpdateConversation(
  client: unknown,
  actor: string,
  id: string,
  patch: Record<string, unknown>,
  opts: { expectedRevision?: number | null; matchRevision?: number | null } = {},
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_update_conversation", {
    p_actor: actor,
    p_id: id,
    p_patch: patch,
    p_expected_revision: opts.expectedRevision ?? null,
    p_match_revision: opts.matchRevision ?? null,
  }, { single: true });
}

export async function legacyCountProjectMessages(
  client: unknown,
  actor: string,
  projectId: string,
) {
  return callLegacyRpc<number>(client, "brain_count_project_messages", {
    p_actor: actor,
    p_project_id: projectId,
  });
}

export async function legacyCountConversationMessages(
  client: unknown,
  actor: string,
  conversationId: string,
) {
  return callLegacyRpc<number>(client, "brain_count_conversation_messages", {
    p_actor: actor,
    p_conversation_id: conversationId,
  });
}

export async function legacyInsertMessage(
  client: unknown,
  actor: string,
  row: Record<string, unknown>,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_insert_message", {
    p_actor: actor,
    p_row: row,
  }, { single: true });
}

export async function legacyGetMessageByClientRequest(
  client: unknown,
  actor: string,
  conversationId: string,
  clientRequestId: string,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_message_by_client_request", {
    p_actor: actor,
    p_conversation_id: conversationId,
    p_client_request_id: clientRequestId,
  }, { single: true });
}

export async function legacyListMessages(
  client: unknown,
  actor: string,
  conversationId: string,
  limit = 500,
) {
  return callLegacyRpc<Record<string, unknown>[]>(client, "brain_list_messages", {
    p_actor: actor,
    p_conversation_id: conversationId,
    p_limit: limit,
  });
}

export async function legacyGetMessage(client: unknown, actor: string, id: string) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_message", {
    p_actor: actor,
    p_id: id,
  }, { single: true });
}

export async function legacyGetAwaitingApprovalMessage(
  client: unknown,
  actor: string,
  conversationId: string,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_awaiting_approval_message", {
    p_actor: actor,
    p_conversation_id: conversationId,
  }, { single: true });
}

export async function legacyGetActiveAssistantMessage(
  client: unknown,
  actor: string,
  conversationId: string,
  parentMessageId: string,
) {
  return callLegacyRpc<Record<string, unknown>>(client, "brain_get_active_assistant_message", {
    p_actor: actor,
    p_conversation_id: conversationId,
    p_parent_message_id: parentMessageId,
  }, { single: true });
}

export async function legacyUpdateMessage(
  client: unknown,
  actor: string,
  id: string,
  patch: Record<string, unknown>,
  statusGuard?: string | null,
) {
  return callLegacyRpc<number>(client, "brain_update_message", {
    p_actor: actor,
    p_id: id,
    p_patch: patch,
    p_status_guard: statusGuard ?? null,
  });
}
