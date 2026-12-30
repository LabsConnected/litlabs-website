"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findRetryResendText, resolveCanonicalRetryTarget } from "@/lib/studio/retry-strategy";
import { isTimeoutSettlementContent } from "@/lib/studio/turn-deadline";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { parseBuilderLocalCommand } from "../lib/builder-command-router";
import { buildIntentResponseMessage, detectIntent, dispatchStudioIntent } from "../lib/studio-intent";
import { useConnectionSummary, type ConnectionCapabilities } from "./useConnectionSummary";
import { useVoiceSession } from "@/app/(app)/studio/context/VoiceSessionContext";
import {
  useStudioAgentStore,
  type ChatMessage,
  type AgentId,
  type MessageExecution,
} from "../stores/useStudioAgentStore";
import { useStudioModelStore } from "../stores/useStudioModelStore";
import type { StudioTool } from "../lib/studio-destinations";
import type { InspectorTab } from "../lib/studio-destinations";
import type { AgentSlug, Conversation, ConversationMessage } from "@/lib/studio/types";
import {
  useConversationStore,
  EMPTY_CONVERSATION_MESSAGES,
  type ChatMessage as CanonicalChatMessage,
  toChatMessage as toCanonicalChatMessage,
  parseConversationFromUrl,
  serializeConversationToUrl,
  shouldDeferConversationUrlSync,
} from "../stores/useConversationStore";
import { useExecutionStore, feedSSEEventToExecutionStore, type PendingApproval } from "../stores/useExecutionStore";
import {
  formatSelectionContextBlock,
  isStudioSelectionPayload,
  type StudioSelectionPayload,
} from "../context/StudioContext";
import { mobileDiag } from "../lib/mobileDiagnostics";
import { restoreIndicatorDismissalKey } from "@/lib/projects/project-resolution";
import { getWebBrowsingEnabled } from "../lib/web-browsing-preference";
import { notifyAssetsChanged } from "./useAssetsRefresh";
import {
  isOptimisticConversationId,
  OPTIMISTIC_CONVERSATION_ID_PREFIX,
} from "../lib/optimistic-conversation";
import {
  reconcileRunState,
  reconciledAssistantStatus,
  type ReconcileResult,
} from "../lib/reconcile-run";
import {
  isVoiceSessionLiveForCancelGuard,
  shouldBlockCancelDuringVoiceSession,
  type ConversationCancelSource,
} from "../lib/voice-cancel-guard";

export type SendErrorKind = "auth" | "conflict" | "network" | "provider" | "validation" | "cancelled" | "loading" | "project_decision" | "refusal";

/** A project identity as named by the server's project guard. */
export interface ProjectRef {
  id: string;
  name: string | null;
}

/**
 * A stopped send awaiting the user's project decision (stop-and-ask).
 * Set when the messages route refuses with 409 PROJECT_MISMATCH or
 * PROJECT_CONTEXT_CONFIRM: nothing ran, and the send only proceeds when
 * the user explicitly picks a decision (confirmProjectDecision) or
 * cancels it (dismissProjectDecision). The route never moves or rebinds
 * a conversation on its own.
 */
export interface ProjectDecisionPrompt {
  code: "PROJECT_MISMATCH" | "PROJECT_CONTEXT_CONFIRM";
  detail: string;
  conversationProject: ProjectRef | null;
  viewedProject: ProjectRef | null;
  targetProject: ProjectRef | null;
  conversationId: string;
  /** The stopped send's original text/attachments, for the resubmit. */
  message: string;
  attachments?: string[];
  clientRequestId: string;
}

/**
 * Identity of the server-side execution started by send(). Tracked so an
 * explicit Stop can reach the right run via the cancel endpoint even when
 * the SSE reader is already gone. Cleared only when canonical state
 * reaches a terminal outcome — never merely because the fetch ended.
 */
interface ActiveRun {
  projectGeneration: number;
  conversationId: string;
  clientRequestId: string;
  optimisticUserId: string;
  optimisticAssistantId: string;
}

export interface SendResult {
  accepted: boolean;
  persisted: boolean;
  /** The workspace changed; the prior send must not reappear in the new composer. */
  detached?: boolean;
  reply?: string;
  errorKind?: SendErrorKind;
  pendingApproval?: PendingApproval | null;
  /** True when the assistant ended by asking the user for missing information. */
  awaitingInput?: boolean;
  /**
   * P1-1: when true, the composer must NOT render the "Done · No files
   * changed" completion card for this send. Used by intents whose real
   * action is opening a surface (the Image Studio) rather than running
   * the agent — the card would read as a fake generation success.
   */
  suppressCompletion?: boolean;
  /**
   * Terminal presentation contract (conversational lifecycle repair,
   * 2026-11-29): the kind of turn the server says just finished, carried
   * on the `done` event. The composer uses it for landing shape only —
   * execution state (landed changes, preview/repair outcomes, terminal
   * status) stays the authority for completion controls. Absent on
   * pre-contract servers and on reconciled (transport-loss) results.
   */
  turnKind?: TurnKind;
}

/**
 * The named terminal kinds a send can land as. `tool_answer` is the
 * classifier fast-path (weather/search/stock answers); `conversation` is
 * the read-only V1 text lane; `inspection` / `exec` / `media` / `deploy`
 * mirror the kernel task kinds; `build` is the general execution lane.
 */
export type TurnKind =
  | "tool_answer"
  | "conversation"
  | "inspection"
  | "exec"
  | "media"
  | "deploy"
  | "build";

const ACTIVE_PROJECT_KEY_PREFIX = "litt:active-project-id";

// Slow re-poll cadence for non-terminal reconciles: covers long builds and
// mobile-backgrounded tabs without a manual reload, while staying cheap.
const RUN_RE_POLL_INTERVAL_MS = 30_000;
const RUN_RE_POLL_WINDOW_MS = 15 * 60_000;

function endsWithClarifyingQuestion(reply: string): boolean {
  return reply.trim().endsWith("?");
}

/**
 * Build a user-scoped localStorage key for the active project ID.
 * This prevents cross-user contamination when multiple users share
 * the same browser (sign out → sign in as different user).
 */
function activeProjectKey(userId: string | null): string {
  return userId ? `${ACTIVE_PROJECT_KEY_PREFIX}:${userId}` : ACTIVE_PROJECT_KEY_PREFIX;
}

function getActiveProjectId(serverProjectId: string | null | undefined, userId: string | null | undefined): string | null {
  if (typeof window === "undefined") return serverProjectId ?? null;
  // Server null is authoritative clean start; cache only if unresolved.
  if (serverProjectId !== undefined) return serverProjectId;
  return localStorage.getItem(activeProjectKey(userId ?? null)) ?? null;
}

/**
 * Persist the active project ID to localStorage, scoped by user.
 */
function setActiveProjectId(projectId: string, userId: string | null | undefined) {
  if (typeof window === "undefined") return;
  localStorage.setItem(activeProjectKey(userId ?? null), projectId);
}

/**
 * Clear stale project IDs for other users (called on sign-in).
 */
function clearStaleProjectIds(currentUserId: string) {
  if (typeof window === "undefined") return;
  try {
    const keys = Object.keys(localStorage).filter(
      (k) => k.startsWith(ACTIVE_PROJECT_KEY_PREFIX) && k !== activeProjectKey(currentUserId),
    );
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // ignore
  }
}

function generateClientRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Convert canonical ChatMessage (from useConversationStore) to the
 * ChatMessage type expected by StudioTranscript and CommandComposer.
 * Exported for task-scoped chat windows that render a non-selected
 * conversation's transcript.
 */
export function toUIMessage(
  msg: ReturnType<typeof useConversationStore.getState>["messagesByConversationId"][string][number],
): ChatMessage {
  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    status: msg.status,
    agentSlug: msg.agentSlug,
    agentMode: msg.agentMode ?? null,
    createdAt: new Date(msg.createdAt).getTime() || Date.now(),
    reasoning: msg.reasoning,
    // Execution evidence drives the truthful work log. Absent = no execution.
    execution: msg.execution ?? undefined,
    // Raw per-run activity records — shown only behind the Details expander.
    toolActivity: msg.toolActivity ?? undefined,
    // Sources channel: the web sources behind the answer, rendered as
    // the compact Sources list under it. Absent = the turn never searched.
    sources: msg.sources ?? undefined,
  };
}

/**
 * useCanonicalConversation — the V12 conversation controller.
 *
 * Replaces useStudioConversation. Same return contract, but:
 * - Messages come from the canonical conversation store (not agent threads)
 * - LLM calls go to /api/studio/conversations/[conversationId]/messages
 * - Conversations are persisted server-side with revision control
 * - Agent switching stays within the same conversation
 * - URL syncs with ?conversation= and ?agent=
 */
export function useCanonicalConversation({
  onRouteToolAction,
  onRouteInspectorAction,
  onRunHealthChecks,
  onOpenProjectNameDialog,
  onOpenImageStudio,
  onOpenVideoStudio,
  onOpenMusicStudio,
  serverProjectId,
  cameraState,
  previewSelection,
  capabilities: externalCapabilities,
}: {
  onRouteToolAction?: (tool: StudioTool, command?: string) => void;
  onRouteInspectorAction?: (tab: InspectorTab) => void;
  /** Triggered when LiTT should run all project health checks */
  onRunHealthChecks?: () => void;
  /** Triggered when LiTT should open the new-project name dialog */
  onOpenProjectNameDialog?: () => void;
  /** P1-1: open the real Image Studio surface with the prompt prefilled */
  onOpenImageStudio?: (prompt: string) => void;
  /** Open the real Video Studio surface with the prompt prefilled. */
  onOpenVideoStudio?: (prompt: string) => void;
  /** Open the real Music Studio surface with the request staged. */
  onOpenMusicStudio?: (prompt: string) => void;
  serverProjectId?: string | null;
  /** Camera dock state — passed to the LLM so it knows camera is available */
  cameraState?: { active: boolean; status: string };
  /**
   * Element selected in the live preview, used as context for the next
   * request. Accepts the legacy {label, selector, tagName} shape or a
   * full F1 StudioSelectionPayload — when the payload carries kind /
   * source fields, the send path prepends a compact [Selected: …] block
   * so the model sees the element's label AND source.
   */
  previewSelection?: { label: string; selector: string; tagName: string } | StudioSelectionPayload | null;
  /**
   * Shared capabilities from the caller's own useConnectionSummary. When
   * provided, the hook does NOT start a second polling instance — one
   * summary per Studio mount.
   */
  capabilities?: ConnectionCapabilities;
} = {}) {
  const [busy, setBusy] = useState(false);
  // Staging fail #6 (2026-12-27): `busy` is React state — two rapid
  // submit triggers in the same tick (e.g. a double Enter, or a stuck
  // click handler re-firing before the re-render that would flip
  // `busy` to true) can both pass the `|| busy` guard in send() below
  // and both POST, producing a real duplicate user turn server-side.
  // busyRef is synchronous and updated alongside every setBusy call
  // (see setBusyState), so the guard closes that window regardless of
  // render timing.
  const busyRef = useRef(false);
  const setBusyState = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusy(value);
  }, []);
  const [sendError, setSendErrorState] = useState<string | null>(null);
  // The server refusal CODE that produced the current sendError, when
  // it came from a coded refusal (walk2 D2, 2026-12-19). The banner
  // consults it through the safe-refusal allowlist to decide whether
  // the plain detail may render on phone; flattening the refusal to
  // a bare string is what let the mobile card rule swallow it.
  // setSendError always clears the code first — refusal paths set it
  // explicitly AFTER the text, so a stale code can never survive
  // into a different error.
  const [sendErrorCode, setSendErrorCode] = useState<string | null>(null);
  const sendErrorRef = useRef<string | null>(null);
  const setSendError = useCallback((value: string | null) => {
    sendErrorRef.current = value;
    setSendErrorState(value);
    setSendErrorCode(null);
  }, []);
  // Stop-and-ask project guard: a send the server stopped because it
  // would run against (or silently rebind to) an unconfirmed project.
  const [projectDecisionPrompt, setProjectDecisionPrompt] =
    useState<ProjectDecisionPrompt | null>(null);
  const [requiresReauth, setRequiresReauth] = useState(false);
  const requestAbortRef = useRef<AbortController | null>(null);
  // Distinguishes an explicit user Stop from an involuntary transport loss —
  // only the former is a cancellation. Transport loss triggers reconciliation.
  const explicitCancelRef = useRef(false);
  // The run currently in flight, so Stop can reach the server-side
  // execution. Survives the end of the fetch/reader lifecycle — transport
  // lifetime != execution lifetime on the client side too.
  const activeRunRef = useRef<ActiveRun | null>(null);
  // Slow re-poll for runs that reconcile to a non-terminal state. Builds can
  // legitimately run far longer than reconcileRunState's ~8-attempt budget —
  // without this the bubble freezes "streaming" and only a reload resolves it.
  // Single-flight: keyed by clientRequestId so a superseded run is dropped.
  const repollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repollKeyRef = useRef<string | null>(null);
  const repollDeadlineRef = useRef(0);
  const reconcileAndApplyRef = useRef<((run: ActiveRun, opts: {
    preferCancelled?: boolean;
    partialText?: string;
    partialReasoning?: string;
  }) => Promise<{ sendResult: SendResult; state: ReconcileResult["state"] }>) | null>(null);
  // Prefer the caller's shared capabilities; the internal instance is
  // disabled then so Studio runs exactly one capability/runtime poll stack.
  const { capabilities: internalCapabilities } = useConnectionSummary({ disabled: Boolean(externalCapabilities) });
  const capabilities = externalCapabilities ?? internalCapabilities;
  const { voiceTransportConnected, voiceInputState, voiceState, voiceOutputState } = useVoiceSession();
  const { userId, getToken, isLoaded, isSignedIn } = useClerkAuth();

  // Same-origin cookies normally carry Clerk auth, but an explicit bearer
  // token keeps Studio API calls authenticated across production proxy/CDN
  // boundaries and makes a lost session distinguishable from project setup.
  const authHeaders = useCallback(async (json = false): Promise<HeadersInit> => {
    const token = await getToken?.();
    return {
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, [getToken]);

  const activeAgentId = useStudioAgentStore((s) => s.activeAgentId);
  const activeAgentMode = useStudioAgentStore((s) => s.activeAgentMode);
  const activeAgentInstanceId = useStudioAgentStore((s) => s.activeAgentInstanceId);
  const executionMode = useStudioAgentStore((s) => s.executionMode);
  const setActiveAgentId = useStudioAgentStore((s) => s.setActiveAgent);

  const selectedModel = useStudioModelStore((s) => s.selectedModel);
  const fallbackNotice = useStudioModelStore((s) => s.fallbackNotice);
  const setFallbackNotice = useStudioModelStore((s) => s.setFallbackNotice);

  // Reactive state slices for render — using selectors avoids the whole-state
  // subscription that caused infinite re-render loops (every set() created a new
  // state object, which changed every useCallback identity, which re-ran effects).
  const selectedConversationId = useConversationStore((s) => s.selectedConversationId);
  const conversations = useConversationStore((s) => s.conversations);
  const loadingState = useConversationStore((s) => s.loading);

  // Stable accessor — getState() always returns the latest snapshot and the
  // action functions are stable references defined once in create().
  const getStore = useConversationStore.getState;

  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isSyncingFromUrl = useRef(false);
  // The URL conversation id the sync-from-URL effect last applied. The
  // effect applies a URL conversation only when this value changes —
  // see the effect itself for why re-applying an unchanged (stale) URL
  // id silently undid "+ New Chat" (live proof 2026-11-15).
  const lastUrlConversationIdRef = useRef<string | null | undefined>(undefined);
  const activeAgentIdRef = useRef(activeAgentId);
  useEffect(() => { activeAgentIdRef.current = activeAgentId; }, [activeAgentId]);
  const previewSelectionRef = useRef(previewSelection);
  useEffect(() => { previewSelectionRef.current = previewSelection; }, [previewSelection]);

  // Ref to read current searchParams inside loadConversations without
  // depending on it — prevents the loadConversations → syncUrl →
  // router.replace → searchParams change → loadConversations infinite loop.
  const searchParamsRef = useRef(searchParams);
  useEffect(() => { searchParamsRef.current = searchParams; }, [searchParams]);
  const loadedProjectIdRef = useRef<string | null | undefined>(undefined);
  // Keep the URL conversation identity intact until the first server
  // conversation list has hydrated. On a hard refresh the store starts empty;
  // syncing that empty state too early deletes ?conversation= before the
  // server can restore the selected conversation.
  const conversationsHydratedRef = useRef(false);
  // While an explicit New Chat is being minted, restore paths must not
  // reselect the old conversation into the clean view.
  const creatingNewChatRef = useRef(false);
  // Bumped every time the active project actually changes. Sends capture
  // the generation at start; a send that hasn't dispatched yet is cancelled
  // when the project switches under it, so a message can never land in the
  // wrong project's conversation.
  const projectGenerationRef = useRef(0);

  const initialPrompt = searchParams.get("mission") || searchParams.get("prompt") || "";
  const runtimeContext = useMemo(() => ({
    terminalExecution: capabilities.terminalExecution,
    terminalStatus: capabilities.terminalStatus,
    terminalSessionId: capabilities.terminalSessionId,
    terminalFailureStage: capabilities.terminalFailureStage,
    terminalCwd: capabilities.terminalCwd,
    voiceTransportConnected,
    voiceInputState,
    voiceMicrophoneOn: voiceInputState === "listening",
    voiceState,
    voiceOutputState,
    voiceHealth: capabilities.voiceHealth,
    writeAccess: capabilities.writeAccess,
    activeBranch: capabilities.activeBranch,
    repositoryName: capabilities.repositoryName,
    workspaceStatus: capabilities.workspaceStatus,
    selectedModelLabel: selectedModel.label,
    selectedModelId: selectedModel.id,
    cameraActive: cameraState?.active ?? false,
    cameraStatus: cameraState?.status ?? "idle",
  }), [capabilities, voiceTransportConnected, voiceInputState, voiceState, voiceOutputState, selectedModel, cameraState]);

  // Subscribe to the messages slice reactively (selector pattern, matching
  // CanvasPanel). The no-selector + store.getMessages() approach relies on the
  // whole-state object identity changing on every set(), which is fragile.
  const canonicalMessages = useConversationStore(
    (s) =>
      s.messagesByConversationId[s.selectedConversationId ?? ""] ??
      EMPTY_CONVERSATION_MESSAGES,
  );

  // Convert canonical store messages to UI ChatMessage format
  const messages = useMemo(
    () => canonicalMessages.map(toUIMessage),
    [canonicalMessages],
  );

  // ── Approval-gate derivation (approve-in-chat, 2026-11-11) ─────────
  // The chat ApprovalCard is fed by the execution store's pendingApproval
  // — session-local state. The send flow arms it for THIS client's runs
  // and loadMessages rehydrates it at load time, but only when no run is
  // active locally. A session that opens a conversation whose run paused
  // in ANOTHER session (or that tracks that run as running) therefore
  // saw the chat announce the gate with no actionable card anywhere —
  // the desktop half of Larry's approve-in-chat report. The canonical
  // messages are the server-persisted truth every session loads, so arm
  // the gate from them whenever they change: latest assistant message
  // carries a paused run, the store has no gate mounted, no decision is
  // in flight (approvalPhase idle), and the gate was not already decided
  // in this session (resolvedPausedRunIds — the store's own
  // anti-resurrection record). Same gate shape as loadMessages
  // rehydration; no gating semantics change.
  useEffect(() => {
    const conversationId = selectedConversationId;
    if (!conversationId || conversationId.startsWith(OPTIMISTIC_CONVERSATION_ID_PREFIX)) return;
    const lastAssistant = [...canonicalMessages].reverse().find((m) => m.role === "assistant");
    if (!lastAssistant) return;
    const gate = lastAssistant.pendingApproval;
    if (!gate?.pausedRunId) return;
    if (lastAssistant.status !== "awaiting_approval" && lastAssistant.status !== "streaming") return;
    const exec = useExecutionStore.getState();
    if (exec.pendingApproval) return;
    if (exec.approvalPhase !== "idle") return;
    if (exec.resolvedPausedRunIds.includes(gate.pausedRunId)) return;
    exec.setPendingApproval({
      toolId: gate.toolId,
      reason: gate.reason,
      pausedRunId: gate.pausedRunId,
      conversationId,
      inputs: gate.inputs,
      userConstraints: gate.userConstraints,
    });
  }, [canonicalMessages, selectedConversationId]);

  // Fetch the conversation's CURRENT revision straight from the server
  // and adopt it in the store. The 409 retry path needs this as its own
  // step (Duet defect #9): loadMessages only sets the revision as a side
  // effect when the conversation is still the selected one, so a retry
  // that trusted the store could resend the same stale revision and
  // strand the user's message in the box with "changed elsewhere".
  const refetchConversationRevision = useCallback(async (conversationId: string): Promise<number | null> => {
    try {
      const res = await fetch(`/api/studio/conversations/${conversationId}/messages`, {
        cache: "no-store",
        credentials: "include",
        headers: await authHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const data = await res.json() as { revision?: number };
      if (typeof data.revision !== "number") return null;
      // Record per conversation, selected or not (walk2 D5a,
      // 2026-12-19): the refetch's whole point is a trustworthy
      // revision for THIS conversation; gating the record on the
      // current selection is what let a raced load leave the stale
      // global in place.
      getStore().setRevisionForConversation(conversationId, data.revision);
      return data.revision;
    } catch {
      return null;
    }
  }, [getStore, authHeaders]);

  // Load messages for a conversation
  const loadMessages = useCallback(async (conversationId: string) => {
    const generation = projectGenerationRef.current;
    try {
      const res = await fetch(`/api/studio/conversations/${conversationId}/messages`, {
        cache: "no-store",
        credentials: "include",
        headers: await authHeaders(),
        // Bounded: a hung message list must not leave the chat in a
        // perpetual loading state.
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (projectGenerationRef.current !== generation) return;
      const msgs = (data.messages || []) as ConversationMessage[];
      const chatMsgs = msgs.map(toCanonicalChatMessage);
      const s = getStore();
      s.setMessages(conversationId, chatMsgs);
      // Record the observed revision for THIS conversation even
      // when it is not the selected one (walk2 D5a, 2026-12-19):
      // the per-conversation record is what a later re-selection
      // restores from, so a background load can no longer leave a
      // stale global revision behind for the selected conversation.
      if (typeof data.revision === "number") {
        s.setRevisionForConversation(conversationId, data.revision);
      }
      // Restored approvals are shared by the selected conversation.
      if (getStore().selectedConversationId !== conversationId) return;
      s.setRevision(data.revision ?? 1);
      // Rehydrate a paused approval gate: when the latest assistant message
      // carries a resumable pausedRunId, the Approve/Reject card must remount
      // after reload. The paused message may persist as awaiting_approval or
      // streaming (the DB status CHECK predates awaiting_approval), so key
      // off the attached pendingApproval instead of the message status.
      // Live runs manage this via SSE — only restore when no run is active.
      const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
      const exec = useExecutionStore.getState();
      if (
        (lastAssistant?.status === "awaiting_approval" || lastAssistant?.status === "streaming")
        && lastAssistant.pendingApproval?.pausedRunId
        && !exec.isRunning
        && !exec.pendingApproval
      ) {
        exec.setPendingApproval({
          toolId: lastAssistant.pendingApproval.toolId,
          reason: lastAssistant.pendingApproval.reason,
          pausedRunId: lastAssistant.pendingApproval.pausedRunId,
          // Rehydration binds to the conversation being loaded — the gate's
          // resume POSTs must target its own conversation, not the selection
          // at click time.
          conversationId,
          inputs: lastAssistant.pendingApproval.inputs,
          userConstraints: lastAssistant.pendingApproval.userConstraints,
        });
      }
      // Verdict persistence (Runs 15/16): a hard reload starts the
      // execution store empty, so the result card vanished even when
      // the latest saved run was terminal. Seed the terminal phase
      // and check events from the persisted message (status,
      // toolActivity, failureReason) bound to this conversation, so
      // the verdict card survives reload. Never clobber a live run
      // or events this session already recorded for the task.
      if (
        lastAssistant
        && (lastAssistant.status === "completed" || lastAssistant.status === "failed")
        && !exec.isRunning
      ) {
        const taskId = exec.taskConversationIndex[conversationId]
          ?? `rehydrated:${conversationId}`;
        const alreadySeeded = exec.events.some((e) => e.taskId === taskId);
        if (!alreadySeeded) {
          if (!exec.taskConversationIndex[conversationId]) {
            useExecutionStore.setState((s) => ({
              taskConversationIndex: { ...s.taskConversationIndex, [conversationId]: taskId },
            }));
          }
          for (const activity of lastAssistant.toolActivity ?? []) {
            exec.addEvent({
              type: /: (passed|failed)$/.test(activity.summary ?? "") ? "build_result" : "tool_result",
              summary: activity.summary,
              success: activity.success,
              // Preserve the tool identity: the result card gates on
              // build evidence (mutation tool results), and dropping
              // toolId made casual-chat steps indistinguishable from
              // build steps after reload (phone test 2026-12-30).
              toolId: activity.toolId,
              taskId,
            });
          }
          if (lastAssistant.status === "failed" && lastAssistant.failureReason) {
            exec.addEvent({
              type: "build_result",
              summary: lastAssistant.failureReason,
              success: false,
              taskId,
            });
          }
          exec.setTaskPhase(
            taskId,
            lastAssistant.status === "failed" ? "failed" : "done",
          );
        }
      }
    } catch {
      // Non-fatal
    }
  }, [getStore, authHeaders]);

  // Reconcile canonical conversation state after an SSE transport loss or
  // an explicit Stop. The server-side execution keeps running after a
  // disconnect, so the persisted assistant message — not the broken
  // stream — is the source of truth for what actually happened.
  //
  const clearRunRepoll = useCallback(() => {
    if (repollTimerRef.current) clearTimeout(repollTimerRef.current);
    repollTimerRef.current = null;
    repollKeyRef.current = null;
    repollDeadlineRef.current = 0;
  }, []);

  // Re-poll the canonical endpoint on a slow cadence while a run is
  // non-terminal. Bounded by repollDeadlineRef so an abandoned run cannot
  // poll forever.
  const scheduleRunRepoll = useCallback((run: ActiveRun) => {
    if (repollTimerRef.current && repollKeyRef.current === run.clientRequestId) return;
    clearRunRepoll();
    const now = Date.now();
    if (repollDeadlineRef.current < now) repollDeadlineRef.current = now + RUN_RE_POLL_WINDOW_MS;
    repollKeyRef.current = run.clientRequestId;
    repollTimerRef.current = setTimeout(() => {
      repollTimerRef.current = null;
      repollKeyRef.current = null;
      // The run identity may have been superseded (new send) or released
      // (terminal state) since this timer was scheduled — only re-reconcile
      // while it is still the tracked active run.
      if (activeRunRef.current?.clientRequestId !== run.clientRequestId) return;
      void reconcileAndApplyRef.current?.(run, {});
    }, RUN_RE_POLL_INTERVAL_MS);
  }, [clearRunRepoll]);

  // Returns the SendResult to surface plus the raw reconcile state so
  // callers can decide run lifecycle (e.g. whether Stop is still viable).
  const reconcileAndApply = useCallback(async (
    run: ActiveRun,
    opts: {
      preferCancelled?: boolean;
      partialText?: string;
      partialReasoning?: string;
    },
  ): Promise<{ sendResult: SendResult; state: ReconcileResult["state"] }> => {
    const isCurrentProject = () => projectGenerationRef.current === run.projectGeneration;
    const leftProject = () => ({ sendResult: { accepted: false, persisted: false, detached: true }, state: "unknown" as const });
    if (!isCurrentProject()) return leftProject();
    mobileDiag("streaming", "reconciliation_started");
    const result = await reconcileRunState({
      clientRequestId: run.clientRequestId,
      fetchSnapshot: async () => {
        try {
          const res = await fetch(`/api/studio/conversations/${run.conversationId}/messages`, {
            cache: "no-store",
            credentials: "include",
            headers: await authHeaders(),
          });
          if (!res.ok) return null;
          const data = await res.json() as { messages?: ConversationMessage[]; revision?: number };
          return { messages: data.messages ?? [], revision: data.revision ?? 1 };
        } catch {
          return null;
        }
      },
    });
    if (!isCurrentProject()) return leftProject();
    const isSelected = getStore().selectedConversationId === run.conversationId;
    mobileDiag(
      "streaming",
      result.state === "unknown" ? "reconciliation_failed" : "reconciliation_completed",
      { state: result.state },
    );

    // Terminal canonical states end the tracked run — Stop no longer
    // targets it. "running"/"unknown" keep the identity so Stop remains
    // able to reach the (possibly still executing) server-side run.
    if (
      result.state !== "running" &&
      result.state !== "unknown" &&
      activeRunRef.current?.clientRequestId === run.clientRequestId
    ) {
      activeRunRef.current = null;
      // Terminal canonical state releases the composer lock. The send-path
      // finally does this idempotently; the recover/repoll paths (no send in
      // flight) would otherwise leave busy/streaming stuck true forever.
      getStore().setStreaming(false);
      setBusyState(false);
      // ACC-05 item 5b: a terminal canonical state must also END the
      // execution-store run. This reconcile path is the only finisher
      // for runs whose send already returned still-active
      // (approval-resumed runs observed via the repoll) — without
      // endRun the store kept isRunning=true forever and the worktab
      // showed "Run in progress" after the run had finished
      // (Acceptance Run 1 on 8935b2a9). "awaiting_approval" is a pause,
      // not an end: the execution run (and its preserved approval
      // gate) must survive until the resumed run settles.
      if (
        result.state === "completed" ||
        result.state === "failed" ||
        result.state === "cancelled"
      ) {
        useExecutionStore.getState().endRun(
          result.state === "cancelled"
            ? "cancelled"
            : result.state === "failed"
              ? "failed"
              : undefined,
          // ACC-06a item 2: settle the run's OWNING worktab too —
          // the reconciled conversation is not necessarily the
          // active tab (production "Run in progress" wart).
          run.conversationId,
        );
      }
    }

    // Non-terminal canonical states get a slow re-poll so a long-running
    // execution resolves to its real outcome without a manual reload.
    // Terminal states cancel any outstanding poll for this run.
    if (result.state === "running" || result.state === "unknown") {
      scheduleRunRepoll(run);
    } else if (repollKeyRef.current === run.clientRequestId) {
      clearRunRepoll();
    }

    const s = getStore();
    if (result.userMessage) {
      s.updateMessage(run.conversationId, run.optimisticUserId, {
        id: result.userMessage.id,
        content: result.userMessage.content,
        createdAt: result.userMessage.createdAt,
      });
    }
    if (result.revision != null) {
      // Per-conversation record (walk2 D5a): a reconciled run for a
      // conversation the user has since left still advances THAT
      // conversation's revision — and only that one's.
      s.setRevisionForConversation(run.conversationId, result.revision);
    }
    const persistedAssistant = result.assistantMessage;
    const persistedAssistantPatch = persistedAssistant
      ? { id: persistedAssistant.id, createdAt: persistedAssistant.createdAt }
      : {};
    const finish = (sendResult: SendResult) => ({ sendResult, state: result.state });

    switch (result.state) {
      case "completed": {
        const content = persistedAssistant?.content || opts.partialText || "";
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content,
          reasoning: opts.partialReasoning || undefined,
          status: "completed",
        });
        // A reconciled completion can still be a clarifying question — the
        // transport dropped mid-stream but the run finished asking the user
        // for input. Flag it so the composer never renders a Done card.
        return finish({
          accepted: true,
          persisted: true,
          reply: content,
          awaitingInput: endsWithClarifyingQuestion(content),
        });
      }
      case "awaiting_approval": {
        const pa = persistedAssistant?.pendingApproval ?? null;
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content: persistedAssistant?.content || opts.partialText || "",
          status: "awaiting_approval",
          pendingApproval: pa,
        });
        return finish({
          accepted: true,
          persisted: true,
          reply: persistedAssistant?.content,
          pendingApproval: pa,
        });
      }
      case "failed": {
        const failureText = persistedAssistant?.content || "The run failed on the server.";
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content: failureText,
          status: "failed",
        });
        // A self-settled timeout already carries its honest line in
        // the transcript; the banner would only flatten it to the
        // mobile snag copy. Genuine failures keep the banner.
        if (isSelected && !isTimeoutSettlementContent(failureText)) {
          setSendError(failureText);
        }
        return finish({ accepted: false, persisted: true, errorKind: "provider" });
      }
      case "cancelled": {
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content: persistedAssistant?.content || "Cancelled.",
          status: "cancelled",
        });
        // Deliberate Stop settles quietly (Larry, 2026-12-23): the
        // cancelled bubble already says so; raising sendError here
        // surfaced the mobile "We hit a snag" banner over a correct
        // stop while the voice session was still listening.
        if (isSelected) setSendError(null);
        return finish({ accepted: false, persisted: true, errorKind: "cancelled" });
      }
      case "running": {
        // The server confirms the run is still alive — keep the bubble in
        // its honest non-terminal state. A pending Stop shows "Stopping…",
        // never a premature "Cancelled" the server hasn't confirmed.
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content: persistedAssistant?.content || opts.partialText || "",
          status: reconciledAssistantStatus(result.state),
        });
        // Still working server-side: no banner and no "press Stop"
        // instruction — the working surface already says so, the
        // repoll applies the terminal state when it lands, and a
        // silent turn now settles itself server-side (2026-12-23).
        if (isSelected && opts.preferCancelled) {
          setSendError("Stopping… — waiting for the server to confirm.");
        }
        return finish({ accepted: false, persisted: true, errorKind: "network" });
      }
      default: {
        // "unknown" — canonical state could not be determined. Honest
        // non-terminal status only: never fake a failure or cancellation
        // the server hasn't persisted.
        s.updateMessage(run.conversationId, run.optimisticAssistantId, {
          ...persistedAssistantPatch,
          content: opts.partialText
            || "Connection lost before LiTT's result could be confirmed. LiTT may still be working — reload the page to check.",
          status: reconciledAssistantStatus(result.state),
        });
        if (isSelected) setSendError(
          opts.preferCancelled
            ? "Stop requested — but the server couldn't be reached to confirm. LiTT may still be working."
            : "Connection lost — couldn't confirm whether LiTT finished. Reload the page to check the result.",
        );
        return finish({ accepted: false, persisted: true, errorKind: "network" });
      }
    }
  }, [getStore, authHeaders, setSendError, setBusy, scheduleRunRepoll, clearRunRepoll]);

  useEffect(() => { reconcileAndApplyRef.current = reconcileAndApply; }, [reconcileAndApply]);

  // No dangling repoll timers after unmount.
  useEffect(() => clearRunRepoll, [clearRunRepoll]);

  // Recover a run interrupted by a page refresh (or tab crash) mid-run.
  // After loadMessages, a persisted message may still be "streaming" even
  // though this page never started a run. Rebuild the exact run identity
  // from the persisted user message's clientRequestId + the assistant
  // message's id (which the server uses as parentMessageId), then run the
  // standard reconciliation: Stop keeps working, busy stays true while the
  // server is still running, and a finished run resolves from canonical
  // state instead of leaving a stuck "thinking" bubble.
  const recoverInterruptedRuns = useCallback(async (conversationId: string) => {
    const store = getStore();
    const messages = store.messagesByConversationId[conversationId] ?? [];
    // Bind to the LATEST streaming assistant — a stale earlier streaming row
    // must not steal the Stop binding from the run that is actually live.
    const streamingAssistant = messages.findLast(
      (m) => m.role === "assistant" && m.status === "streaming",
    );
    if (!streamingAssistant) return;
    const userTurn = [...messages]
      .reverse()
      .find((m) => m.role === "user" && m.id === streamingAssistant.parentMessageId);
    const clientRequestId = userTurn?.clientRequestId;
    if (!clientRequestId) {
      // No run identity survived — resolve from canonical state so the
      // bubble can't stick forever. Treat it as an interrupted assistant.
      await reconcileAndApply({
        projectGeneration: projectGenerationRef.current,
        conversationId,
        clientRequestId: "",
        optimisticUserId: userTurn?.id ?? streamingAssistant.parentMessageId ?? "",
        optimisticAssistantId: streamingAssistant.id,
      }, {});
      return;
    }
    activeRunRef.current = {
      projectGeneration: projectGenerationRef.current,
      conversationId,
      clientRequestId,
      optimisticUserId: userTurn?.id ?? "",
      optimisticAssistantId: streamingAssistant.id,
    };
    setBusyState(true);
    store.setStreaming(true);
    await reconcileAndApply(activeRunRef.current, {});
  }, [getStore, reconcileAndApply, setBusy]);

  // Load conversations from server on mount
  // Synchronous project-switch signal — bumped the moment the user picks
  // another project (before router state settles), so an in-flight send
  // sees the switch at its pre-dispatch checkpoint.
  useEffect(() => {
    const handler = () => { projectGenerationRef.current += 1; };
    window.addEventListener("studio:project-switching", handler);
    return () => window.removeEventListener("studio:project-switching", handler);
  }, []);

  const loadConversations = useCallback(async () => {
    const projectId = getActiveProjectId(serverProjectId, userId);
    conversationsHydratedRef.current = false;
    const s = getStore();
    if (loadedProjectIdRef.current !== projectId) {
      if (loadedProjectIdRef.current !== null) {
        // This resets the browser view only. Do not stop the former
        // project's canonical run; reopening it can recover its state.
        useExecutionStore.getState().reset();
        setSendError(null);
        setFallbackNotice(null);
        setProjectDecisionPrompt(null);
      }
      s.resetForProject();
      loadedProjectIdRef.current = projectId;
      projectGenerationRef.current += 1;
      activeRunRef.current = null;
      clearRunRepoll();
      setBusyState(false);
    }
    // URL-conversation restore (staging 2026-12-29): a reload URL can
    // name ?conversation=<id> with NO ?project= — the normal shape
    // after a clean-start chat, where the server minted the bound
    // project and the client never pinned it. The project-scoped
    // list below can never contain that conversation (no project
    // resolved, or capabilities resolved a different one), so the
    // transcript was silently dropped and Studio landed on the
    // fresh "What do you want to create?" / No project state. The
    // unscoped list endpoint is owner-scoped, so resolve the named
    // conversation from it, select + load it, and pin its own
    // project into the URL (unless the URL explicitly names a
    // project — that chosen cross-project state is the send guard's
    // to own, so only the transcript restores there).
    const restoreUrlConversation = async (
      urlConversationId: string,
      generation: number,
    ): Promise<boolean> => {
      try {
        const res = await fetch("/api/studio/conversations", {
          cache: "no-store",
          credentials: "include",
          headers: await authHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return false;
        const data = await res.json().catch(() => null);
        if (projectGenerationRef.current !== generation) return false;
        if (creatingNewChatRef.current) return false;
        const all = ((data as { conversations?: Conversation[] } | null)
          ?.conversations ?? []) as Conversation[];
        const found = all.find((c) => c.id === urlConversationId);
        if (!found) return false;
        const { agentSlug } = parseConversationFromUrl(searchParamsRef.current);
        const agentInstanceFromUrl =
          searchParamsRef.current?.get("agentInstance") ?? null;
        s.setConversations(all.filter((c) => c.projectId === found.projectId));
        s.selectConversation(found.id);
        if (agentInstanceFromUrl) {
          useStudioAgentStore
            .getState()
            .setActiveAgentInstance(agentInstanceFromUrl, agentSlug ?? undefined);
        } else if (agentSlug) {
          s.setActiveAgent(agentSlug);
          setActiveAgentId(agentSlug);
        }
        const explicitUrlProjectId = searchParamsRef.current?.get("project") ?? null;
        if (found.projectId && !explicitUrlProjectId && found.projectId !== projectId) {
          // Adopt the conversation's project BEFORE pinning it in
          // the URL: the pin re-runs this loader with that project,
          // and loadedProjectIdRef already naming it keeps the
          // re-run from resetting the just-restored selection.
          loadedProjectIdRef.current = found.projectId;
          setActiveProjectId(found.projectId, userId);
          const params = new URLSearchParams(
            searchParamsRef.current?.toString() ?? "",
          );
          params.set("project", found.projectId);
          params.set("conversation", found.id);
          router.replace(`${pathname}?${params.toString()}`, { scroll: false });
        }
        await loadMessages(found.id);
        if (
          projectGenerationRef.current === generation &&
          getStore().selectedConversationId === found.id
        ) {
          await recoverInterruptedRuns(found.id);
        }
        return true;
      } catch {
        return false;
      }
    };

    if (!projectId) {
      const { conversationId: urlConversationId } = parseConversationFromUrl(
        searchParamsRef.current,
      );
      const liveSelection = getStore().selectedConversationId;
      if (
        urlConversationId &&
        !creatingNewChatRef.current &&
        liveSelection !== urlConversationId
      ) {
        s.setLoading(true);
        try {
          await restoreUrlConversation(
            urlConversationId,
            projectGenerationRef.current,
          );
        } finally {
          s.setLoading(false);
        }
      }
      conversationsHydratedRef.current = true;
      return;
    }

    const generation = projectGenerationRef.current;
    const isCurrent = () => projectGenerationRef.current === generation && loadedProjectIdRef.current === projectId;
    s.setLoading(true);
    try {
      const res = await fetch(`/api/studio/conversations?projectId=${encodeURIComponent(projectId)}`, {
        cache: "no-store",
        credentials: "include",
        headers: await authHeaders(),
        // Bounded: a hung list must not leave Studio in a perpetual
        // loading state on mount.
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!isCurrent()) return;
      const conversations = (data.conversations || []) as Conversation[];
      s.setConversations(conversations);

      // A re-run of this loader must not clobber a live selection. The
      // loader's identity follows authHeaders → getToken, so Clerk
      // identity churn re-runs it — and right after "+ New Chat" the
      // freshly created conversation is selected while the URL still
      // names the previous one (router.replace commits async), so
      // re-applying the URL/first-conversation selection here silently
      // undid the click (live proof 2026-11-15). Initial selection
      // applies only when there is no live selection to keep: first
      // mount, a project switch (which resets the store first), or the
      // selected conversation no longer exists.
      const liveSelection = getStore().selectedConversationId;
      const keepSelection =
        creatingNewChatRef.current ||
        (liveSelection !== null && conversations.some((c) => c.id === liveSelection));
      if (!keepSelection) {
        const { conversationId, agentSlug } = parseConversationFromUrl(searchParamsRef.current);
        const agentInstanceFromUrl = searchParamsRef.current?.get("agentInstance") ?? null;
        // A selection that is not in THIS project's freshly fetched
        // list belongs to another project (or no longer exists):
        // clear it rather than leave the previous project's chat on
        // screen under this project's Board (walk2 D1, 2026-12-19).
        // Optimistic ids are exempt — a just-created conversation is
        // selected before it can appear in a fetched list.
        if (
          liveSelection !== null &&
          !isOptimisticConversationId(liveSelection) &&
          !conversations.some((c) => c.id === liveSelection)
        ) {
          s.selectConversation(null);
        }
        // A URL conversation id that is not in this project's list
        // is treated as absent (walk2 D1): before this, a stale URL
        // naming the PREVIOUS project's conversation made the first
        // branch miss and the restore branch below unreachable (it
        // required no conversation in the URL at all), so nothing
        // was selected and the previous chat stayed on screen.
        const urlConversationId =
          conversationId && conversations.some((c) => c.id === conversationId)
            ? conversationId
            : null;
        // Named in the URL but not in THIS project's list: when the
        // URL names no project, the resolved project is only a
        // capabilities fallback and the conversation's own project
        // wins (restoreUrlConversation pins it). When the URL names
        // a project explicitly, the transcript still restores and
        // the cross-project send guard owns the mismatch. Only a
        // conversation the owner-scoped list cannot find at all
        // falls through to the project-open restore below.
        if (conversationId && !urlConversationId) {
          const restored = await restoreUrlConversation(conversationId, generation);
          if (restored) {
            conversationsHydratedRef.current = true;
            getStore().setLoading(false);
            return;
          }
        }
        if (urlConversationId) {
          s.selectConversation(urlConversationId);
          if (agentInstanceFromUrl) {
            useStudioAgentStore.getState().setActiveAgentInstance(agentInstanceFromUrl, agentSlug ?? undefined);
          } else if (agentSlug) {
            s.setActiveAgent(agentSlug);
            setActiveAgentId(agentSlug);
          }
          await loadMessages(urlConversationId);
          if (isCurrent() && getStore().selectedConversationId === urlConversationId) {
            await recoverInterruptedRuns(urlConversationId);
          }
        } else if (!urlConversationId) {
          // Project-open restore (walk fix, 2026-12-18): landing on
          // /studio?project=<id> with no conversation named — the
          // /projects Open/Resume path — used to show an empty
          // "Conversation start" even though the project HAS a
          // conversation (the one that built it): the transcript only
          // ever restored from an explicit conversation ID, so the
          // history Larry needed to read what LiTT did never came
          // with the project. When the URL explicitly names THIS
          // project, surface its conversation: the remembered one
          // when the validated last-active record (PR #1290's
          // user_active_project.conversation_id) points at this
          // project AND names a conversation in this project's own
          // list, otherwise the project's most recent conversation
          // (the list is owner-scoped, project-filtered and
          // newest-first, so the fallback can never reach another
          // user or project). Selection + message load only —
          // nothing executes. An explicit conversation in the URL
          // still wins (handled above); a bare landing keeps the
          // remembered-restore effect's path and its dismissal rule.
          const urlProjectId = searchParamsRef.current?.get("project") ?? null;
          if (urlProjectId === projectId && conversations.length > 0) {
            let restoredId: string | null = null;
            try {
              const resolveRes = await fetch("/api/project/resolve", {
                credentials: "same-origin",
                cache: "no-store",
              });
              if (resolveRes.ok) {
                const resolveData = (await resolveRes
                  .json()
                  .catch(() => null)) as {
                  restore?: {
                    projectId: string;
                    conversationId: string | null;
                  } | null;
                } | null;
                const restore = resolveData?.restore;
                if (
                  restore?.projectId === projectId &&
                  restore.conversationId &&
                  conversations.some((c) => c.id === restore.conversationId)
                ) {
                  restoredId = restore.conversationId;
                }
              }
            } catch {
              // Best-effort — fall through to the most recent conversation.
            }
            restoredId ??= conversations[0].id;
            if (
              isCurrent() &&
              !creatingNewChatRef.current &&
              getStore().selectedConversationId === null
            ) {
              s.selectConversation(restoredId);
              await loadMessages(restoredId);
              if (isCurrent() && getStore().selectedConversationId === restoredId) {
                await recoverInterruptedRuns(restoredId);
              }
            }
          }
        }
      }
      if (isCurrent()) conversationsHydratedRef.current = true;
    } catch {
      // Non-fatal — offline or server unavailable
    } finally {
      if (isCurrent()) getStore().setLoading(false);
    }
  }, [getStore, setActiveAgentId, loadMessages, recoverInterruptedRuns, serverProjectId, userId, authHeaders, clearRunRepoll, setBusy, setSendError, setFallbackNotice, router, pathname]);

  // Create a new conversation
  const createConversation = useCallback(async (
    options?: { optimisticConversationId?: string; forceNew?: boolean },
  ): Promise<Conversation | null> => {
    const generation = projectGenerationRef.current;
    const isCurrentProject = () => projectGenerationRef.current === generation;
    let projectId = getActiveProjectId(serverProjectId, userId);
    // Clean New Chat (Larry, 2026-12-16): the old transcript — stale
    // failures included — leaves the screen the moment New Chat is
    // tapped, not when the server answers. Selection clears to the
    // empty view; failure restores the previous conversation.
    const previousSelection = options?.forceNew ? getStore().selectedConversationId : null;
    if (options?.forceNew) {
      creatingNewChatRef.current = true;
      getStore().selectConversation(null);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("studio:new-chat"));
    }
    const restorePreviousSelection = () => {
      if (!options?.forceNew) return;
      creatingNewChatRef.current = false;
      if (previousSelection && getStore().selectedConversationId === null) {
        getStore().selectConversation(previousSelection);
      }
    };

    try {
      const res = await fetch("/api/studio/conversations", {
        method: "POST",
        credentials: "include",
        headers: await authHeaders(true),
        body: JSON.stringify({
          projectId: projectId || undefined,
          activeAgentSlug: activeAgentId,
          // Explicit New Chat only: the server must mint a fresh
          // conversation instead of reusing an existing empty one —
          // the reusable one can be the conversation already on
          // screen, which made the button read as dead (live proof
          // 2026-11-15). Implicit creation (first send) keeps reuse.
          forceNew: options?.forceNew ? true : undefined,
        }),
      });
      if (!res.ok) {
        const errorBody = await res.json().catch(() => null);
        restorePreviousSelection();
        if (!isCurrentProject()) return null;
        if (res.status === 429) {
          const retryAfter = res.headers.get("Retry-After");
          const secs = retryAfter ? parseInt(retryAfter, 10) : 60;
          setSendError(`You're sending messages too fast. Try again in ${secs} second${secs > 1 ? "s" : ""}.`);
        } else {
          setSendError(res.status === 401
            ? "Your Studio session expired. Refresh the page and sign in again."
            : errorBody?.error || `Failed to create conversation (${res.status}).`);
        }
        return null;
      }
      const data = await res.json();
      if (!isCurrentProject()) { restorePreviousSelection(); return null; }
      creatingNewChatRef.current = false;
      const conversation = data.conversation as Conversation;
      projectId = data.projectId ?? conversation.projectId ?? projectId;
      if (projectId) setActiveProjectId(projectId, userId);
      const s = getStore();
      if (options?.optimisticConversationId) {
        const optimisticMessages = s.messagesByConversationId[options.optimisticConversationId] ?? [];
        if (optimisticMessages.length > 0) {
          s.setMessages(conversation.id, optimisticMessages);
        }
      }
      // The server may return an existing empty conversation for a bare
      // "New Chat" (empty-conversation reuse) — never list it twice.
      s.setConversations([conversation, ...s.conversations.filter((c) => c.id !== conversation.id)]);
      s.selectConversation(conversation.id);
      if (!options?.optimisticConversationId) {
        s.setMessages(conversation.id, []);
      }
      s.setRevision(1);
      return conversation;
    } catch {
      restorePreviousSelection();
      if (isCurrentProject()) setSendError("Network error while creating conversation.");
      return null;
    }
  }, [getStore, activeAgentId, serverProjectId, userId, authHeaders, setSendError]);

  // Sync URL when conversation or agent changes
  const syncUrl = useCallback(() => {
    if (isSyncingFromUrl.current) return;
    const urlConversationId = parseConversationFromUrl(searchParams).conversationId;
    if (shouldDeferConversationUrlSync(
      conversationsHydratedRef.current,
      urlConversationId,
      selectedConversationId,
    )) return;
    const conversationForUrl = selectedConversationId?.startsWith(OPTIMISTIC_CONVERSATION_ID_PREFIX)
      ? null
      : selectedConversationId;
    const params = serializeConversationToUrl(
      conversationForUrl,
      activeAgentId as AgentSlug,
      searchParams,
    );
    const target = `${pathname}${params.toString() ? `?${params.toString()}` : ""}`;
    // Avoid router.replace loop — only replace if the URL actually changes
    if (target !== `${pathname}${searchParams.toString() ? `?${searchParams.toString()}` : ""}`) {
      router.replace(target, { scroll: false });
    }
  }, [selectedConversationId, activeAgentId, searchParams, router, pathname]);

  // Sync from URL on mount and browser navigation
  useEffect(() => {
    isSyncingFromUrl.current = true;
    const s = getStore();
    if (s.selectedConversationId?.startsWith(OPTIMISTIC_CONVERSATION_ID_PREFIX)) {
      isSyncingFromUrl.current = false;
      return;
    }
    const { conversationId, agentSlug } = parseConversationFromUrl(searchParams);
    const agentInstanceFromUrl = searchParams.get("agentInstance") ?? null;
    // Apply the URL's conversation only when it actually CHANGED since
    // this effect last applied one (a real navigation: deep link, back /
    // forward, or the replace committed after a local selection). This
    // effect also re-runs when its callback dependencies change identity
    // (authHeaders → getToken churn), and on those re-runs the committed
    // URL can still name the conversation the user just left via
    // "+ New Chat" — router.replace commits async — so re-applying it
    // silently undid the click and, with selection back at the URL id,
    // syncUrl never wrote the new one (dead button, live proof
    // 2026-11-15).
    if (conversationId !== lastUrlConversationIdRef.current) {
      lastUrlConversationIdRef.current = conversationId;
      if (conversationId !== s.selectedConversationId) {
        if (conversationId && s.conversations.some((c) => c.id === conversationId)) {
          s.selectConversation(conversationId);
          // Recovering interrupted runs is required here, not just on initial
          // load — navigating to a conversation with an in-flight run (sidebar
          // click, back button) must re-bind Stop and reconcile the bubble,
          // not show a permanently-streaming orphan.
          void loadMessages(conversationId).then(() => recoverInterruptedRuns(conversationId));
        } else if (!conversationId && s.selectedConversationId) {
          s.selectConversation(null);
        }
      }
    }
    if (agentInstanceFromUrl) {
      useStudioAgentStore.getState().setActiveAgentInstance(agentInstanceFromUrl, agentSlug ?? undefined);
    } else if (agentSlug && agentSlug !== activeAgentIdRef.current) {
      s.setActiveAgent(agentSlug);
      setActiveAgentId(agentSlug);
    }
    isSyncingFromUrl.current = false;
  }, [searchParams, getStore, loadMessages, recoverInterruptedRuns, setActiveAgentId]);

  // Sync URL when state changes
  useEffect(() => {
    syncUrl();
  }, [syncUrl]);

  // Clear stale project IDs from other users on sign-in
  useEffect(() => {
    if (userId) {
      clearStaleProjectIds(userId);
    }
  }, [userId]);

  // Clear requiresReauth when Clerk reports a valid signed-in session again
  useEffect(() => {
    if (isLoaded && isSignedIn) {
      setRequiresReauth(false);
    }
  }, [isLoaded, isSignedIn]);

  // Load conversations on mount
  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  const rememberedRestoreRef = useRef(false);
  // Reload restore (rerun #4 defect #4, 2026-12-18): a plain reload
  // landing on a bare /studio URL came back with a blank chat —
  // nothing restored the remembered conversation even though
  // user_active_project records it (and, before this fix, the send
  // path never updated that record after a build). When the URL
  // names no conversation, restore the remembered one through the
  // validated resolve endpoint — the same context the entry
  // indicator links to: write project+conversation into the URL and
  // let the normal loader select it and load its messages. Restore
  // is context only; nothing executes. An explicit conversation in
  // the URL always wins, a selection made while the fetch is in
  // flight is never overridden, and a remembered indicator the user
  // dismissed this session is not forced back on them.
  useEffect(() => {
    if (rememberedRestoreRef.current) return;
    if (!userId) return;
    const sp = searchParamsRef.current;
    if (sp && parseConversationFromUrl(sp).conversationId) {
      rememberedRestoreRef.current = true;
      return;
    }
    // An explicit project in the URL wins over the remembered pair
    // (walk2 D1, 2026-12-19): landing on /studio?project=<id> — the
    // project picker, the /projects Open path — must open THAT
    // project's chat. Before this guard, a load with an explicit
    // project and no conversation still fetched the remembered
    // user_active_project pair and router.replace'd BOTH params to
    // it, so the Board followed the pick while the chat showed the
    // remembered project's conversation — Larry's swapped-chats walk
    // failure. The loader's project-open restore owns selection for
    // a picked project; a bare /studio landing (no project named)
    // still restores the remembered pair below.
    if (sp?.get("project")) {
      rememberedRestoreRef.current = true;
      return;
    }
    if (getStore().selectedConversationId) return;
    rememberedRestoreRef.current = true;
    void (async () => {
      try {
        const res = await fetch("/api/project/resolve", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json().catch(() => null)) as {
          restore?: {
            projectId: string;
            conversationId: string | null;
            workspaceTool: string | null;
          } | null;
        } | null;
        const restore = data?.restore;
        if (!restore?.conversationId) return;
        if (creatingNewChatRef.current) return;
        if (getStore().selectedConversationId) return;
        try {
          if (
            window.sessionStorage.getItem(
              restoreIndicatorDismissalKey(restore.projectId),
            )
          ) {
            return;
          }
        } catch {
          // Storage unavailable — restore anyway.
        }
        const params = new URLSearchParams(
          searchParamsRef.current?.toString() ?? "",
        );
        params.set("project", restore.projectId);
        params.set("conversation", restore.conversationId);
        // Persisted workspaceTool is context, not a request (Larry,
        // 2026-12-30): writing tool=preview here replayed as an
        // explicit deep link and summoned the Board over plain chat
        // on reload. Restore lands chat-first; the panel is one tap
        // away and an explicit tool link still opens it.
        params.set("tool", "chat");
        router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      } catch {
        // Restore is best-effort — a failure leaves the clean entry.
      }
    })();
  }, [userId, getStore, pathname, router]);

  // Chat/Board coherence invariant (walk2 D1, 2026-12-19): when the
  // URL names a project and names NO conversation, the selected
  // conversation must belong to that project. The loader and the
  // restore effect above are the primary defenses; this effect is
  // the backstop for the races between them (a stale list landing
  // after a switch, a restore racing a pick). When the store's own
  // list proves the selection belongs to another project, clear
  // it — the loader's project-open restore then selects this
  // project's own conversation.
  //
  // The scoping is deliberate: a conversation explicitly named in
  // the URL (?conversation=) is a chosen cross-project state the
  // server-side stop-and-ask guard owns (the chat belongs to
  // project A, the user is viewing project B, and a send asks
  // before running) — clearing it here would break that guard's
  // contract. Skipped too when the selection cannot be verified
  // (not in the list yet, optimistic id, or no project named):
  // clearing on suspicion would break the new-chat flow.
  useEffect(() => {
    if (!selectedConversationId) return;
    if (isOptimisticConversationId(selectedConversationId)) return;
    const sp = searchParamsRef.current;
    if (!sp?.get("project")) return;
    if (parseConversationFromUrl(sp).conversationId) return;
    const effectiveProjectId = getActiveProjectId(serverProjectId, userId);
    if (!effectiveProjectId) return;
    const selected = conversations.find((c) => c.id === selectedConversationId);
    if (!selected) return;
    if (selected.projectId && selected.projectId !== effectiveProjectId) {
      getStore().selectConversation(null);
    }
  }, [selectedConversationId, conversations, serverProjectId, userId, getStore]);

  // The send function — matches useStudioConversation's contract
  const send = useCallback(
    async (
      value: string,
      attachments?: string[],
      projectResume?: { decision: "switch" | "rebind"; clientRequestId: string; confirmedProjectId: string },
      sendOpts?: { retryOfMessageId?: string },
    ): Promise<SendResult> => {
      const text = value.trim();
      // busyRef (not `busy` state) closes the double-submit race: two
      // triggers in the same tick both read stale state before either
      // re-render lands, but the ref flips synchronously the instant
      // the first one proceeds (see setBusyState).
      if ((!text && !attachments?.length) || busyRef.current) return { accepted: false, persisted: false };

      // Do not send until Clerk has loaded the session, and block sends
      // while reauthentication is required (expired session banner shown).
      // errorKind "loading" (not bare accepted:false, 2026-12-03 Studio
      // reliability audit) distinguishes "ask again in a moment" from a
      // real failure — a brief isLoaded=false tick (remount, Fast Refresh,
      // Clerk re-sync) must not read the same as auth/network/provider
      // rejection to any caller branching on errorKind.
      if (!isLoaded) return { accepted: false, persisted: false, errorKind: "loading" };
      if (requiresReauth) return { accepted: false, persisted: false, errorKind: "auth" };

      // Capture the project generation — checked before dispatch so a
      // mid-send project switch can't route this message to the wrong
      // project's conversation.
      const sendGeneration = projectGenerationRef.current;
      const isCurrentProject = () => projectGenerationRef.current === sendGeneration;
      const detachedSend: SendResult = { accepted: false, persisted: false, detached: true };

      // 1. Slash commands — local, no server call
      const localCommand = parseBuilderLocalCommand(text);
      if (localCommand) {
        const s = getStore();
        const convId = s.selectedConversationId ?? "";
        // Helper to add a local-only ephemeral message (not persisted to server)
        const addLocalMessage = (content: string) => {
          if (!convId) return;
          s.addMessage(convId, {
            id: `local_assistant_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            content,
            agentSlug: activeAgentId as AgentSlug,
            agentMode: activeAgentMode,
            status: "completed",
            createdAt: new Date().toISOString(),
            parentMessageId: null,
            regenerationOfMessageId: null,
          });
        };
        switch (localCommand.type) {
          case "clear":
            s.setMessages(convId, []);
            addLocalMessage("Screen cleared. Previous messages are still saved on the server and will reappear on refresh.");
            return { accepted: true, persisted: true };
          case "new":
            void createConversation({ forceNew: true });
            return { accepted: true, persisted: true };
          case "terminal":
            onRouteToolAction?.("terminal");
            addLocalMessage("Opening Terminal.");
            return { accepted: true, persisted: true };
          case "sessions": {
            const sessionsList = s.conversations.length > 0
              ? s.conversations.map((c, i) => `${i + 1}. ${c.title || "Untitled"}${c.id === convId ? " (active)" : ""}`).join("\n")
              : "No conversations yet. Type /new to start one.";
            addLocalMessage(`Your conversations:\n\n${sessionsList}`);
            return { accepted: true, persisted: true };
          }
          case "delete": {
            const convId = s.selectedConversationId;
            const conv = s.getSelectedConversation();
            // An optimistic "pending_*" selection has no server row to
            // delete — dropping the local selection is the whole operation.
            if (convId && isOptimisticConversationId(convId)) {
              s.setMessages(convId, []);
              s.selectConversation(null);
              return { accepted: true, persisted: true };
            }
            if (convId && conv && window.confirm(`Delete "${conv.title || "this conversation"}"?`)) {
              try {
                const res = await fetch(`/api/studio/conversations/${convId}`, {
                  method: "DELETE",
                  credentials: "include",
                  headers: await authHeaders(),
                });
                if (!res.ok) {
                  setSendError("Failed to delete conversation. Please try again.");
                  return { accepted: false, persisted: false };
                }
                s.setConversations(s.conversations.filter((c) => c.id !== convId));
                s.selectConversation(null);
              } catch {
                setSendError("Network error while deleting conversation.");
                return { accepted: false, persisted: false };
              }
            }
            return { accepted: true, persisted: true };
          }
          case "rename": {
            const convId = s.selectedConversationId;
            // Optimistic "pending_*" ids have no server row to PATCH, and
            // no conversations-list entry to retitle — nothing to do yet.
            if (localCommand.title && convId && !isOptimisticConversationId(convId)) {
              try {
                const res = await fetch(`/api/studio/conversations/${convId}`, {
                  method: "PATCH",
                  credentials: "include",
                  headers: await authHeaders(true),
                  body: JSON.stringify({ expectedRevision: s.revision, patch: { title: localCommand.title } }),
                });
                if (res.ok) {
                  s.setConversations(s.conversations.map((c) => c.id === convId ? { ...c, title: localCommand.title! } : c));
                } else {
                  setSendError("Failed to rename conversation.");
                }
              } catch {
                setSendError("Network error while renaming conversation.");
              }
            }
            return { accepted: true, persisted: true };
          }
          case "help":
            addLocalMessage([
              "Studio Commands:",
              "  /new — Start a new conversation",
              "  /rename <title> — Rename this conversation",
              "  /delete — Delete this conversation",
              "  /sessions — List your conversations",
              "  /clear — Clear the screen (messages stay on server)",
              "  /terminal — Open the terminal",
              "  /help — Show this help",
              "",
              "LiTT Runtime Commands (same as CLI):",
              "  /status — Show project status (git, branch, changes)",
              "  /diff — Show uncommitted changes",
              "  /check — Run TypeScript typecheck",
              "  /test — Run test suite",
              "  /build — Run production build",
              "  /debug — Run tests with verbose output",
              "  /ship — Run check → test → build (pre-flight)",
            ].join("\n"));
            return { accepted: true, persisted: true };
          case "runtime": {
            // Runtime commands route through the canonical CommandRouter
            // via the web command bridge → terminal-server → agent-core.
            // This is the SAME implementation as `litt status/diff/check/test/build`.
            const cmd = localCommand.command;
            addLocalMessage(`Running \`/${cmd}\` via canonical CommandRouter…`);

            // The bridge resolves the workspace from the project the caller
            // owns, so the active project has to be named. Without it the
            // command ran in terminal-server's own process cwd rather than
            // against this project's workspace.
            const commandProjectId = getActiveProjectId(serverProjectId, userId);
            if (!commandProjectId) {
              addLocalMessage(
                `Cannot run \`/${cmd}\` — no active project. Open or create a project first.`,
              );
              return { accepted: true, persisted: true };
            }

            try {
              const res = await fetch("/api/studio/command", {
                method: "POST",
                credentials: "include",
                headers: await authHeaders(true),
                body: JSON.stringify({
                  command: cmd,
                  args: localCommand.args ? { query: localCommand.args } : undefined,
                  projectId: commandProjectId,
                }),
              });
              const payload = await res.json().catch(() => null) as {
                ok?: boolean;
                runId?: string;
                error?: string;
                result?: {
                  command?: string;
                  result?: { success?: boolean; message?: string; data?: Record<string, unknown> };
                  project?: { name?: string; branch?: string | null; root?: string };
                };
              } | null;

              if (!res.ok || !payload) {
                addLocalMessage(`❌ \`${cmd}\` failed: ${payload?.error ?? "No response from terminal server"}`);
              } else {
                const r = payload.result?.result;
                const success = payload.ok ?? r?.success ?? false;
                const message = r?.message ?? "";
                const projectName = payload.result?.project?.name ?? "";
                const branch = payload.result?.project?.branch ?? "";

                // Format output based on command type
                let output: string;
                if (cmd === "status") {
                  output = [
                    `**${projectName || "Project"}** ${branch ? `\`${branch}\`` : ""}`,
                    "",
                    message,
                  ].filter(Boolean).join("\n");
                } else if (cmd === "diff") {
                  output = message || "(no changes)";
                } else {
                  const status = success ? "✅ PASS" : "❌ FAIL";
                  output = `${status} — \`${cmd}\`\n${message}`;
                }
                addLocalMessage(output);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : "Network error";
              addLocalMessage(`❌ \`${cmd}\` error: ${msg}`);
            }
            return { accepted: true, persisted: true };
          }
          default:
            return { accepted: true, persisted: true };
        }
      }

      // 2. Deterministic product intents before any LLM call.
      // generate_image is deliberately NOT short-circuited (board-only
      // rebuild, Larry 2026-11-14): an image request must reach the agent
      // run, whose image.generate tool generates INSIDE this chat, renders
      // the result inline, and persists it to the Asset Lake (where the
      // board Media panel lists it). The old short-circuit bounced the
      // user out to the Image Studio tool page instead.
      const intent = detectIntent(text);
      if (intent && intent.intent !== "generate_image" && intent.intent !== "generate_code" && intent.intent !== "chat" && intent.intent !== "unknown") {
        const intentMessage = buildIntentResponseMessage(intent, {
          terminalConnected: runtimeContext.terminalStatus === "connected",
        });
        const s = getStore();
        const convId = s.selectedConversationId ?? "";
        if (convId) {
          s.addMessage(convId, {
            id: `local_user_${Date.now()}`,
            role: "user",
            content: text,
            agentSlug: null,
            agentMode: null,
            status: "completed",
            createdAt: new Date().toISOString(),
            parentMessageId: null,
            regenerationOfMessageId: null,
          });
          s.addMessage(convId, {
            id: `local_assistant_${Date.now()}`,
            role: "assistant",
            content: intentMessage,
            agentSlug: activeAgentId as AgentSlug,
            agentMode: activeAgentMode,
            status: "completed",
            createdAt: new Date().toISOString(),
            parentMessageId: null,
            regenerationOfMessageId: null,
          });
        }
        dispatchStudioIntent(intent, {
          onRouteToolAction,
          onRouteInspectorAction,
          onRunHealthChecks,
          onOpenProjectNameDialog,
          onOpenImageStudio,
          onOpenVideoStudio,
          onOpenMusicStudio,
          onNavigate: (url) => {
            if (typeof window !== "undefined") window.location.href = url;
          },
        });
        return {
          accepted: true,
          persisted: true,
          reply: intentMessage,
          // P1-1 + conversational lifecycle repair (2026-11-29): EVERY
          // short-circuited deterministic intent lands here — none of them
          // is an agent run, so none of them may render the "Done · No
          // files changed" completion card (it would fake a generation
          // success). generate_music opens the Music Studio that way
          // (ART-20261111-035). generate_image no longer reaches this
          // branch — it falls through to the real agent run above.
          suppressCompletion: true,
        };
      }

      // F1 slice C — the active selection reaches the ACTUAL LLM request,
      // not just composer chrome. The server already forwards the legacy
      // previewSelection {label, selector, tagName} as its own
      // "[Preview selection context]" block; when the selection is a full
      // StudioSelectionPayload (kind/sourceFile/route — fields the server
      // block doesn't carry) prepend a compact, clearly-marked block to
      // the outgoing message so "make it bigger" gives the model the
      // element's label AND source. Slash-command and intent detection
      // above intentionally run on the raw text.
      const activeSelection = previewSelectionRef.current ?? null;
      const selectionContextBlock = isStudioSelectionPayload(activeSelection)
        ? formatSelectionContextBlock(activeSelection)
        : null;
      const outgoingText = selectionContextBlock ? `${selectionContextBlock}\n${text}` : text;

      // 3. Ensure we have a conversation
      const s = getStore();
      let conversationId = s.selectedConversationId;
      // Snapshot state before seeding optimistic messages so we can roll back
      // cleanly on any failure (401, 403, network, conflict, abort).
      const previousConversationId = s.selectedConversationId;
      const previousMessagesByConversationId = { ...s.messagesByConversationId };
      // A project-guard resubmit reuses the original clientRequestId so
      // the server treats it as the idempotent continuation of the
      // stopped send (whose user message is already persisted).
      const clientRequestId = projectResume?.clientRequestId ?? generateClientRequestId();
      const optimisticUserId = `optimistic_${clientRequestId}`;
      const optimisticAssistantId = `optimistic_assistant_${clientRequestId}`;
      const optimisticTimestamp = new Date().toISOString();
      const optimisticUserMessage = {
        id: optimisticUserId,
        role: "user",
        content: outgoingText,
        agentSlug: null,
        agentMode: null,
        status: "completed",
        createdAt: optimisticTimestamp,
        parentMessageId: null,
        regenerationOfMessageId: null,
      } as CanonicalChatMessage;
      const optimisticAssistantMessage = {
        id: optimisticAssistantId,
        role: "assistant",
        content: "",
        agentSlug: activeAgentId as AgentSlug,
        agentMode: activeAgentMode,
        status: "streaming",
        createdAt: optimisticTimestamp,
        parentMessageId: optimisticUserId,
        regenerationOfMessageId: null,
      } as CanonicalChatMessage;

      const seedOptimisticMessages = (id: string) => {
        const current = getStore();
        current.selectConversation(id);
        // Preserve the visible transcript. Replacing this array on every send
        // made earlier LiTT replies appear to vanish from the page.
        current.setMessages(id, [
          ...current.getMessages().filter((m) => !m.id.startsWith("optimistic_")),
          // On a project-guard resubmit the user message is already
          // persisted and visible — stage only the assistant bubble.
          ...(projectResume ? [] : [optimisticUserMessage]),
          optimisticAssistantMessage,
        ]);
      };

      // Rollback helper — removes both optimistic messages and restores the
      // previous conversation selection. Called on every failure path where
      // the user message was NOT persisted to the server.
      const rollbackOptimistic = (targetConversationId: string | null) => {
        const rb = getStore();
        if (targetConversationId) {
          const existing = previousMessagesByConversationId[targetConversationId] ?? [];
          rb.setMessages(targetConversationId, existing);
        }
        // If a temporary pending_* conversation was created, clean up its
        // messages and restore the previous selection.
        if (
          previousConversationId !== targetConversationId &&
          targetConversationId?.startsWith(OPTIMISTIC_CONVERSATION_ID_PREFIX)
        ) {
          rb.setMessages(targetConversationId, []);
          rb.selectConversation(previousConversationId);
        }
      };

      setBusyState(true);
      useExecutionStore.getState().startRun();

      if (!conversationId) {
        const optimisticConversationId = `${OPTIMISTIC_CONVERSATION_ID_PREFIX}${clientRequestId}`;
        seedOptimisticMessages(optimisticConversationId);
        const conv = await createConversation({ optimisticConversationId });
        if (!isCurrentProject()) return detachedSend;
        if (!conv) {
          // Conversation creation failed (401/403/network) — roll back all
          // optimistic state and require reauthentication if it was a 401.
          rollbackOptimistic(optimisticConversationId);
          useExecutionStore.getState().endRun("failed");
          setBusyState(false);
          if (sendErrorRef.current?.includes("session expired")) {
            setRequiresReauth(true);
            mobileDiag("auth", "conversation_create_reauth_required");
            return { accepted: false, persisted: false, errorKind: "auth" };
          }
          mobileDiag("chat_api", "conversation_create_failed");
          return { accepted: false, persisted: false, errorKind: "network" };
        }
        conversationId = conv.id;
      } else {
        seedOptimisticMessages(conversationId);
      }

      // After this point conversationId is guaranteed non-null (either
      // pre-existing or just created). Capture a narrowed const for closures.
      const activeConversationId = conversationId;
      // Track the run immediately so a Stop pressed before dispatch still
      // reaches the cancel endpoint — the server records it as a pending
      // cancellation that pre-aborts the run when it registers.
      const runInfo: ActiveRun = {
        projectGeneration: sendGeneration,
        conversationId: activeConversationId,
        clientRequestId,
        optimisticUserId,
        optimisticAssistantId,
      };
      activeRunRef.current = runInfo;

      // Clear any previous send error
      setSendError(null);
      // A fresh send supersedes any stopped send still awaiting a
      // project decision; a resubmit IS that decision, so it keeps it.
      if (!projectResume) setProjectDecisionPrompt(null);

      // 4. Real LLM call through canonical API
      getStore().setStreaming(true);
      let requestController: AbortController | null = null;
      let requestTimeoutId: ReturnType<typeof setTimeout> | null = null;
      // True once the POST has been dispatched — a transport failure after
      // this point can mean the server accepted the run and is still
      // executing, so canonical state must be reconciled before any failure
      // is declared.
      let requestDispatched = false;
      let endRunReason: string | undefined;
      // Streamed content accumulated before any transport loss — preserved
      // through reconciliation so a dead connection doesn't erase it.
      let assistantText = "";
      let reasoningText = "";
      // Set when canonical reconciliation confirms the server is still
      // executing — the composer stays in Stop mode, the run stays
      // tracked, and busy/streaming are NOT released in finally. The
      // fetch lifecycle is not the execution lifecycle.
      let runStillActive = false;
      explicitCancelRef.current = false;

      // Transport loss (or any post-dispatch failure) must not declare a
      // false failure — reconcile the canonical persisted state instead.
      const reconcileAfterTransportLoss = async (opts: {
        preferCancelled?: boolean;
        partialText?: string;
        partialReasoning?: string;
      }): Promise<SendResult> => {
        const { sendResult, state } = await reconcileAndApply(runInfo, opts);
        if (state === "running") runStillActive = true;
        return sendResult;
      };

      try {
        const s = getStore();
        const expectedRevision = s.revision;
        // The Auto selection's real identity is the "litt-auto" alias
        // (id "litt-auto", category "litt-alias" — see studio-models.ts
        // and useStudioModelStore's DEFAULT_MODEL). Checking only for
        // id/category "auto" never matched it, so EVERY default send
        // went out as an explicit pin (provider "gemini", category
        // "litt-alias", model "gemini-flash-latest") — and the server's
        // simple-chat eligibility rejects any non-auto pin, which made
        // the greeting fast lane dead code for default users: spoken
        // greetings rode the heavy pinned-provider path instead
        // (voice round-3 diagnosis, 2026-12-22). model-health.ts
        // already treats the litt-alias family as auto-routed; this
        // check now names the alias it actually ships.
        const isAutoBest = selectedModel.id === "auto" || selectedModel.id === "litt-auto" || selectedModel.category === "auto";
        // Stall watchdog — abort only after 120s with NO streamed bytes.
        // A real build can legitimately stream for several minutes (the
        // launch flow runs under a 10-minute server-side budget), so a fixed
        // 120s cap killed healthy long builds mid-stream. Resetting on every
        // received chunk preserves the anti-stall protection the original
        // timer was added for.
        const controller = new AbortController();
        requestController = controller;
        requestAbortRef.current = controller;
        const resetStallWatchdog = () => {
          if (requestTimeoutId) clearTimeout(requestTimeoutId);
          requestTimeoutId = setTimeout(() => controller.abort(), 120_000);
        };
        resetStallWatchdog();
        const makeRequest = async (revision: number) => {
          const headers = await authHeaders(true);
          if (!isCurrentProject()) throw new DOMException("Workspace switched before dispatch", "AbortError");
          requestDispatched = true;
          return fetch(`/api/studio/conversations/${activeConversationId}/messages`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({
              message: outgoingText,
              clientRequestId,
              expectedRevision: revision,
              requestedAgentSlug: activeAgentId,
              agentMode: activeAgentMode,
              executionMode,
              agentInstanceId: activeAgentInstanceId || undefined,
              // The project being viewed — the server reconciles it against
              // the conversation's bound project and refuses the send with
              // an explicit error on mismatch, instead of silently mutating
              // the wrong project's workspace.
              projectId: projectResume?.decision === "rebind"
                ? projectResume.confirmedProjectId
                : getActiveProjectId(serverProjectId, userId) || undefined,
              // The user's explicit stop-and-ask decision — present ONLY
              // on a confirmed resubmit after a project-guard 409.
              projectContextDecision: projectResume?.decision,
              confirmedProjectId: projectResume?.confirmedProjectId,
              provider: isAutoBest ? undefined : selectedModel.apiProvider || selectedModel.provider,
              category: isAutoBest ? "auto" : selectedModel.category,
              model: selectedModel.model,
              images: attachments,
              runtimeContext,
              previewSelection: previewSelectionRef.current ?? undefined,
              // FR-091: explicit Retry names the failed turn so the
              // server can carry the already-approved build scope.
              retryOfMessageId: sendOpts?.retryOfMessageId,
              // Web browsing switch (Larry, 2026-12-11): read at send
              // time so the composer's current choice governs.
              webBrowsing: getWebBrowsingEnabled(),
              // Device timezone (Larry, 2026-12-23): a bare "what
              // time is it?" answers in the user's own zone instead
              // of interrogating for a city. The server validates
              // it before use; it is context, not a location claim.
              clientTimeZone: (() => {
                try {
                  return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
                } catch {
                  return undefined;
                }
              })(),
            }),
            signal: controller.signal,
          });
        };
        let response: Response;
        // Project-switch race: if the user picked another project after
        // this send started but before dispatch, cancel instead of sending
        // into the wrong project's conversation. (After dispatch the run is
        // correctly scoped to its conversation; reconciliation handles the
        // rest, and the server-side run continues safely.)
        if (projectGenerationRef.current !== sendGeneration) {
          rollbackOptimistic(activeConversationId);
          useExecutionStore.getState().endRun("cancelled");
          setBusyState(false);
          setSendError("Project switched before your message was sent — it wasn't sent. Send it again if you still want to.");
          return { accepted: false, persisted: false, errorKind: "cancelled" };
        }
        response = await makeRequest(expectedRevision);
        if (!isCurrentProject()) return detachedSend;

        // Error / conflict paths still return JSON.
        if (response.status === 409) {
          // 409 is overloaded: "Stale revision" is a revision race worth one
          // retry, but TOOL_EXECUTION_UNAVAILABLE (and any other coded
          // refusal) is a real rejection — retrying it as a revision
          // conflict would return the same 409 and then misreport it as
          // "Conversation was updated by another session".
          const conflictData = await response.json().catch(() => null) as {
            error?: string;
            detail?: string;
            code?: string;
            conversationProject?: ProjectRef | null;
            viewedProject?: ProjectRef | null;
            targetProject?: ProjectRef | null;
          } | null;
          if (!isCurrentProject()) return detachedSend;
          const isStaleRevision =
            !conflictData?.code && (conflictData?.error ?? "").toLowerCase().includes("revision");
          if (
            !isStaleRevision &&
            (conflictData?.code === "PROJECT_MISMATCH" ||
              conflictData?.code === "PROJECT_CONTEXT_CONFIRM")
          ) {
            // Stop-and-ask: the server refused to run this send against
            // a project the user hasn't confirmed (and refused to
            // silently rebind the chat). The user message WAS persisted
            // before the gate — reload canonical truth, then hand the
            // choice to the blocking prompt. No error banner: the
            // prompt IS the surface for this decision.
            await loadMessages(activeConversationId);
            if (!isCurrentProject()) return detachedSend;
            const sGuard = getStore();
            sGuard.setMessages(
              activeConversationId,
              sGuard.getMessages().filter((m) => !m.id.startsWith("optimistic_")),
            );
            setProjectDecisionPrompt({
              code: conflictData.code,
              detail:
                conflictData.detail ??
                conflictData.error ??
                "This chat belongs to a different project.",
              conversationProject: conflictData.conversationProject ?? null,
              viewedProject: conflictData.viewedProject ?? null,
              targetProject: conflictData.targetProject ?? null,
              message: text,
              attachments,
              clientRequestId,
              conversationId: activeConversationId,
            });
            mobileDiag("chat_api", "project_decision_required", { code: conflictData.code });
            return { accepted: false, persisted: true, errorKind: "project_decision" };
          }
          if (!isStaleRevision) {
            // The user message WAS persisted server-side before the gate —
            // reload so the transcript shows canonical truth, then surface
            // the real refusal instead of a revision-conflict message.
            await loadMessages(activeConversationId);
            if (!isCurrentProject()) return detachedSend;
            const sRefused = getStore();
            sRefused.setMessages(
              activeConversationId,
              sRefused.getMessages().filter((m) => !m.id.startsWith("optimistic_")),
            );
            const refusalText = conflictData?.detail
              ? `${conflictData.error}: ${conflictData.detail}`
              : conflictData?.error || "The request was refused (409).";
            setSendError(refusalText);
            setSendErrorCode(conflictData?.code ?? null);
            mobileDiag("chat_api", "message_send_refused", { code: conflictData?.code ?? "unknown" });
            return { accepted: false, persisted: true, errorKind: "refusal" };
          }

          // Revision conflict — reload messages from server and retry once with
          // the refreshed revision so the user's message still sends, with
          // the typed text intact. The revision for the retry comes from a
          // dedicated refetch, not from whatever the store happens to hold:
          // if the reload's side-effecting revision update was skipped
          // (selection moved, fetch raced a streamed run), the old code
          // resent the SAME stale revision and the retry 409'd again,
          // stranding the message (Duet defect #9).
          await loadMessages(activeConversationId);
          if (!isCurrentProject()) return detachedSend;
          const freshRevision = await refetchConversationRevision(activeConversationId);
          if (!isCurrentProject()) return detachedSend;
          const s409 = getStore();
          s409.setMessages(
            activeConversationId,
            s409.getMessages().filter((m) => !m.id.startsWith("optimistic_")),
          );
          seedOptimisticMessages(activeConversationId);
          response = await makeRequest(freshRevision ?? s409.revision);
          if (!isCurrentProject()) return detachedSend;
          if (response.status === 409) {
            await loadMessages(activeConversationId);
            if (!isCurrentProject()) return detachedSend;
            const sFinal409 = getStore();
            sFinal409.setMessages(
              activeConversationId,
              sFinal409.getMessages().filter((m) => !m.id.startsWith("optimistic_")),
            );
            const second = await response.json().catch(() => null) as { error?: string; detail?: string; code?: string } | null;
            if (!isCurrentProject()) return detachedSend;
            const stillRevision = !second?.code && (second?.error ?? "").toLowerCase().includes("revision");
            setSendError(
              stillRevision || !second
                ? "Conversation was updated by another session. Your message was not sent — please try again."
                : second.detail
                  ? `${second.error}: ${second.detail}`
                  : second.error || "The request was refused (409).",
            );
            // Only the true stale-revision outcome is a "conflict"
            // (walk2 D5a, 2026-12-19): a coded refusal on the retry
            // is a refusal with its own code, never evidence that
            // the conversation changed elsewhere.
            if (!stillRevision && second) {
              setSendErrorCode(second.code ?? null);
              mobileDiag("chat_api", "message_send_refused", { code: second.code ?? "unknown" });
              return { accepted: false, persisted: false, errorKind: "refusal" };
            }
            mobileDiag("chat_api", "revision_conflict_unresolved");
            return { accepted: false, persisted: false, errorKind: "conflict" };
          }
        }

        // NOTE: Do NOT clear the timeout here — the response headers have
        // arrived but the SSE body is still streaming. Clearing now would
        // leave the streaming phase with no abort protection, so a stalled
        // provider would hang the client forever. The timeout is cleared in
        // the finally block below after the stream is fully consumed.
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          if (!isCurrentProject()) return detachedSend;
          const isAuthError = response.status === 401 || response.status === 403;
          if (isAuthError) {
            // Auth failure — roll back optimistic messages entirely (the
            // user message was NOT persisted) and require reauthentication.
            rollbackOptimistic(activeConversationId);
            setRequiresReauth(true);
            setSendError("Your Studio session expired. Refresh the page and sign in again.");
            mobileDiag("auth", "message_send_401_403", { status: response.status });
            return { accepted: false, persisted: false, errorKind: "auth" };
          }
          if (response.status === 429) {
            // Rate limited — show a friendly message with the retry window.
            // The user message was not persisted; roll back optimistic msgs.
            rollbackOptimistic(activeConversationId);
            const retryAfter = response.headers.get("Retry-After");
            const secs = retryAfter ? parseInt(retryAfter, 10) : 60;
            const friendly = secs > 60
              ? `You're sending messages too fast. Try again in ${Math.ceil(secs / 60)} minute${Math.ceil(secs / 60) > 1 ? "s" : ""}.`
              : `You're sending messages too fast. Try again in ${secs} second${secs > 1 ? "s" : ""}.`;
            setSendError(friendly);
            mobileDiag("chat_api", "message_send_rate_limited", { status: 429 });
            return { accepted: false, persisted: false, errorKind: "network" };
          }
          // Non-auth HTTP failure — the user message was not persisted.
          // Roll back optimistic messages and show the error.
          rollbackOptimistic(activeConversationId);
          const errorText = data.detail
            ? `${data.error}: ${data.detail}`
            : data.error || `Request failed (${response.status})`;
          setSendError(errorText);
          mobileDiag("chat_api", "message_send_failed", { status: response.status });
          return { accepted: false, persisted: false, errorKind: "network" };
        }

        const contentType = response.headers.get("content-type") || "";

        // JSON responses are used for completed and duplicate requests.
        if (!contentType.includes("text/event-stream")) {
          const data = await response.json().catch(() => null) as {
            duplicate?: boolean;
            error?: string;
            detail?: string;
            userMessage?: ConversationMessage;
            assistantMessage?: ConversationMessage;
            revision?: number;
            usedFallbackModel?: string;
          } | null;
          if (!isCurrentProject()) return detachedSend;
          if (!data) {
            // JSON parse failed — server returned non-JSON for a 200 response
            rollbackOptimistic(activeConversationId);
            const errorText = "Server returned an invalid response (not JSON). Check network tab.";
            setSendError(errorText);
            return { accepted: false, persisted: false, errorKind: "network" };
          }
          if (data?.userMessage && data.assistantMessage) {
            const s2 = getStore();
            const userMsg = data.userMessage;
            const assistantMsg = data.assistantMessage;
            s2.updateMessage(activeConversationId, optimisticUserId, {
              id: userMsg.id,
              content: userMsg.content,
              createdAt: userMsg.createdAt,
            });
            if (!assistantMsg.content?.trim()) {
              s2.updateMessage(activeConversationId, optimisticAssistantId, {
                id: assistantMsg.id,
                content: "The response was empty. Please try again.",
                status: "failed",
                createdAt: assistantMsg.createdAt,
              });
              setSendError("The AI returned an empty response. Please try again.");
              return { accepted: false, persisted: true, errorKind: "provider" };
            }
            s2.updateMessage(activeConversationId, optimisticAssistantId, {
              id: assistantMsg.id,
              content: assistantMsg.content,
              status: "completed",
              createdAt: assistantMsg.createdAt,
              sources: assistantMsg.sources ?? undefined,
            });
            s2.setRevision(data.revision ?? expectedRevision + 1);
            if (data.usedFallbackModel) {
              setFallbackNotice(`${selectedModel.label} was unavailable. This response used ${data.usedFallbackModel}.`);
            }
            return {
              accepted: true,
              persisted: true,
              reply: assistantMsg.content,
              awaitingInput: endsWithClarifyingQuestion(assistantMsg.content),
            };
          }
          if (data?.duplicate) {
            const s2 = getStore();
            const userMsg = data.userMessage;
            s2.updateMessage(activeConversationId, optimisticUserId, {
              id: userMsg?.id ?? optimisticUserId,
              content: userMsg?.content ?? outgoingText,
              createdAt: userMsg?.createdAt ?? optimisticTimestamp,
            });
            if (data.assistantMessage) {
              const assistantMsg = data.assistantMessage;
              s2.updateMessage(activeConversationId, optimisticAssistantId, {
                id: assistantMsg.id,
                content: assistantMsg.content,
                status: "completed",
                createdAt: assistantMsg.createdAt,
                sources: assistantMsg.sources ?? undefined,
              });
              s2.setRevision(data.revision ?? expectedRevision);
              return {
                accepted: true,
                persisted: true,
                reply: assistantMsg.content,
                awaitingInput: endsWithClarifyingQuestion(assistantMsg.content),
              };
            }
            s2.setMessages(
              activeConversationId,
              s2.getMessages().filter((m) => m.id !== optimisticAssistantId),
            );
            s2.setRevision(data.revision ?? expectedRevision);
            setTimeout(() => void loadMessages(activeConversationId), 2000);
            return { accepted: true, persisted: true };
          }
          const errorText = data?.error
            ? (data.detail ? `${data.error}: ${data.detail}` : data.error)
            : `Server returned an unexpected response format (status ${response.status}, keys: ${Object.keys(data).join(",") || "none"}). Check network tab.`;
          getStore().updateMessage(activeConversationId, optimisticAssistantId, {
            status: "failed",
            content: errorText,
          });
          setSendError(errorText);
          return { accepted: false, persisted: false, errorKind: "validation" };
        }

        // ---- SSE streaming path ----
        // Consume the event stream and update the optimistic assistant
        // message incrementally so tokens (and reasoning) appear live.
        if (!response.body) {
          getStore().updateMessage(activeConversationId, optimisticAssistantId, {
            status: "failed",
            content: "No response body from server.",
          });
          setSendError("No response body from server.");
          mobileDiag("streaming", "no_response_body");
          return { accepted: false, persisted: false, errorKind: "network" };
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let donePayload: Record<string, unknown> | null = null;
        let errorPayload: { message?: string; code?: string; revision?: number; partialText?: string; turnKind?: string } | null = null;
        let pendingApprovalState: { toolId: string; reason: string; pausedRunId?: string; inputs?: Record<string, unknown>; conversationId?: string; userConstraints?: string[] } | null = null;
        const toolActivity: Array<{ toolId: string; success?: boolean; summary: string }> = [];

        const flushUpdate = () => {
          getStore().updateMessage(activeConversationId, optimisticAssistantId, {
            content: assistantText,
            reasoning: reasoningText || undefined,
            status: "streaming",
          });
        };

        while (true) {
          const { done, value } = await reader.read();
          if (!isCurrentProject()) {
            // Detach this viewer only; the canonical server run keeps its own identity.
            void reader.cancel().catch(() => {});
            return detachedSend;
          }
          if (done) break;
          // Any received bytes prove the server is still working — reset the
          // stall watchdog so long builds aren't killed mid-stream.
          resetStallWatchdog();
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
              const evt = JSON.parse(payload) as {
                type: string;
                text?: string;
                message?: string;
                code?: string;
                revision?: number;
                partialText?: string;
                turnKind?: string;
                detail?: { message?: string; partialText?: string };
                toolId?: string;
                success?: boolean;
                summary?: string;
                reason?: string;
                pausedRunId?: string;
                inputs?: Record<string, unknown>;
                userConstraints?: string[];
                label?: string;
                gitSha?: string;
                check?: string;
                passed?: boolean;
                phase?: string;
                step?: number;
              };
              if (evt.type === "text" && typeof evt.text === "string") {
                assistantText += evt.text;
                flushUpdate();
              } else if (evt.type === "reasoning" && typeof evt.text === "string") {
                reasoningText += evt.text;
                flushUpdate();
              } else if (evt.type === "tool_execution" && evt.toolId) {
                toolActivity.push({
                  toolId: evt.toolId,
                  success: evt.success,
                  summary: evt.summary ?? "",
                });
              } else if (evt.type === "pending_approval" && evt.toolId) {
                pendingApprovalState = {
                  toolId: evt.toolId,
                  reason: evt.reason ?? "Approval required",
                  pausedRunId: evt.pausedRunId,
                  inputs: evt.inputs,
                  conversationId: activeConversationId,
                  userConstraints: evt.userConstraints,
                };
              } else if (evt.type === "checkpoint" && evt.label) {
                toolActivity.push({
                  toolId: "checkpoint",
                  summary: `Checkpoint: ${evt.label} (${evt.gitSha ?? ""})`,
                });
              } else if (evt.type === "build_start" && evt.check) {
                toolActivity.push({ toolId: evt.check, summary: `Running ${evt.check}...` });
              } else if (evt.type === "build_result" && evt.check) {
                toolActivity.push({
                  toolId: evt.check,
                  success: evt.passed,
                  summary: `${evt.check}: ${evt.passed ? "passed" : "failed"}`,
                });
              } else if (evt.type === "done") {
                donePayload = evt as unknown as Record<string, unknown>;
              } else if (evt.type === "error") {
                const src = evt.detail ?? { message: evt.message, partialText: evt.partialText };
                errorPayload = {
                  message: src.message,
                  partialText: src.partialText,
                  code: evt.code,
                  revision: evt.revision,
                  turnKind: typeof evt.turnKind === "string" ? evt.turnKind : undefined,
                };
              }

              // Feed every event into the execution store for the LiTT Live
              // panel — the conversation id is stamped onto any approval
              // gate the event mounts so resume POSTs target the paused
              // run's own conversation even if the selection changes later.
              feedSSEEventToExecutionStore(evt, activeConversationId);
            } catch {
              // ignore malformed chunk
            }
          }
        }

        if (errorPayload) {
          const partial = errorPayload.partialText;
          const reply = errorPayload.code === "EMPTY_PROVIDER_RESPONSE"
            ? "The AI provider returned an empty response. Please try again."
            : sanitizeErrorMessage(errorPayload.message || "Provider unavailable");
          // One failure, one surface (2026-12-20): the server flags a
          // non-execution turn's failure as conversational. The composer
          // already shows it (the send result below carries errorKind
          // "provider"), so the top banner must NOT repeat it, and the
          // transcript must not render it as a failed run.
          const conversationalFailure = errorPayload.turnKind === "conversation";
          getStore().updateMessage(activeConversationId, optimisticAssistantId, {
            status: "failed",
            content: partial ? partial : reply,
            reasoning: reasoningText || undefined,
            ...(conversationalFailure ? { turnKind: "conversation" as const } : {}),
          });
          // A failed run still bumped the server-side revision — sync it or
          // the next send posts a stale expectedRevision and gets a 409.
          if (typeof errorPayload.revision === "number") {
            getStore().setRevision(errorPayload.revision);
          }
          if (!conversationalFailure) {
            setSendError(reply);
          }
          // User message was persisted (server accepted the 200), but the
          // provider failed. Don't restore the draft — show Retry instead.
          return { accepted: false, persisted: true, errorKind: "provider" };
        }

        if (donePayload) {
          const userMsg = donePayload.userMessage as ConversationMessage;
          const assistantMsg = donePayload.assistantMessage as ConversationMessage;
          const s3 = getStore();
          s3.updateMessage(activeConversationId, optimisticUserId, {
            id: userMsg.id,
            content: userMsg.content,
            createdAt: userMsg.createdAt,
          });

          // A cancelled run delivered over a live stream (explicit Stop
          // while still connected) — surface the persisted cancelled state,
          // never the "empty response" failure below.
          if (assistantMsg.status === "cancelled") {
            s3.updateMessage(activeConversationId, optimisticAssistantId, {
              id: assistantMsg.id,
              content: assistantMsg.content || "Cancelled.",
              reasoning: reasoningText || undefined,
              status: "cancelled",
              createdAt: assistantMsg.createdAt,
            });
            s3.setRevision((donePayload.revision as number) ?? expectedRevision + 1);
            // Deliberate Stop: no error banner (see reconcile path).
            setSendError(null);
            endRunReason = "cancelled";
            return { accepted: false, persisted: true, errorKind: "cancelled" };
          }

          // Guard against empty assistant response
          if (!assistantMsg.content || !assistantMsg.content.trim()) {
            s3.updateMessage(activeConversationId, optimisticAssistantId, {
              id: assistantMsg.id,
              content: "The response was empty. Please try again.",
              status: "failed",
              createdAt: assistantMsg.createdAt,
              turnKind: typeof donePayload.turnKind === "string" ? donePayload.turnKind : undefined,
            });
            // The run failed but the revision was still bumped — keep the
            // client in sync so a retry doesn't hit a 409 stale revision.
            s3.setRevision((donePayload.revision as number) ?? expectedRevision + 1);
            // Same one-surface rule as the failed-done path below: a
            // conversational turn's empty reply stays in the composer.
            const emptyTurnKind = typeof donePayload.turnKind === "string" ? donePayload.turnKind : undefined;
            if (emptyTurnKind !== "conversation" && emptyTurnKind !== "tool_answer") {
              setSendError("The AI returned an empty response. Please try again.");
            }
            // User message persisted, provider returned empty — don't restore draft.
            return { accepted: false, persisted: true, errorKind: "provider" };
          }

          s3.updateMessage(activeConversationId, optimisticAssistantId, {
            id: assistantMsg.id,
            content: assistantMsg.content,
            reasoning: reasoningText || undefined,
            status: assistantMsg.status === "failed"
              ? "failed"
              : pendingApprovalState ? "awaiting_approval" : "completed",
            createdAt: assistantMsg.createdAt,
            agentSlug: assistantMsg.agentSlug ?? activeAgentId as AgentSlug,
            agentMode: assistantMsg.agentMode ?? activeAgentMode,
            pendingApproval: pendingApprovalState ?? undefined,
            toolActivity: toolActivity.length > 0 ? toolActivity : undefined,
            execution: (assistantMsg as { execution?: MessageExecution }).execution ?? null,
            sources: assistantMsg.sources ?? undefined,
            turnKind: typeof donePayload.turnKind === "string" ? donePayload.turnKind : undefined,
          });

          s3.setRevision((donePayload.revision as number) ?? expectedRevision + 1);

          // A run the server persisted as failed is NOT an accepted send —
          // even when it produced truthful failure text. Returning
          // accepted:false keeps the composer out of the "Done" completion
          // state and surfaces the failure for retry.
          if (assistantMsg.status === "failed") {
            // One failure, one surface (2026-12-20): a conversational or
            // fast-lane answer turn that failed is shown by the composer
            // alone (errorKind "provider" below) — never ALSO as the top
            // banner. Build/run failures keep the banner.
            const failedTurnKind = typeof donePayload.turnKind === "string" ? donePayload.turnKind : undefined;
            // A self-settled timeout carries its honest line in the
            // transcript (and the voice failure line is spoken) —
            // the banner would only flatten it to snag copy.
            const isTimeoutSettlement = isTimeoutSettlementContent(
              assistantMsg.content,
            );
            if (
              failedTurnKind !== "conversation" &&
              failedTurnKind !== "tool_answer" &&
              !isTimeoutSettlement
            ) {
              setSendError(assistantMsg.content);
            }
            return { accepted: false, persisted: true, errorKind: "provider" };
          }

          if (donePayload.usedFallbackModel) {
            setFallbackNotice(`${selectedModel.label} was unavailable. This response used ${donePayload.usedFallbackModel}.`);
          }

          // Terminal presentation contract (2026-11-29): carry the
          // server-named turn kind through to the composer on BOTH
          // accepted exits so the landing shape never depends on which
          // branch the send took.
          const turnKind = typeof donePayload.turnKind === "string"
            ? (donePayload.turnKind as TurnKind)
            : undefined;

          // D-D (2026-12-04 staging defect brief): every OTHER asset-creation
          // flow (ImageTool, VideoTool, MusicTool, upload) calls
          // notifyAssetsChanged() after it creates something; chat-driven
          // generation never did, because it runs server-side inside the
          // agent loop with no client-side creation call to hang this off
          // of. The server already named this turn "media" (quality-loop
          // taskScope, see messages route) by the time we reach a non-
          // failed, non-cancelled done event, so this is the one client-
          // side signal that reliably fires exactly when a chat turn
          // produced a media asset — the Media panel (stay-alive, so a
          // revisit alone never refetches) now picks it up without a
          // manual reload.
          if (turnKind === "media") {
            notifyAssetsChanged();
          }

          if (pendingApprovalState) {
            return { accepted: true, persisted: true, reply: assistantMsg.content, pendingApproval: pendingApprovalState, turnKind };
          }

          return {
            accepted: true,
            persisted: true,
            reply: assistantMsg.content,
            awaitingInput: endsWithClarifyingQuestion(assistantMsg.content),
            turnKind,
          };
        }

        // Stream ended without an explicit done/error event. The transport
        // may have died while the server keeps executing — reconcile the
        // canonical persisted state instead of guessing an outcome.
        mobileDiag("streaming", "ended_without_done_event");
        return await reconcileAfterTransportLoss({
          partialText: assistantText,
          partialReasoning: reasoningText,
        });
      } catch (error) {
        if (!isCurrentProject()) return detachedSend;
        const isAbort = error instanceof Error && error.name === "AbortError";
        if (isAbort && explicitCancelRef.current) {
          // Explicit Stop — the cancel endpoint was already notified; show
          // the persisted cancelled state rather than a network error.
          endRunReason = "cancelled";
          return await reconcileAfterTransportLoss({ preferCancelled: true });
        }
        // Remove the empty streaming bubble on failure — it should not
        // remain permanently as an empty or error-filled bubble.
        const s = getStore();
        if (isAbort && !requestDispatched) {
          // Abort before the request was even dispatched — nothing could
          // have been persisted server-side.
          s.setMessages(
            activeConversationId,
            s.getMessages().filter((m) => m.id !== optimisticAssistantId),
          );
          setSendError("The request timed out. Please try again.");
          mobileDiag("streaming", "aborted_timeout");
          return { accepted: false, persisted: true, errorKind: "network" };
        }
        // Transport failed after the request was dispatched — the server may
        // have accepted the run and still be executing it (transport loss
        // does not cancel execution). Reconcile canonical state instead of
        // declaring a false failure.
        mobileDiag("streaming", "transport_lost", { errorName: error instanceof Error ? error.name : typeof error });
        return await reconcileAfterTransportLoss({
          partialText: assistantText,
          partialReasoning: reasoningText,
        });
      } finally {
        if (requestTimeoutId) clearTimeout(requestTimeoutId);
        if (requestController && requestAbortRef.current === requestController) requestAbortRef.current = null;
        if (!runStillActive && isCurrentProject() &&
            (activeRunRef.current === null || activeRunRef.current.clientRequestId === clientRequestId)) {
          // Terminal outcome (or the run never reached the server) — the
          // active-run identity is released so Stop no longer targets it.
          if (activeRunRef.current?.clientRequestId === clientRequestId) {
            activeRunRef.current = null;
          }
          getStore().setStreaming(false);
          setBusyState(false);
          useExecutionStore.getState().endRun(endRunReason, activeConversationId);
        }
        // runStillActive: canonical state confirmed the server is still
        // executing. busy/streaming/run-identity stay set so the composer
        // keeps offering Stop and the UI keeps claiming "working".
      }
    },
    [busy, getStore, createConversation, loadMessages, refetchConversationRevision, onRouteToolAction, onRouteInspectorAction, onRunHealthChecks, onOpenProjectNameDialog, onOpenImageStudio, onOpenVideoStudio, onOpenMusicStudio, selectedModel, activeAgentId, activeAgentMode, activeAgentInstanceId, executionMode, setFallbackNotice, authHeaders, isLoaded, requiresReauth, runtimeContext, setSendError, reconcileAndApply, serverProjectId, userId],
  );

  // Regenerate — calls canonical regenerate API
  const regenerate = useCallback(async (assistantMessageId?: string) => {
    const s = getStore();
    const conversationId = s.selectedConversationId;
    // Optimistic "pending_*" ids have no server row — nothing to
    // regenerate against until the canonical conversation exists.
    if (!conversationId || isOptimisticConversationId(conversationId)) return;
    const generation = projectGenerationRef.current;
    const isCurrentProject = () => projectGenerationRef.current === generation;
    const canUpdateView = () => isCurrentProject() && getStore().selectedConversationId === conversationId;
    if (busy) {
      // ACC-03 item 5: a Retry press while a run is still settling used
      // to die here silently — the button looked dead (the first press
      // did nothing; a later one, after busy cleared, worked). The press
      // still cannot queue a second run, but it must say why.
      setSendError("LiTT is still finishing the current run — Retry will work as soon as it settles.");
      return;
    }

    const allMessages = s.getMessages();
    // Retry targets the exact failed turn the user pressed Retry on. The
    // hover "Regenerate" (no id) keeps re-answering the last completed
    // assistant message.
    const target = assistantMessageId
      ? allMessages.find((m) => m.id === assistantMessageId && m.role === "assistant")
      : allMessages.findLast((m) => m.role === "assistant" && m.status === "completed");
    if (!target?.id && !assistantMessageId) return;

    // ACC-01 F1: when the pressed id is NOT in the store's list, the old
    // code returned here silently — a dead Retry button (the acceptance
    // run's Retry "started no new run", with no error either). The
    // transcript can render a failed turn whose id the store's list no
    // longer holds (identity mixing after an approval resume), which is
    // exactly the divergence the canonical resolution below exists for.
    // Retry is only rendered on failed turns, so a missing target is
    // carried into that resolution as a failed ref instead of dying.
    const targetRef = target ?? { id: assistantMessageId, status: "failed" };

    // A rejected re-send only earns the "busy" message when send turned
    // it away silently: its pre-flight busy guard returns no errorKind
    // and sets no error of its own. Every classified rejection (expired
    // session, rate limit, server error) already set the real, more
    // useful error inside send — overwriting it with "busy" hid the
    // cause and sent the user waiting on a run that did not exist
    // (Greptile PR #1109). Both re-send paths below share this rule.
    const noteResendRejected = (sent: SendResult) => {
      if (canUpdateView() && !sent.accepted && !sent.errorKind) {
        setSendError("Couldn't re-run that turn — LiTT is busy with the current run. Try Retry again once it settles.");
      }
    };

    // A failed turn means the work never completed — re-send the parent user
    // message through the normal send pipeline so the turn is genuinely
    // re-run (see findRetryResendText).
    const resendText = target ? findRetryResendText(target, allMessages) : null;
    if (resendText) {
      noteResendRejected(await send(resendText, undefined, undefined, { retryOfMessageId: targetRef.id }));
      return;
    }

    // Retry pressed on a specific turn (an id was passed): falling through
    // to the chat-only regenerate API below would silently downgrade the
    // retry — that endpoint cannot re-run workspace operations, so the
    // failed turn would stay failed while a fresh chat reply pretends
    // otherwise. The store's copy of the turn can diverge from the
    // persisted row (locally constructed shapes carry parentMessageId:
    // null; optimistic/canonical identity mixing can strand the parent
    // outside the store's list), while the server persists the real
    // linkage — resolve the turn from canonical messages before deciding.
    let regenerateTargetId = targetRef.id;
    if (assistantMessageId) {
      await loadMessages(conversationId);
      if (!canUpdateView()) return;
      const freshMessages = getStore().getMessages();
      const canonicalTarget = resolveCanonicalRetryTarget(targetRef, freshMessages);
      if (canonicalTarget?.status === "failed") {
        const canonicalResendText = findRetryResendText(canonicalTarget, freshMessages);
        if (canonicalResendText) {
          noteResendRejected(await send(canonicalResendText, undefined, undefined, { retryOfMessageId: canonicalTarget.id }));
          return;
        }
        // Canonically failed and no parent exists anywhere to re-send:
        // say so honestly instead of fabricating a chat reply. The user
        // can send the request again as a new turn to retry the task.
        setSendError(
          "Couldn't re-run that turn — its original message couldn't be found in this conversation. Send the request again as a new message to retry the task.",
        );
        return;
      }
      if (!canonicalTarget && targetRef.status === "failed") {
        setSendError(
          "Couldn't re-run that turn — it couldn't be found in this conversation. Send the request again as a new message to retry the task.",
        );
        return;
      }
      if (canonicalTarget) {
        // Canonical state disagrees with the store's stale copy (e.g. the
        // turn actually completed) — regenerate the canonical message
        // through the normal path below.
        regenerateTargetId = canonicalTarget.id;
      }
    }

    setBusyState(true);
    getStore().setStreaming(true);
    // Bounded and cancellable: the 120s timeout matches the send() stall
    // watchdog, and Stop aborts the request via the shared requestAbortRef.
    const regenController = new AbortController();
    const timeoutId = setTimeout(() => regenController.abort(), 120000);
    requestAbortRef.current = regenController;
    try {
      const response = await fetch(`/api/studio/conversations/${conversationId}/regenerate`, {
        method: "POST",
        credentials: "include",
        headers: await authHeaders(true),
        body: JSON.stringify({
          assistantMessageId: regenerateTargetId,
          clientRequestId: generateClientRequestId(),
          expectedRevision: s.revision,
          runtimeContext,
        }),
        signal: regenController.signal,
      });

      const data = await response.json();
      if (!canUpdateView()) return;

      if (response.status === 409) {
        await loadMessages(conversationId);
        if (!canUpdateView()) return;
        setSendError("This conversation changed in another session. It was refreshed; please try again.");
        return;
      }

      if (!response.ok) {
        const message = typeof data?.error === "string" ? data.error : `Regeneration failed (${response.status}).`;
        setSendError(message);
        return;
      }

      const newMsg = data.assistantMessage as ConversationMessage;
      if (!newMsg?.content?.trim()) {
        setSendError("The regenerated response was empty. Please try again.");
        return;
      }
      const s2 = getStore();
      s2.addMessage(conversationId, toCanonicalChatMessage(newMsg));
      s2.setRevision(data.revision ?? s2.revision + 1);
    } catch (error) {
      if (!canUpdateView()) return;
      if (error instanceof DOMException && error.name === "AbortError") {
        // Deliberate Stop of a regeneration: quiet, like any stop.
        setSendError(null);
      } else {
        setSendError(error instanceof Error ? error.message : "Regeneration failed. Please try again.");
      }
    } finally {
      clearTimeout(timeoutId);
      if (requestAbortRef.current === regenController) {
        requestAbortRef.current = null;
        if (isCurrentProject()) {
          getStore().setStreaming(false);
          useExecutionStore.getState().endRun(undefined, conversationId);
          setBusyState(false);
        }
      }
    }
  }, [busy, getStore, loadMessages, authHeaders, runtimeContext, setSendError, send]);

  // Explicit Stop. Ordering:
  //   1. POST the authenticated server-side cancellation FIRST — transport
  //      abort alone no longer stops execution.
  //   2. THEN detach the local reader. If a send() is in flight its abort
  //      catch reconciles the canonical state.
  //   3. If the reader already died (post-disconnect Stop), no send() is in
  //      flight — reconcile here so the transcript reaches the canonical
  //      cancelled/failed/completed state.
  // "Cancelled" is only ever displayed after canonical state confirms it;
  // while the server still reports the run active the UI shows "Stopping…".
  const cancel = useCallback((source: ConversationCancelSource = "untagged") => {
    const run = activeRunRef.current;
    const controller = requestAbortRef.current;
    // Diagnose the ghost mid-run cancel (Local AI Optimization): capture the
    // caller stack + the run identity so a non-Stop invocation is provable.
    // A legitimate user Stop produces the same log — it is not suppressed.
    // Voice round 3: the invocation also carries its tagged source, which
    // rides the cancel POST so the server log names the exact control.
    console.warn(
      "[conv.cancel] invoked",
      { clientRequestId: run?.clientRequestId, conversationId: run?.conversationId, source },
      new Error("cancel-stack").stack,
    );
    // Voice cancel guard (round 3): while a voice session is live, only
    // a deliberate press on a visible Stop control may cancel the
    // in-flight turn. An untagged or programmatic invocation is refused
    // outright — no cancel POST, no local abort, no explicit-cancel
    // flag — so an indirect path can end the voice session through the
    // voice layer's own controls but can never kill the turn.
    if (shouldBlockCancelDuringVoiceSession(source, isVoiceSessionLiveForCancelGuard())) {
      console.warn(
        "[conv.cancel] blocked — voice session live, source is not a deliberate Stop control",
        { clientRequestId: run?.clientRequestId, conversationId: run?.conversationId, source },
      );
      return;
    }
    explicitCancelRef.current = true;
    if (!run) {
      // No tracked server-side run — just release the local reader if one
      // is somehow still open.
      controller?.abort();
      return;
    }
    void (async () => {
      try {
        await fetch(`/api/studio/conversations/${run.conversationId}/cancel`, {
          method: "POST",
          credentials: "include",
          headers: await authHeaders(true),
          body: JSON.stringify({ clientRequestId: run.clientRequestId, source }),
        });
      } catch {
        // Best-effort — reconciliation below surfaces the canonical state.
      }
      // Stop the transport captured with this run, never a later project's.
      controller?.abort();
      if (!controller && projectGenerationRef.current === run.projectGeneration &&
          activeRunRef.current?.clientRequestId === run.clientRequestId) {
        // Canonical reconciliation owns cleanup. An unknown outcome is not
        // a confirmation that the server stopped.
        await reconcileAndApply(run, { preferCancelled: true });
      }
    })();
  }, [authHeaders, reconcileAndApply]);

  // Clear — clears visible transcript
  const clear = useCallback(() => {
    const s = getStore();
    const convId = s.selectedConversationId;
    if (convId) {
      s.setMessages(convId, []);
    }
    setSendError(null);
  }, [getStore, setSendError]);

  // Delete the active server-side conversation.
  const deleteConversation = useCallback(async (): Promise<boolean> => {
    const s = getStore();
    const generation = projectGenerationRef.current;
    const conversationId = s.selectedConversationId;
    const conversation = s.getSelectedConversation();
    // An optimistic "pending_*" selection has no server row to delete —
    // dropping the local selection is the whole operation.
    if (conversationId && isOptimisticConversationId(conversationId)) {
      s.setMessages(conversationId, []);
      s.selectConversation(null);
      return true;
    }
    if (!conversationId || !conversation) return false;
    if (!window.confirm(`Delete "${conversation.title || "this conversation"}"?`)) return false;

    try {
      const response = await fetch(`/api/studio/conversations/${conversationId}`, {
        method: "DELETE",
        credentials: "include",
        headers: await authHeaders(),
      });
      if (projectGenerationRef.current !== generation) return response.ok;
      if (!response.ok) {
        setSendError("Failed to delete this conversation.");
        return false;
      }
      const current = getStore();
      const remaining = current.conversations.filter((item) => item.id !== conversationId);
      current.setConversations(remaining);
      if (current.selectedConversationId === conversationId) current.selectConversation(remaining[0]?.id ?? null);
      if (remaining[0] && current.selectedConversationId === conversationId) {
        await loadMessages(remaining[0].id);
      }
      return true;
    } catch {
      if (projectGenerationRef.current === generation) setSendError("Network error while deleting this conversation.");
      return false;
    }
  }, [getStore, authHeaders, loadMessages, setSendError]);

  // Rename the active conversation (server-side PATCH).
  const renameConversation = useCallback(async (title: string): Promise<boolean> => {
    const s = getStore();
    const generation = projectGenerationRef.current;
    const conversationId = s.selectedConversationId;
    // Optimistic "pending_*" ids have no server row to PATCH — the rename
    // lands once the canonical conversation exists and retitles itself.
    if (!conversationId || isOptimisticConversationId(conversationId) || !title.trim()) return false;
    try {
      const response = await fetch(`/api/studio/conversations/${conversationId}`, {
        method: "PATCH",
        credentials: "include",
        headers: await authHeaders(true),
        body: JSON.stringify({ expectedRevision: s.revision, patch: { title: title.trim() } }),
      });
      if (projectGenerationRef.current !== generation) return response.ok;
      if (!response.ok) {
        setSendError("Failed to rename this conversation.");
        return false;
      }
      getStore().setConversations(getStore().conversations.map((c) => c.id === conversationId ? { ...c, title: title.trim() } : c));
      return true;
    } catch {
      if (projectGenerationRef.current === generation) setSendError("Network error while renaming this conversation.");
      return false;
    }
  }, [getStore, authHeaders, setSendError]);

  // Export the active conversation as a JSON download.
  const exportConversation = useCallback(() => {
    const s = getStore();
    const conversationId = s.selectedConversationId;
    const conversation = s.getSelectedConversation();
    if (!conversationId || !conversation) return;
    const payload = {
      id: conversationId,
      title: conversation.title,
      exportedAt: new Date().toISOString(),
      messages: s.messagesByConversationId[conversationId] ?? [],
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(conversation.title || "conversation").replace(/[^a-z0-9-_]+/gi, "-").toLowerCase()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [getStore]);

  // Agent switching — stays within the same conversation
  const switchAgent = useCallback((id: AgentId) => {
    setActiveAgentId(id);
    const s = getStore();
    s.setActiveAgent(id as AgentSlug);
    const conversationId = s.selectedConversationId;
    // Optimistic "pending_*" ids have no server row to PATCH.
    if (conversationId && !isOptimisticConversationId(conversationId)) {
      void (async () => {
        try {
          await fetch(`/api/studio/conversations/${conversationId}`, {
            method: "PATCH",
            credentials: "include",
            headers: await authHeaders(true),
            body: JSON.stringify({
              expectedRevision: s.revision,
              patch: { activeAgentSlug: id },
            }),
          });
        } catch {
          // Non-fatal
        }
      })();
    }
  }, [setActiveAgentId, getStore, authHeaders]);

  // Stop-and-ask project guard: the user's explicit choice on a stopped
  // send. Confirming resubmits the SAME send (same clientRequestId) with
  // the decision, so the server continues the already-persisted user
  // message under the confirmed project context; dismissing leaves the
  // send cancelled — nothing runs and nothing is rebound.
  const confirmProjectDecision = useCallback(
    (decision: "switch" | "rebind") => {
      const prompt = projectDecisionPrompt;
      if (!prompt) return undefined;
      setProjectDecisionPrompt(null);
      const target = decision === "rebind"
        ? prompt.targetProject ?? prompt.viewedProject
        : prompt.conversationProject;
      if (!target?.id || getStore().selectedConversationId !== prompt.conversationId) {
        setSendError("That project confirmation is no longer current. Send the request again to verify its target.");
        return undefined;
      }
      return send(prompt.message, prompt.attachments, {
        decision,
        clientRequestId: prompt.clientRequestId,
        confirmedProjectId: target.id,
      });
    },
    [projectDecisionPrompt, send, getStore, setSendError],
  );
  const dismissProjectDecision = useCallback(() => {
    setProjectDecisionPrompt(null);
  }, []);

  return {
    messages,
    busy,
    send,
    projectDecisionPrompt,
    confirmProjectDecision,
    dismissProjectDecision,
    cancel,
    regenerate,
    clear,
    activeAgentId,
    fallbackNotice,
    initialPrompt,
    // Canonical conversation management (sessions are server-side conversations)
    createConversation,
    deleteConversation,
    renameConversation,
    exportConversation,
    switchAgent,
    selectedConversationId,
    conversations,
    selectConversation: (id: string | null) => getStore().selectConversation(id),
    loading: loadingState,
    sendError,
    sendErrorCode,
    reportSendError: setSendError,
    clearSendError: () => setSendError(null),
    requiresReauth,
    clearRequiresReauth: () => setRequiresReauth(false),
    loadMessages,
  };
}

function sanitizeErrorMessage(raw: string): string {
  if (/empty responses?|EMPTY_PROVIDER_RESPONSE/i.test(raw)) {
    return "The AI provider returned an empty response. Please try again.";
  }
  if (/All LLM .*(failed|providers)/i.test(raw)) {
    return "LiTT couldn't reach the selected AI model. I tried the available backups, but none responded.\n\nTry again, or choose a different model from the selector.";
  }
  if (/OpenRouter \d{3}/i.test(raw)) {
    return "The selected model is temporarily unavailable. Try Auto Best or choose another model.";
  }
  if (/GROQ_API_KEY not set/i.test(raw)) {
    return "Groq is not configured. Try Auto Best or Gemini.";
  }
  if (/OPENROUTER_API_KEY not set/i.test(raw)) {
    return "OpenRouter is not configured. Try Auto Best or Gemini.";
  }
  if (/GEMINI_API_KEY not set/i.test(raw)) {
    return "Gemini is not configured. Try Auto Best or choose another model.";
  }
  if (/quota|rate limit|429/i.test(raw)) {
    return "The AI provider is rate-limited. Please wait a moment and try again.";
  }
  if (/API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(raw)) {
    return "The AI provider rejected the API key. Check that the key is valid in Vercel env vars.";
  }
  return raw;
}

export type StudioConversation = ReturnType<typeof useCanonicalConversation>;
export type { AgentId };
