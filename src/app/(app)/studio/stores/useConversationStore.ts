"use client";

import { create } from "zustand";
import type { AgentSlug, AgentMode, Conversation, ConversationMessage, MessageSource } from "@/lib/studio/types";
import type { MessageExecution } from "./useStudioAgentStore";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  agentSlug: AgentSlug | null;
  /** Agent mode that produced this message. Preserved across mode switches. */
  agentMode: AgentMode | null;
  status: "pending" | "streaming" | "completed" | "failed" | "cancelled" | "awaiting_approval";
  createdAt: string;
  parentMessageId: string | null;
  regenerationOfMessageId: string | null;
  /**
   * Client request identity persisted by the server. Lets a fresh page
   * reconcile an interrupted run (refresh mid-run) against canonical
   * server state instead of leaving a stuck "streaming" bubble.
   */
  clientRequestId?: string | null;
  /** Provider reasoning/thinking trace (client-side only, not persisted). */
  reasoning?: string;
  /** V2: Pending approval state when LiTT pauses for ACT-mode approval */
  pendingApproval?: { toolId: string; reason: string; pausedRunId?: string; inputs?: Record<string, unknown>; userConstraints?: string[] } | null;
  /** V2: Tool activity log for progress display */
  toolActivity?: Array<{ toolId: string; success?: boolean; summary: string }> | null;
  /**
   * Execution evidence — the only basis for claiming the requested work was
   * completed. `status: "completed"` above describes the message stream, not
   * the work.
   */
  execution?: MessageExecution | null;
  /**
   * Server-named turn kind from the send's terminal payload ("conversation",
   * "tool_answer", "build", …). Client-side only, not persisted: a failed
   * conversational turn uses it to stay a conversation failure in the
   * transcript — no run card, no work log (2026-12-20 voice-provider lane).
   */
  turnKind?: string;
  /**
   * Web sources behind this answer (sources channel) — persisted on
   * the server message and re-delivered on the done payload, so the
   * Sources list renders identically live and after a reload.
   */
  sources?: MessageSource[] | null;
}

// Zustand selectors are backed by useSyncExternalStore. Returning a fresh []
// for an empty conversation makes every snapshot look different to React 19
// and can trigger "Maximum update depth exceeded" before data finishes loading.
export const EMPTY_CONVERSATION_MESSAGES: ChatMessage[] = [];

interface ConversationStore {
  // State
  conversations: Conversation[];
  selectedConversationId: string | null;
  messagesByConversationId: Record<string, ChatMessage[]>;
  activeAgentSlug: AgentSlug;
  /** Active agent mode — the operational profile within LiTT. */
  activeAgentMode: AgentMode;
  revision: number;
  /**
   * The last known server revision PER CONVERSATION (walk2 D5a,
   * 2026-12-19). The single global `revision` above is re-seeded
   * from whichever conversation was selected last, so A→B→A
   * switching carried one conversation's revision into another's
   * sends and the server answered with stale-revision 409s the UI
   * misread as "this conversation changed elsewhere". The global
   * stays as the SELECTED conversation's revision (every existing
   * reader keeps working); this map is the memory that makes
   * re-selection restore the right value.
   */
  revisionByConversationId: Record<string, number>;
  loading: boolean;
  streaming: boolean;
  sending: boolean;
  error: string | null;

  // Actions
  setConversations: (conversations: Conversation[]) => void;
  selectConversation: (id: string | null) => void;
  setMessages: (conversationId: string, messages: ChatMessage[]) => void;
  addMessage: (conversationId: string, message: ChatMessage) => void;
  updateMessage: (conversationId: string, messageId: string, patch: Partial<ChatMessage>) => void;
  setActiveAgent: (slug: AgentSlug) => void;
  /** Set the active agent mode — only affects future messages. */
  setActiveAgentMode: (mode: AgentMode) => void;
  setRevision: (revision: number) => void;
  /**
   * Record a server-observed revision for a SPECIFIC conversation
   * (walk2 D5a): the map always updates; the global `revision`
   * follows only when that conversation is the selected one, so a
   * background load for another conversation can no longer poison
   * the selected conversation's next send.
   */
  setRevisionForConversation: (conversationId: string, revision: number) => void;
  setLoading: (loading: boolean) => void;
  setStreaming: (streaming: boolean) => void;
  setSending: (sending: boolean) => void;
  setError: (error: string | null) => void;
  resetForProject: () => void;

  // Computed helpers
  getMessages: () => ChatMessage[];
  getSelectedConversation: () => Conversation | null;
}

export const useConversationStore = create<ConversationStore>((set, get) => ({
  conversations: [],
  selectedConversationId: null,
  messagesByConversationId: {},
  activeAgentSlug: "litt",
  activeAgentMode: "standard",
  revision: 1,
  revisionByConversationId: {},
  loading: false,
  streaming: false,
  sending: false,
  error: null,

  setConversations: (conversations) => set({ conversations }),

  selectConversation: (id) => {
    const state = get();
    if (id === state.selectedConversationId) return;
    const conversation = state.conversations.find((c) => c.id === id);
    set({
      selectedConversationId: id,
      activeAgentSlug: conversation?.activeAgentSlug ?? state.activeAgentSlug,
      activeAgentMode: conversation?.activeAgentMode ?? state.activeAgentMode,
      // The per-conversation record wins over the list snapshot
      // (walk2 D5a): the list's revision field can be older than a
      // revision this session already observed for the conversation.
      revision:
        (id ? state.revisionByConversationId[id] : undefined) ??
        conversation?.revision ??
        1,
    });
  },

  setMessages: (conversationId, messages) =>
    set((state) => ({
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [conversationId]: messages,
      },
    })),

  addMessage: (conversationId, message) =>
    set((state) => ({
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [conversationId]: [
          ...(state.messagesByConversationId[conversationId] ?? []),
          message,
        ],
      },
    })),

  updateMessage: (conversationId, messageId, patch) =>
    set((state) => ({
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [conversationId]: (state.messagesByConversationId[conversationId] ?? []).map((m) =>
          m.id === messageId ? { ...m, ...patch } : m,
        ),
      },
    })),

  setActiveAgent: (slug) => set({
    activeAgentSlug: slug,
    // Sync mode with slug — "spark" → spark mode, everything else → standard
    activeAgentMode: slug === "spark" ? "spark" : "standard",
  }),
  setActiveAgentMode: (mode) => set({
    activeAgentMode: mode,
    // Sync slug with mode — spark mode → "spark", everything else → "litt"
    activeAgentSlug: mode === "spark" ? "spark" : "litt",
  }),
  setRevision: (revision) =>
    set((state) => ({
      revision,
      revisionByConversationId: state.selectedConversationId
        ? { ...state.revisionByConversationId, [state.selectedConversationId]: revision }
        : state.revisionByConversationId,
    })),
  setRevisionForConversation: (conversationId, revision) =>
    set((state) => ({
      revisionByConversationId: {
        ...state.revisionByConversationId,
        [conversationId]: revision,
      },
      ...(state.selectedConversationId === conversationId ? { revision } : {}),
    })),
  setLoading: (loading) => set({ loading }),
  setStreaming: (streaming) => set({ streaming }),
  setSending: (sending) => set({ sending }),
  setError: (error) => set({ error }),
  resetForProject: () => set({
    conversations: [],
    selectedConversationId: null,
    messagesByConversationId: {},
    revision: 1,
    revisionByConversationId: {},
    loading: false,
    streaming: false,
    sending: false,
    error: null,
  }),

  getMessages: () => {
    const state = get();
    return state.messagesByConversationId[state.selectedConversationId ?? ""] ?? [];
  },

  getSelectedConversation: () => {
    const state = get();
    return state.conversations.find((c) => c.id === state.selectedConversationId) ?? null;
  },
}));

/**
 * Convert a canonical ConversationMessage to a ChatMessage for the UI.
 */
export function toChatMessage(msg: ConversationMessage): ChatMessage {
  return {
    id: msg.id,
    role: msg.role === "user" || msg.role === "assistant" ? msg.role : "assistant",
    content: msg.content,
    agentSlug: msg.agentSlug,
    agentMode: msg.agentMode ?? null,
    status: msg.status,
    createdAt: msg.createdAt,
    parentMessageId: msg.parentMessageId,
    regenerationOfMessageId: msg.regenerationOfMessageId,
    clientRequestId: msg.clientRequestId ?? null,
    sources: msg.sources ?? undefined,
    // The paused gate (with the brief's explicit constraints) must
    // survive into the canonical store — the approval-card derivation
    // reads it from here after reload.
    pendingApproval: msg.pendingApproval ?? undefined,
    // PR #1114 Greptile thread 2: the server re-attaches the failed
    // run's reason on GET — carry it into the execution record the
    // work log reads, so the reason survives reloads and
    // approval-resume failures show one too. Mode/toolCalls are not
    // reconstructed (no durable per-message record exists for them);
    // the reason is the only field the reload path restores.
    ...(msg.failureReason
      ? { execution: { mode: "unknown", toolCalls: [], failureReason: msg.failureReason } }
      : {}),
  };
}

/**
 * Parse conversation/agent from URL search params.
 */
export function parseConversationFromUrl(searchParams: URLSearchParams): {
  conversationId: string | null;
  agentSlug: AgentSlug | null;
} {
  const conversationId = searchParams.get("conversation");
  const agentRaw = searchParams.get("agent");
  const VALID_AGENT_SLUGS: AgentSlug[] = [
    "litt", "spark", "researcher", "writer", "marketer",
    "coder", "analyst", "nova", "forge", "echo",
  ];
  const agentSlug: AgentSlug | null =
    agentRaw && VALID_AGENT_SLUGS.includes(agentRaw as AgentSlug) ? (agentRaw as AgentSlug) : null;
  return { conversationId, agentSlug };
}

/**
 * Serialize conversation/agent to URL search params.
 */
export function serializeConversationToUrl(
  conversationId: string | null,
  agentSlug: AgentSlug | null,
  existing: URLSearchParams,
): URLSearchParams {
  const params = new URLSearchParams(existing.toString());
  if (conversationId) {
    params.set("conversation", conversationId);
  } else {
    params.delete("conversation");
  }
  if (agentSlug) {
    params.set("agent", agentSlug);
  } else {
    params.delete("agent");
  }
  return params;
}

/**
 * During the first hard-refresh render the server conversation list has not
 * hydrated yet. Do not let an empty client store erase a durable URL
 * conversation identity before that list can resolve it.
 */
export function shouldDeferConversationUrlSync(
  conversationsHydrated: boolean,
  urlConversationId: string | null,
  selectedConversationId: string | null,
): boolean {
  return !conversationsHydrated && Boolean(urlConversationId) && !selectedConversationId;
}
