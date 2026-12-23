"use client";

import Image from "next/image";
import { FormEvent, useEffect, useRef, useState, useCallback } from "react";
import {
  ArrowUp,
  Camera,
  Mic,
  MicOff,
  MousePointer2,
  Square,
  Loader2,
  Plus,
  X,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useVoiceSession,
  type VoiceState,
} from "@/app/(app)/studio/context/VoiceSessionContext";
import { mobileDiag } from "../lib/mobileDiagnostics";
import type { ConversationCancelSource } from "../lib/voice-cancel-guard";
import { persistVoicePresetSelection, storedVoicePreset, voicePresetById, VOICE_PRESET_CHANGED_EVENT, type VoicePresetId } from "@/features/voice/lib/browser-voice";
import { normalizeTranscriptForDedup } from "@/features/voice/lib/turn-detection";
import { speakVoicePreset, stopEdgeVoice } from "@/features/voice/lib/edge-voice-client";
import { VoiceSettingsPanel } from "@/features/voice/components/VoiceSettingsPanel";
import { VoiceOrbPanel, VoiceMiniOrb } from "./VoiceOrbPanel";
import { useOrbSurface } from "@/features/voice/lib/orb-surface-store";
import { useWelcomeOrbMounted } from "@/features/voice/lib/orb-element-claim";
import { LittVoiceOrb } from "@/features/voice/components/LittVoiceOrb";
import { useSpeakingAnalyser } from "@/features/voice/lib/use-speaking-analyser";
import ComposerStatusHeader from "./ComposerStatusHeader";
import { deriveComposerStatus } from "../lib/composer-status";
import { useExecutionStore } from "../stores/useExecutionStore";
import { useConversationStore } from "../stores/useConversationStore";
import {
  setWebBrowsingEnabled,
} from "../lib/web-browsing-preference";
import {
  useStudioAgentStore,
  AGENT_META,
  type AgentId,
} from "../stores/useStudioAgentStore";
import { useStudioAttachments } from "../hooks/useStudioAttachments";
import AttachmentMenu from "./AttachmentMenu";
import ProjectFilePicker from "./ProjectFilePicker";
import AttachmentPreviewStrip from "./AttachmentPreviewStrip";
import MediaRecorderPanel from "./MediaRecorderPanel";
import CameraPreview from "./CameraPreview";
import ShareMenu from "./ShareMenu";
/** F1 (SLICE B): structural mirror of the shared contract type from
    StudioContext (Agent C). Switched to the canonical import once landed. */
import type { StudioSelectionPayload } from "./studioSelectionPayload";

/**
 * Voice-turn failure kinds that must NOT end a voice conversation
 * (Larry, 2026-12-18): a provider or network failure is a bad TURN,
 * not a dead session. His live session showed the provider banner
 * over the orb panel and the conversation torn down around it —
 * "keeps glitching and stopping on me". These kinds get the grace
 * path: the failure is surfaced once and spoken once, then the mic
 * reopens (speakText resumes listening when it ends) — the
 * provider-error equivalent of the silent-turn retry. Auth,
 * validation and conflict failures keep the old behavior: they are
 * about the session or the message, not a transient lane failure.
 */
export function isRecoverableVoiceTurnFailure(errorKind: string | undefined): boolean {
  return errorKind === "provider" || errorKind === "network";
}

/**
 * A voice turn that settled "cancelled" (voice round 2, Dec 21): the
 * run was stopped, but the CONVERSATION is not a failure and must
 * not be torn down. Larry's retest: a cancelled spoken turn closed
 * the voice panel, raised the red snag banner, and dumped his words
 * back into the composer — so his re-send duplicated the turn in the
 * transcript. A cancellation gets no failure line (nothing failed),
 * no banner, and no text restore (the turn is already in the
 * transcript); the session simply returns to listening. Kept
 * distinct from isRecoverableVoiceTurnFailure: provider/network
 * failures SPEAK the failure line, a cancellation speaks nothing.
 */
export function isVoiceTurnCancellation(errorKind: string | undefined): boolean {
  return errorKind === "cancelled";
}

/** The one spoken line for a failed voice turn — said once, never looped. */
export const VOICE_TURN_FAILURE_LINE =
  "That one didn't go through. I'm still here — say it again when you're ready.";

/**
 * Human-readable reason for a rejected send, keyed by SendResult.errorKind.
 * 2026-12-03 Studio reliability audit: previously every rejection restored
 * the typed text with zero indication of why — this is the one place that
 * turns the machine-readable reason into something the user can act on.
 * "cancelled" is deliberately omitted — it is a user-initiated action, not
 * a failure, and showing an error for it would be dishonest in the other
 * direction. An unrecognized/undefined errorKind falls back to a generic,
 * still-truthful message rather than silence.
 */
export function sendErrorMessage(errorKind: string | undefined): string | null {
  switch (errorKind) {
    case "auth":
      return "Your session needs to be refreshed — sign in again to send this.";
    case "loading":
      return "Still starting up — try sending again in a moment.";
    case "provider":
      return "The AI provider couldn't complete this — try again.";
    case "network":
      return "Network issue — check your connection and try again.";
    case "validation":
      return "That message couldn't be processed — try rephrasing it.";
    case "conflict":
      return "This conversation changed elsewhere — refresh and try again.";
    case "project_decision":
      // The stop-and-ask project prompt is the surface for this
      // outcome — the composer adds no line of its own (walk2 D5a,
      // 2026-12-19). This kind used to be reported as "conflict",
      // which printed the changed-elsewhere line over a project
      // question.
      return null;
    case "refusal":
      // The Studio-level banner already shows the refusal's real
      // detail; a second generic line here would bury it (walk2 D5a).
      return null;
    case "cancelled":
      return null;
    default:
      return "Couldn't send that — try again.";
  }
}

/**
 * Render a plain-language voice error with any URL as a tappable link.
 * The insecure-origin remedy IS a link (the secure Studio address) —
 * as dead text Larry would have to retype it; as a link one tap fixes
 * the mic. Only http(s) URLs linkify; everything else stays text.
 */
export function linkifyErrorMessage(message: string) {
  const parts = message.split(/(https?:\/\/[^\s]+)/g);
  return parts.map((part, i) =>
    /^https?:\/\//.test(part) ? (
      <a
        key={i}
        href={part}
        className="break-all underline underline-offset-2"
        style={{ color: "#4ade80" }}
      >
        {part}
      </a>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

/** Composer execution modes. */
const STATUS_LABELS: Record<VoiceState, string> = {
  idle: "",
  requesting_permission: "Requesting microphone…",
  connecting: "Connecting…",
  listening: "Listening",
  user_speaking: "You're speaking…",
  processing: "Processing…",
  transcript_ready: "Review your transcript",
  sending: "Sending…",
  assistant_speaking: "Agent speaking",
  muted: "Muted",
  permission_denied: "Microphone permission denied",
  unsupported: "Voice not supported in this browser",
  error: "Voice unavailable",
};

export interface ComposerContextLine {
  workspace?: string;
  repo?: string;
  branch?: string;
  permissionMode?: string;
  selectedElement?: string;
}

interface CommandComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (value: string, attachments?: string[]) => Promise<import("../hooks/useCanonicalConversation").SendResult | undefined>;
  /** Tagged cancel (voice round 3): each Stop control passes its own
   *  source so the cancel POST — and the server log — name the exact
   *  control that fired. */
  onCancel?: (source: ConversationCancelSource) => void;
  busy?: boolean;
  disabled?: boolean;
  onAgentChange?: (agentId: import("../stores/useStudioAgentStore").AgentId) => void;
  onToggleCamera?: () => void;
  onOpenLiveSite?: () => void;
  liveSiteOn?: boolean;
  onToggleLive?: () => void;
  liveActive?: boolean;
  contextLine?: ComposerContextLine;
  onClearSelectedElement?: () => void;
  /**
   * F1 structured selection (SLICE B). When provided (single item or array),
   * the legacy `contextLine.selectedElement` "Editing X" strip is replaced by
   * one context chip per selection item. Agent A wires the active tab's
   * selection into this prop; Agent C attaches the same object to the LLM
   * send context — the chips render the object that actually ships, never a
   * copy. When absent, the legacy string strip still renders as fallback.
   */
  selection?: StudioSelectionPayload | StudioSelectionPayload[] | null;
  /**
   * Clear a single selection chip (index into the normalized selection array).
   * Falls back to onClearSelectedElement when not provided.
   */
  onClearSelectionItem?: (index: number, item: StudioSelectionPayload) => void;
  /** Execution mode selector: plan (read-only), act (approval for mutations), auto (autonomous) */
  executionMode?: "plan" | "act" | "auto";
  onExecutionModeChange?: (mode: "plan" | "act" | "auto") => void;
  /** Hide the workspace/repo/branch context line (mobile: it moves into the sheet header) */
  hideContextLine?: boolean;
  /** Slimmer composer chrome for mobile: tighter padding, smaller min-height */
  compact?: boolean;
  /** Pre-send expectation hint (e.g. status feed down). Send stays enabled —
      chat always works; the hint only sets expectations before a build request. */
  executionHint?: string | null;
  /**
   * The conversation's bound project (PR #1238 rules). "Choose project
   * file" lists THIS project's workspace files in ProjectFilePicker —
   * never the device picker, never another project's files. Null when
   * the chat is not tied to a project; the picker then says so plainly.
   */
  projectId?: string | null;
  /** Bound project's display name, shown in the picker's header. */
  projectName?: string | null;
  /** Phone composer model chip (Larry 2026-12-15): current model
   *  visible where he types, one tap opens the selector. */
  modelLabel?: string;
  onOpenSelector?: () => void;
}

export default function CommandComposer({
  value,
  onChange,
  onSend,
  onCancel,
  busy = false,
  disabled = false,
  // onAgentChange / executionMode / onExecutionModeChange stay in the
  // props interface for caller compatibility but are no longer read
  // here (chat-bar cleanup, 2026-11-20): agent/model selection and mode
  // switching moved out of the composer — see UnifiedSelector and the
  // chat header menu / mobile Tools sheet.
  onToggleCamera,
  onOpenLiveSite,
  liveSiteOn = false,
  onToggleLive,
  liveActive = false,
  contextLine,
  onClearSelectedElement,
  selection = null,
  onClearSelectionItem,
  hideContextLine = false,
  compact = false,
  executionHint = null,
  projectId = null,
  projectName = null,
  modelLabel,
  onOpenSelector,
}: CommandComposerProps) {
  const activeAgentId = useStudioAgentStore((s) => s.activeAgentId);
  const agentMeta = AGENT_META[activeAgentId];

  // 2026-12-03 Studio reliability audit: the one place a rejected send's
  // reason is shown to the user. Cleared on the next edit or send attempt
  // so it never lingers as stale information.
  const [sendError, setSendError] = useState<string | null>(null);
  // Web browsing switch (Larry, 2026-12-11): visible on/off status in
  // the composer, persisted, default ON. Initial state matches the
  // server render (on); the stored choice syncs after mount.
  const [, setWebBrowsing] = useState(true);
  useEffect(() => {
    setWebBrowsingEnabled(true);
    setWebBrowsing(true);
    const onChange = (e: Event) => setWebBrowsing(Boolean((e as CustomEvent<{ enabled?: boolean }>).detail?.enabled));
    window.addEventListener("litt:web-browsing-changed", onChange);
    return () => window.removeEventListener("litt:web-browsing-changed", onChange);
  }, []);
  const [snapshots, setSnapshots] = useState<string[]>([]);
  const [showAttach, setShowAttach] = useState(false);
  const [selectedPlugins, setSelectedPlugins] = useState<string[]>([]);
  const [ttsPopoverOpen, setTtsPopoverOpen] = useState(false);
  // Clean New Chat: voice/attach panels from the old conversation
  // never carry into the fresh one.
  useEffect(() => {
    const closePanels = () => { setTtsPopoverOpen(false); setShowAttach(false); };
    window.addEventListener("studio:new-chat", closePanels);
    return () => window.removeEventListener("studio:new-chat", closePanels);
  }, []);
  const [voicePreset, setVoicePreset] = useState<VoicePresetId>(() => storedVoicePreset().id);
  // Voice orb UI (Option A, 2026-12-18): the full panel and the mini
  // orb are two views of the ONE session in VoiceSessionContext.
  // The surface now lives in the shared orb-surface store (double-orb
  // fix, 2026-12-18): one page-wide value — closed | panel | mini —
  // plus render ownership, so exactly ONE orb surface can exist no
  // matter how many composer instances are mounted. orbUiOpen = the
  // voice surface is on screen; orbHidden = collapsed to the floating
  // mini orb while the session keeps running.
  const { surface: orbSurface, isOwner: isOrbOwner, setSurface: setOrbSurface } = useOrbSurface();
  const orbUiOpen = orbSurface !== "closed";
  const orbHidden = orbSurface === "mini";
  // Voice Settings is one panel everywhere (approved architecture):
  // the chat header's More → Voice Settings dispatches
  // "studio:open-voice-settings"; any surface's preset change fires
  // VOICE_PRESET_CHANGED_EVENT. Both land here so the sheet the user
  // sees is always the same one, with the current stored selection.
  useEffect(() => {
    const openSettings = () => {
      setVoicePreset(storedVoicePreset().id);
      setTtsPopoverOpen(true);
    };
    const syncPreset = () => setVoicePreset(storedVoicePreset().id);
    window.addEventListener("studio:open-voice-settings", openSettings);
    window.addEventListener(VOICE_PRESET_CHANGED_EVENT, syncPreset);
    return () => {
      window.removeEventListener("studio:open-voice-settings", openSettings);
      window.removeEventListener(VOICE_PRESET_CHANGED_EVENT, syncPreset);
    };
  }, []);
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [recorderMode, setRecorderMode] = useState<"audio" | "video" | "screen" | null>(null);
  const [attachAnchorRect, setAttachAnchorRect] = useState<DOMRect | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [cameraPreviewOpen, setCameraPreviewOpen] = useState(false);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingVoiceReplyRef = useRef(false);
  // Voice-delivery dedup (Larry, 2026-12-19): the same spoken turn was
  // arriving twice and sending twice — two identical user messages in
  // the thread. Both voice handlers claim a delivery here first; an
  // identical text re-delivered inside the window is the same turn
  // arriving by a second path and is ignored. Draft landings (words
  // written into the box for review) do NOT claim — only actual sends
  // do, so the draft's own Send button can never be blocked by it.
  const lastVoiceDeliveryRef = useRef<{ text: string; at: number } | null>(null);
  const claimVoiceDelivery = (raw: string): boolean => {
    const normalized = normalizeTranscriptForDedup(raw);
    if (!normalized) return false;
    const now = Date.now();
    const last = lastVoiceDeliveryRef.current;
    if (last && last.text === normalized && now - last.at < 2_000) return false;
    lastVoiceDeliveryRef.current = { text: normalized, at: now };
    return true;
  };
  const attachTriggerRef = useRef<HTMLButtonElement>(null);

  // F1 selection context chips (SLICE B). The structured payload prop wins
  // over the legacy string; when absent we fall back to the legacy
  // contextLine.selectedElement strip so older wiring keeps working.
  const selections: StudioSelectionPayload[] | null =
    selection == null ? null : Array.isArray(selection) ? selection : [selection];
  const clearSelectionChip = useCallback(
    (index: number, item: StudioSelectionPayload) => {
      if (onClearSelectionItem) onClearSelectionItem(index, item);
      else onClearSelectedElement?.();
    },
    [onClearSelectionItem, onClearSelectedElement],
  );

  // Universal attachment system
  const {
    attachments,
    addFiles,
    addLink,
    addProjectFileUpload,
    addRecording,
    addCameraPhoto,
    removeAttachment,
    retryAttachment,
    reorderAttachment,
    clearAll,
    getReadyUrls,
  } = useStudioAttachments();

  const {
    voiceState,
    isMuted,
    startVoice,
    stopVoice,
    toggleMute,
    interrupt,
    setOnTurn,
    speakText,
    ttsEnabled,
    toggleTts,
    autoSendEnabled,
    toggleAutoSend,
    cancelRecording,
    micLevel,
    transcript: interimTranscript,
    setOnTranscriptComplete,
    recordingSeconds,
    errorMessage,
    stopSpeaking,
    voiceOutputState,
    voiceAvailable,
    conversationMode = false,
    micStatus = null,
    exitConversation,
    resumeConversation,
    pauseConversation,
    clearVoiceSelection,
  } = useVoiceSession();
  const conversationModeRef = useRef(false);
  useEffect(() => {
    conversationModeRef.current = conversationMode;
  }, [conversationMode]);
  // Latest-callback refs for the approval watch below, which lives in
  // a store subscription (not a render effect) and must always call
  // the current speakText / resumeConversation.
  const speakTextRef = useRef(speakText);
  useEffect(() => {
    speakTextRef.current = speakText;
  }, [speakText]);
  const resumeConversationRef = useRef(resumeConversation);
  useEffect(() => {
    resumeConversationRef.current = resumeConversation;
  }, [resumeConversation]);
  // Approval-resumed speech (voice round 2, Dec 21): a voice turn
  // that pauses for approval resolves its send at the PAUSE — only
  // the pause line is spoken there. The resumed run's real reply
  // (approved work's summary, or the denial closing the #1358 fix
  // writes) arrives later through the conversation store, and no
  // code path spoke it: Larry approved/denied by tap and the answer
  // sat silent on screen while the conversation stayed paused. Arm
  // a one-shot watch on the paused message; when it settles, speak
  // its final content once and resume the loop.
  const voiceApprovalWatchRef = useRef<{
    conversationId: string;
    pausedRunId: string;
    messageId: string | null;
    armedAt: number;
  } | null>(null);
  const armVoiceApprovalWatch = useCallback(
    (pendingApproval: { pausedRunId?: string } | null | undefined) => {
      const pausedRunId = pendingApproval?.pausedRunId;
      if (!pausedRunId) return;
      // Some test harnesses substitute a selector-only stub for the
      // conversation store; without getState there is no conversation
      // to watch, so the watch simply does not arm there. The real
      // store is a zustand store and always provides it.
      if (typeof useConversationStore.getState !== "function") return;
      const storeState = useConversationStore.getState();
      const conversationId = storeState.selectedConversationId;
      if (!conversationId) return;
      // Bind the paused message's id NOW, at arm time (Greptile P1 on
      // PR #1361 — the claim was real). Both send paths place the
      // paused message in the store — with its server id and the gate
      // attached — BEFORE returning pendingApproval, so it is here to
      // be found. Lazy binding inside the watch callback is not
      // enough: the approval click path writes only to the execution
      // store, so no conversation-store update carrying the gate is
      // guaranteed before settlement — and settlement itself arrives
      // via loadMessages, whose mapped messages (toChatMessage) carry
      // NO pendingApproval at all. A watch that reaches the settled
      // update still unbound finds nothing by gate and stays mute.
      // The id survives that replacement (same server message), so an
      // arm-time binding lets the watch follow the message through it.
      const pausedMessage = (
        storeState.messagesByConversationId[conversationId] ?? []
      ).find(
        (m) => m.role === "assistant" && m.pendingApproval?.pausedRunId === pausedRunId,
      );
      voiceApprovalWatchRef.current = {
        conversationId,
        pausedRunId,
        messageId: pausedMessage?.id ?? null,
        armedAt: Date.now(),
      };
    },
    [],
  );
  useEffect(() => {
    // Same selector-only-stub guard as armVoiceApprovalWatch: no
    // subscribe, no watch — the composer must mount regardless.
    if (typeof useConversationStore.subscribe !== "function") return;
    const unsubscribe = useConversationStore.subscribe((state) => {
      const watch = voiceApprovalWatchRef.current;
      if (!watch) return;
      // A watch belongs to the conversation it was armed in; leaving
      // that conversation (or waiting past any sane approval window)
      // retires it silently.
      if (state.selectedConversationId !== watch.conversationId) {
        voiceApprovalWatchRef.current = null;
        return;
      }
      if (Date.now() - watch.armedAt > 15 * 60_000) {
        voiceApprovalWatchRef.current = null;
        return;
      }
      const messages = state.messagesByConversationId[watch.conversationId] ?? [];
      let message = watch.messageId
        ? messages.find((m) => m.id === watch.messageId)
        : undefined;
      if (!message) {
        const byGate = messages.find(
          (m) => m.role === "assistant" && m.pendingApproval?.pausedRunId === watch.pausedRunId,
        );
        if (byGate) {
          watch.messageId = byGate.id;
          message = byGate;
        }
      }
      if (!message) return;
      if (message.status === "awaiting_approval") {
        // A further gate on the same message: re-arm to the new
        // gate and keep waiting — intermediate pause text is not
        // the final reply.
        const nextGate = message.pendingApproval?.pausedRunId;
        if (nextGate && nextGate !== watch.pausedRunId) {
          watch.pausedRunId = nextGate;
          watch.messageId = message.id;
        }
        return;
      }
      if (
        message.status === "completed" ||
        message.status === "failed" ||
        message.status === "cancelled"
      ) {
        voiceApprovalWatchRef.current = null;
        const content = (message.content ?? "").trim();
        // Speak BEFORE resuming: resumeConversation's mic start is
        // declined by the session's speaking guard while speech is
        // in flight, and finishSpeaking reopens the mic when the
        // reply ends — the mic never opens over live speech. With
        // nothing to speak, the resume restarts listening directly.
        if (content) {
          void speakTextRef.current(content, { voiceTurn: true });
        }
        resumeConversationRef.current?.();
      }
    });
    return unsubscribe;
  }, []);
  // A new send supersedes any armed watch: its own outcome handling
  // owns speech for the new turn.
  const clearVoiceApprovalWatch = useCallback(() => {
    voiceApprovalWatchRef.current = null;
  }, []);
  const startConversation = useCallback(() => {
    void startVoice({ conversation: true });
  }, [startVoice]);
  // Option A split (2026-12-18): the microphone button is DICTATION —
  // talk, pause, and the words land in the composer (auto-send follows
  // the preference). The ORB button starts the live voice
  // conversation (talk, pause sends, LiTT answers aloud, mic reopens).
  const startDictation = useCallback(() => {
    void startVoice({ conversation: false });
  }, [startVoice]);
  const openOrb = useCallback(() => {
    setOrbSurface("panel");
    if (!conversationModeRef.current) startConversation();
  }, [setOrbSurface, startConversation]);
  // A cleanly ended session closes the orb surface by itself. A
  // failure state keeps it open so Failed + Retry stays reachable.
  const prevConversationRef = useRef(false);
  useEffect(() => {
    const was = prevConversationRef.current;
    prevConversationRef.current = conversationMode;
    if (orbUiOpen && was && !conversationMode && voiceState === "idle") {
      setOrbSurface("closed");
    }
  }, [orbUiOpen, setOrbSurface, conversationMode, voiceState]);

  // One voice door: the Voice Settings sheet. Tapping a named preset
  // makes it authoritative immediately (any older raw browser-voice
  // pick is cleared in-session, not just from storage) and previews
  // it. The write itself goes through the one shared store path —
  // the same one Settings → Voice uses.
  const chooseVoicePreset = useCallback((presetId: VoicePresetId) => {
    const preset = voicePresetById(presetId);
    setVoicePreset(preset.id);
    clearVoiceSelection?.();
    persistVoicePresetSelection(preset);
    stopEdgeVoice();
    window.speechSynthesis?.cancel();
    void speakVoicePreset(`Hi Larry, this is LiTT, ${preset.label} voice.`, preset.id).catch(() => {});
  }, [clearVoiceSelection]);

  // Canonical voice pipeline: final transcript -> onSend -> speakText.
  // The handler RETURNS its promise (B-02): VoiceSessionContext releases
  // the "sending" state when it settles, so a failed send or a TTS-off
  // speakText early-return can no longer wedge the mic — and a rejection
  // surfaces there instead of being swallowed here.
  useEffect(() => {
    setOnTurn((text) => {
      // Duplicate delivery of the same spoken turn: swallow it with a
      // RESOLVED promise so the session still releases its "sending"
      // state — but nothing sends twice.
      if (!claimVoiceDelivery(text)) return Promise.resolve();
      clearVoiceApprovalWatch();
      return onSend(text).then((result) => {
        // A successful turn clears any earlier failure banner — it
        // must not sit pinned over the conversation (Larry,
        // 2026-12-19: the red provider banner never cleared).
        if (result?.accepted) setSendError(null);
        if (result?.pendingApproval) {
          // The send resolved at the approval PAUSE: watch for the
          // resumed run's settlement and speak its real reply then.
          armVoiceApprovalWatch(result.pendingApproval);
        }
        if (result?.reply) {
          void speakText(result.reply, { voiceTurn: true });
        } else if (
          !result?.accepted &&
          conversationModeRef.current &&
          isVoiceTurnCancellation(result?.errorKind)
        ) {
          // A stopped turn is not a failed conversation: no failure
          // line, no teardown — just listen again.
          resumeConversation?.();
        } else if (
          !result?.accepted &&
          conversationModeRef.current &&
          isRecoverableVoiceTurnFailure(result?.errorKind)
        ) {
          // Provider-error grace, same as the dictation path below:
          // speak the failure once — speakText reopens the mic when
          // it ends, so the conversation survives a failed turn.
          void speakText(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
        }
      });
    });
  }, [onSend, setOnTurn, speakText, armVoiceApprovalWatch, clearVoiceApprovalWatch, resumeConversation]);

  // Unified dictation (Larry, 2026-12-11): silence-stop finalizes the
  // words. Auto-send ON means done talking sends them and the reply is
  // spoken. Auto-send OFF (or a busy run) lands them in the composer for
  // review, with the labeled Send button carrying the voice-turn flag.
  useEffect(() => {
    setOnTranscriptComplete((text) => {
      const dictated = text.trim();
      if (!dictated) return;
      pendingVoiceReplyRef.current = true;
      onChange(dictated);
      // Conversation mode (Larry, 2026-12-11): talk, silence sends,
      // LiTT answers and acts immediately, mic reopens — no manual
      // end/start per message. It sends even when the auto-send
      // preference is off; that preference governs one-shot dictation.
      if (!conversationModeRef.current && (!autoSendEnabled || busy || disabled)) return;
      if (busy || disabled) {
        pendingVoiceReplyRef.current = false;
        pauseConversation?.(
          "LiTT is still working — your words are in the box. Tap Send when ready, or tap the mic to talk again.",
        );
        return;
      }
      // One spoken turn sends once (2026-12-19): the same words
      // delivered again inside the window are the same turn arriving
      // by a second path — the first delivery already sent them.
      if (!claimVoiceDelivery(dictated)) {
        pendingVoiceReplyRef.current = false;
        onChange("");
        return;
      }
      onChange("");
      clearVoiceApprovalWatch();
      void (async () => {
        try {
          const result = await onSend(dictated);
          if (result?.detached) {
            pendingVoiceReplyRef.current = false;
            pauseConversation?.("That conversation changed — voice conversation paused. Tap the mic to talk again.");
            return;
          }
          if (result?.accepted) {
            onChange("");
            // A successful turn clears any earlier failure banner —
            // it must not sit pinned over the conversation (Larry,
            // 2026-12-19: the red provider banner never cleared).
            setSendError(null);
            const stillInConversation = conversationModeRef.current;
            // Voice in = voice out for one-shot dictation too; typing
            // during the send clears this and suppresses the reply.
            const speakReply = stillInConversation || pendingVoiceReplyRef.current;
            pendingVoiceReplyRef.current = false;
            if (result.pendingApproval) {
              // Approvals still surface for his tap (small PiP); the
              // loop pauses instead of listening over the decision.
              // Arm the settlement watch BEFORE the pause: when the
              // resumed run settles, its real reply is spoken and
              // the loop resumes (voice round 2).
              if (speakReply) armVoiceApprovalWatch(result.pendingApproval);
              pauseConversation?.("Waiting for your approval — tap Review approval in the little window.");
              if (result.reply && speakReply) {
                void speakText(result.reply, { voiceTurn: true });
              }
            } else if (result.reply) {
              if (speakReply) {
                // speakText reopens the mic when speech ends.
                void speakText(result.reply, { voiceTurn: true });
              }
            } else if (stillInConversation) {
              resumeConversation?.();
            }
          } else if (
            conversationModeRef.current &&
            isVoiceTurnCancellation(result?.errorKind)
          ) {
            // A stopped turn is not a failed conversation (voice
            // round 2): no banner, no spoken failure line, no text
            // restore — the cancelled turn is already in the
            // transcript, and restoring its words into the box is
            // what made Larry's re-send duplicate the turn. The
            // session simply returns to listening.
            pendingVoiceReplyRef.current = false;
            onChange("");
            resumeConversation?.();
          } else if (
            conversationModeRef.current &&
            isRecoverableVoiceTurnFailure(result?.errorKind)
          ) {
            // Provider-error grace (Larry, 2026-12-18): the turn
            // failed, the conversation must not. The banner shows
            // the failure once; the spoken line says it once;
            // speakText reopens the mic when it ends, so the session
            // returns to listening instead of dying under the banner.
            // The words stay sent (the failed turn is already in the
            // transcript) and the box stays clear for the next turn.
            pendingVoiceReplyRef.current = false;
            onChange("");
            setSendError(sendErrorMessage(result?.errorKind));
            void speakText(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
          } else {
            pendingVoiceReplyRef.current = false;
            onChange(dictated);
            exitConversation?.();
            setSendError(sendErrorMessage(result?.errorKind));
          }
        } catch {
          pendingVoiceReplyRef.current = false;
          if (conversationModeRef.current) {
            // A thrown send in conversation mode is a network-class
            // failure — same grace as above, never a torn-down
            // session.
            onChange("");
            setSendError(sendErrorMessage("network"));
            void speakText(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
          } else {
            onChange(dictated);
            exitConversation?.();
            setSendError(sendErrorMessage("network"));
          }
        }
      })();
    });
    return () => setOnTranscriptComplete(null);
  }, [autoSendEnabled, busy, disabled, exitConversation, onChange, onSend, pauseConversation, resumeConversation, setOnTranscriptComplete, speakText, armVoiceApprovalWatch, clearVoiceApprovalWatch]);

  // Auto-resize textarea.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 160) + "px";
  }, [value]);

  // Clipboard paste — images and files directly into the composer.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
      }
      // Also check for pasted text that is a URL
      const text = e.clipboardData?.getData("text/plain")?.trim();
      if (text && files.length === 0) {
        try {
          const url = new URL(text);
          if (url.protocol === "http:" || url.protocol === "https:") {
            // Don't auto-add links on paste — let user use the menu
            // to avoid intercepting normal text paste
          }
        } catch {
          // not a URL — ignore
        }
      }
    };
    const ta = textareaRef.current;
    ta?.addEventListener("paste", onPaste);
    return () => ta?.removeEventListener("paste", onPaste);
  }, [addFiles]);

  // Drag-and-drop handlers for the composer area
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Only clear if leaving the composer (not entering a child)
    if (e.currentTarget === e.target) {
      setDragOver(false);
    }
  }, []);
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      addFiles(files);
    }
  }, [addFiles]);

  // Synchronous submission lock — prevents a fast double-click from
  // entering submit before React applies the busy=true prop.
  const submittingRef = useRef(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) {
      // A tap here reads as "nothing happened" on a phone — worth knowing
      // whether the composer was genuinely busy or stuck busy.
      mobileDiag("composer", "submit_blocked_busy", { busy, alreadySubmitting: submittingRef.current });
      return; // prevent duplicate submits
    }
    const readyUrls = getReadyUrls();
    if (!value.trim() && readyUrls.length === 0 && snapshots.length === 0) return;
    submittingRef.current = true;
    setSendError(null);
    // Merge legacy snapshots (camera data URLs) with new attachment URLs
    const attachments = [...snapshots, ...readyUrls];
    const textToSend = selectedPlugins.length
      ? `${value}\n\n[Use these plugins: ${selectedPlugins.join(", ")}]`
      : value;
    // Clear input immediately for responsiveness — the controller owns
    // the message now. If the controller rejects, we restore.
    onChange("");
    setSnapshots([]);
    clearAll();
    // Capture and clear the voice-turn flag BEFORE the send settles
    // (Larry, 2026-12-19): it used to be read after the await and only
    // cleared on acceptance, so a detached or rejected send left it
    // set — and the NEXT typed send inherited voiceTurn:true and its
    // reply was read aloud even though that turn was typed.
    const wasVoiceTurn = pendingVoiceReplyRef.current;
    pendingVoiceReplyRef.current = false;
    try {
      const result = await onSend(textToSend, attachments.length ? attachments : undefined);
      if (result?.detached) return;
      if (wasVoiceTurn && result?.pendingApproval) {
        // A voice turn sent from the box (dictation review) that
        // pauses for approval: its resumed settlement is spoken
        // like any other voice turn's (voice round 2). Typed turns
        // never arm the watch — typed stays silent.
        armVoiceApprovalWatch(result.pendingApproval);
      }
      if (!result?.accepted) {
        // Controller rejected — restore text and snapshots
        onChange(textToSend);
        setSnapshots(attachments.filter((a) => a.startsWith("data:")));
        // Note: new attachment system files are not restored — user re-adds
        setSendError(sendErrorMessage(result?.errorKind));
      }
      if (result?.reply) {
        void speakText(result.reply, { voiceTurn: wasVoiceTurn });
      }
    } finally {
      submittingRef.current = false;
    }
  };

  // Note: legacy handleFile removed — universal attachment system handles all file types.
  // Camera snapshots from CameraTool still use the `snapshots` state directly.

  // Mic button state. The button itself carries the voice truth via its
  // aria-label and title: when the session has failed — including
  // failures whose self-diagnosed explanation the session context puts
  // in errorMessage — the button says "Voice unavailable"
  // and its title carries that diagnosis, instead of the failure living
  // only in a status line (or nowhere visible at all).
  const micState = (() => {
    switch (voiceState) {
      case "idle": return {
        icon: Mic, color: "var(--text-muted)", disabled: false, onClick: startDictation,
        ariaLabel: "Dictate a message",
        title: voiceAvailable
          ? "Dictate — talk and your words land here"
          : "Voice input isn't supported in this browser. Tap for details.",
      };
      case "requesting_permission":
      case "connecting": return {
        icon: Loader2, color: "var(--text-muted)", disabled: true, onClick: undefined,
        ariaLabel: STATUS_LABELS[voiceState], title: STATUS_LABELS[voiceState],
      };
      case "listening":
      case "user_speaking": return {
        icon: Mic, color: "var(--color-accent)", disabled: false, onClick: stopVoice,
        ariaLabel: "Stop and send", title: "Stop and send",
      };
      case "processing": return {
        icon: Loader2, color: "var(--color-accent)", disabled: true, onClick: undefined,
        ariaLabel: STATUS_LABELS.processing, title: STATUS_LABELS.processing,
      };
      case "transcript_ready": return {
        icon: Mic, color: "var(--color-accent)", disabled: false, onClick: startDictation,
        ariaLabel: "Dictate a message", title: "Dictate",
      };
      case "sending": return {
        icon: Loader2, color: "var(--color-accent)", disabled: true, onClick: undefined,
        ariaLabel: STATUS_LABELS.sending, title: STATUS_LABELS.sending,
      };
      case "assistant_speaking": return {
        icon: Square, color: "#e3b341", disabled: false, onClick: interrupt,
        ariaLabel: "Jump in — stop LiTT speaking and listen", title: "Jump in — stop LiTT speaking and listen",
      };
      case "muted": return {
        icon: MicOff, color: "#e3b341", disabled: false, onClick: toggleMute,
        ariaLabel: "Stop voice", title: "Muted — tap to unmute",
      };
      case "permission_denied": return {
        icon: MicOff, color: "#ef4444", disabled: false, onClick: startDictation,
        ariaLabel: "Microphone permission denied — tap to retry",
        title: errorMessage ?? "Microphone permission denied — allow microphone access, then tap to retry.",
      };
      case "unsupported": return {
        // Plain grey, not red (Larry, 2026-12-18): an in-app WebView
        // without voice support is not a failure.
        icon: MicOff, color: "var(--text-muted)", disabled: true, onClick: undefined,
        ariaLabel: STATUS_LABELS.unsupported, title: STATUS_LABELS.unsupported,
      };
      case "error": return {
        icon: MicOff, color: "#ef4444", disabled: false, onClick: startDictation,
        ariaLabel: "Voice unavailable — tap to retry",
        title: errorMessage ?? "Voice unavailable — connection rejected. Tap to retry.",
      };
      default: return {
        icon: Mic, color: "var(--text-muted)", disabled: false, onClick: startDictation,
        ariaLabel: "Dictate a message", title: "Dictate",
      };
    }
  })();
  const MicIcon = micState.icon;

  // ── C+ integrated status (Larry, 2026-12-19) ──────────────────
  // ONE status for the whole composer, derived from the existing
  // sources (voice session, chat busy, execution store, send
  // error) and shown in the header row inside the panel. The chat
  // Thinking card, the recording strip, and the Operator header
  // line are gone — this header is the only status voice.
  const runActive = useExecutionStore((s) => s.isRunning);
  const runPhase = useExecutionStore((s) => s.phase);
  const composerStatus = deriveComposerStatus({
    sendError,
    voiceState,
    voiceSpeaking: voiceOutputState === "speaking",
    conversationMode,
    micStatus,
    voiceErrorPresent: Boolean(errorMessage),
    busy,
    runActive,
    runPhase,
    voicePhaseLabel: STATUS_LABELS[voiceState],
  });
  const retrySend = () => {
    // submit() only calls preventDefault on its event — a stub
    // event re-runs the exact same send path with the restored text.
    void submit({ preventDefault: () => undefined } as unknown as FormEvent);
  };
  const stopListening = conversationMode
    ? () => {
        conversationModeRef.current = false;
        pendingVoiceReplyRef.current = false;
        exitConversation?.();
      }
    : stopVoice;
  const stopListeningLabel = conversationMode
    ? "Stop voice conversation"
    : autoSendEnabled
      ? "Stop and send recording"
      : "Stop recording";
  const stopSpeakingNow =
    voiceState === "assistant_speaking" ? interrupt : stopSpeaking;

  // Speaking button 2+4 (Larry, 2026-12-19): while the voice
  // surface is closed, the owner composer's orb button carries the
  // REAL honeycomb orb element (60px; 56px compact) — live lime
  // waveform while listening, pulsing green ring, rotating purple
  // rings while thinking, voice-synced waveform while speaking,
  // breathing glow at idle. When the panel or mini orb is open —
  // or the welcome screen holds the element — the button falls
  // back to the glyph disc, so exactly ONE <litt-voice-orb> exists.
  const welcomeOrbMounted = useWelcomeOrbMounted();
  const showButtonOrb = isOrbOwner && orbSurface === "closed" && !welcomeOrbMounted;
  const speakingAnalyser = useSpeakingAnalyser(voiceOutputState === "speaking");
  const buttonOrbState = isMuted
    ? "muted"
    : voiceState === "assistant_speaking" || voiceOutputState === "speaking"
      ? "speaking"
      : voiceState === "processing" || voiceState === "sending"
        ? "thinking"
        : voiceState === "listening" || voiceState === "user_speaking"
          ? "listening"
          : "idle";

  return (
    <div
      data-testid="studio-command-composer"
      className={`glass-shell relative flex w-full min-w-0 shrink-0 flex-col gap-1.5 border-t px-2.5 ${compact ? "py-1.5" : "py-2"} pb-[calc(.5rem+env(safe-area-inset-bottom))] sm:pb-2`}
      style={{
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border)",
        boxShadow: "0 -8px 32px rgba(14,60,26,0.10)",
      }}
    >
      {/* Context line: workspace · repository · branch.
          Hidden on mobile (hideContextLine) — it moves into the sheet header. */}
      {!hideContextLine && (
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-[10px] font-medium" style={{ color: "var(--text-muted)" }} data-testid="studio-workspace-context">
        {contextLine?.workspace && <span className="min-w-0 max-w-full truncate">{contextLine.workspace}</span>}
        {(contextLine?.repo || contextLine?.branch) && (
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            {contextLine.repo && <span className="max-w-[min(200px,60vw)] truncate">{contextLine.repo}</span>}
            {contextLine.repo && contextLine.branch && (
              <span style={{ color: "var(--studio-border-strong)" }}>·</span>
            )}
            {contextLine.branch && <span className="shrink-0">{contextLine.branch}</span>}
          </span>
        )}
      </div>
      )}

      {/* Rejected-send reason: since C+ (2026-12-19) it renders in
          the composer status header's Failed row ("Couldn't
          respond." + this reason, Retry + dismiss) — the red banner
          that used to sit here was a second error surface and is
          gone. The composer-send-error testid moved with it. */}

      {/* F1 selection context chips (SLICE B) — derived from the structured
          StudioSelectionPayload that Agent C attaches to the LLM send
          context. One chip per item (label + source file/route), each with
          its own clear affordance. The row wraps and scrolls horizontally on
          narrow viewports so it can never push the page past 390px. */}
      {selections && selections.length > 0 ? (
        <div
          className="flex max-h-20 min-w-0 max-w-full flex-wrap items-center gap-1.5 overflow-x-auto overflow-y-auto px-1"
          data-testid="selection-context-chips"
          role="list"
          aria-label="Selected context"
        >
          {selections.map((sel, index) => {
            const source = sel.sourceFile ?? sel.route ?? null;
            const key = sel.elementId ?? sel.selector ?? `${sel.kind}-${index}`;
            return (
              <span
                key={key}
                role="listitem"
                data-testid="selection-context-chip"
                data-kind={sel.kind}
                title={source ? `${sel.label} — ${source}` : sel.label}
                className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5 rounded-lg border py-1 pl-2 pr-1 text-[10px]"
                style={{
                  borderColor: "color-mix(in srgb, var(--color-accent) 30%, transparent)",
                  backgroundColor: "color-mix(in srgb, var(--color-accent) 8%, transparent)",
                }}
              >
                <MousePointer2 size={11} className="shrink-0" style={{ color: "var(--color-accent)" }} aria-hidden="true" />
                <span
                  className="min-w-0 max-w-[min(160px,40vw)] truncate font-semibold"
                  style={{ color: "var(--text-secondary)" }}
                  data-testid="selection-chip-label"
                >
                  {sel.label}
                </span>
                {source && (
                  <span
                    className="min-w-0 max-w-[min(140px,32vw)] truncate"
                    style={{ color: "var(--text-muted)" }}
                    data-testid="selection-chip-source"
                  >
                    {source}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => clearSelectionChip(index, sel)}
                  className="grid min-h-8 min-w-8 shrink-0 place-items-center rounded-md transition hover:bg-black/5"
                  style={{ color: "var(--text-muted)" }}
                  aria-label={`Clear selection: ${sel.label}`}
                  title="Clear selection"
                  data-testid="selection-chip-clear"
                >
                  <X size={11} className="pointer-events-none" />
                </button>
              </span>
            );
          })}
        </div>
      ) : (
        contextLine?.selectedElement && (
          <div
            className="flex min-w-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[10px]"
            style={{ borderColor: "rgba(23,122,54,0.3)", backgroundColor: "rgba(23,122,54,0.08)" }}
            data-testid="selected-preview-context"
          >
            <MousePointer2 size={11} className="shrink-0" style={{ color: "#0c5a26" }} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-secondary)" }}>
              Editing <strong style={{ color: "#0c5a26" }}>{contextLine.selectedElement}</strong>
            </span>
            {onClearSelectedElement && (
              <button
                type="button"
                onClick={onClearSelectedElement}
                className="grid min-h-8 min-w-8 shrink-0 place-items-center rounded-md hover:bg-black/5"
                aria-label="Clear selected preview element"
                title="Clear selection"
              >
                <X size={11} className="pointer-events-none" />
              </button>
            )}
          </div>
        )
      )}

      {/* Attachment previews — universal system */}
      <AttachmentPreviewStrip
        attachments={attachments}
        onRemove={removeAttachment}
        onRetry={retryAttachment}
        onReorder={reorderAttachment}
        onClearAll={clearAll}
      />

      {/* Legacy camera snapshots (from CameraTool) */}
      {snapshots.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-1">
          {snapshots.map((src, i) => (
            <div key={i} className="relative">
              <Image
                src={src}
                alt={`Camera snapshot ${i + 1}`}
                width={48}
                height={48}
                unoptimized
                className="h-12 w-12 rounded-lg border object-cover"
                style={{ borderColor: "var(--studio-border-strong)" }}
              />
              <button
                type="button"
                onClick={() => setSnapshots((prev) => prev.filter((_, idx) => idx !== i))}
                className="absolute -right-1 -top-1 grid h-4 w-4 place-items-center rounded-full border"
                style={{
                  backgroundColor: "var(--studio-elevated)",
                  borderColor: "var(--studio-border-strong)",
                  color: "var(--text-secondary)",
                }}
                aria-label={`Remove snapshot ${i + 1}`}
              >
                <X size={9} className="pointer-events-none" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Voice orb surface (Option A): the full panel, or the floating
          mini orb while it is hidden — one session, two views. Only
          the surface OWNER renders it (orb-surface store): with two
          composer instances mounted, the other renders no orb at
          all, so a second <litt-voice-orb> can never appear. */}
      {isOrbOwner && orbUiOpen && !orbHidden && (
        <VoiceOrbPanel
          voicePreset={voicePreset}
          onSelectVoicePreset={chooseVoicePreset}
          onHide={() => setOrbSurface("mini")}
          onClose={() => setOrbSurface("closed")}
        />
      )}
      {isOrbOwner && orbUiOpen && orbHidden && (
        <VoiceMiniOrb
          state={isMuted ? "muted" : voiceState === "assistant_speaking" ? "speaking" : voiceState === "processing" || voiceState === "sending" ? "thinking" : voiceState === "listening" || voiceState === "user_speaking" ? "listening" : "idle"}
          onRestore={() => setOrbSurface("panel")}
        />
      )}

      {/* Composer — Floating Glass A (Larry, 2026-12-18 pick;
          built 2026-12-19): a floating glass card, 24px radius,
          the glass-panel material (translucent, blurred, inset top
          highlight) with a soft lifted shadow. Text area on top,
          one control row below, and — C+ — the ONE status header
          row inside the card, above the text. */}
      <div
        className={`glass-panel relative flex flex-wrap items-end gap-1.5 px-2 py-2 transition-all ${dragOver ? "glass-active" : ""}`}
        style={{
          borderColor: dragOver ? "rgba(23,122,54,0.55)" : "var(--studio-border)",
          backgroundColor: dragOver ? "rgba(23,122,54,0.08)" : undefined,
          maxWidth: "var(--studio-composer-max-w)",
          width: "100%",
          margin: "0 auto",
          borderRadius: 24,
          boxShadow:
            "inset 0 1px 0 rgba(255,255,255,0.09), 0 18px 44px rgba(3,20,8,0.30)",
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag overlay */}
        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[24px]" style={{ backgroundColor: "rgba(23,122,54,0.08)" }}>
            <span className="text-[11px] font-bold" style={{ color: "#0c5a26" }}>
              Drop files to attach
            </span>
          </div>
        )}

        {/* C+ status header — the ONLY status surface (2026-12-19).
            Hidden when idle; fixed height when shown so the chat
            above never jumps. */}
        <ComposerStatusHeader
          status={composerStatus}
          micLevel={micLevel}
          recordingSeconds={recordingSeconds}
          voiceName={voicePresetById(voicePreset).label}
          onRetry={sendError ? retrySend : undefined}
          onDismissError={sendError ? () => setSendError(null) : undefined}
          onStopListening={stopListening}
          stopListeningLabel={stopListeningLabel}
          onCancelRecording={
            conversationMode
              ? undefined
              : () => {
                  conversationModeRef.current = false;
                  pendingVoiceReplyRef.current = false;
                  cancelRecording();
                }
          }
          onStopSpeaking={stopSpeakingNow}
          onStopThinking={() => onCancel?.("status_header_stop")}
          onStopBuilding={() => onCancel?.("status_header_stop")}
        />

        {/* The attach button and the model chip render in the
            controls row below the textarea (walk follow-up,
            2026-12-18) — they moved after the textarea in DOM order
            so the whole row is one nowrap container; their popovers
            stay mounted here, beside their trigger's state. */}
        {/* AttachmentMenu stays mounted once the attach button has been
            used (anchorRect is set on first click and never cleared): its
            hidden file inputs must remain in the document while Android's
            external file picker is open, or the picker's selection has no
            element to return to and the upload silently never happens.
            Only the visible panel is gated on `open`. */}
        {attachAnchorRect && (
          <AttachmentMenu
            open={showAttach}
            onClose={() => setShowAttach(false)}
            onFiles={addFiles}
            onCamera={() => onToggleCamera?.()}
            onRecordVideo={() => setRecorderMode("video")}
            onRecordAudio={() => setRecorderMode("audio")}
            onScreenCapture={() => setRecorderMode("screen")}
            onLink={(url) => addLink(url)}
            onProjectFile={() => {
              // Open the real project file picker: it lists the bound
              // project's workspace files through the workspace files
              // API (server-side ownership verified per request) and
              // attaches the pick through the ordinary upload pipeline.
              // The device file input is NOT a fallback here — silently
              // substituting the phone's storage for the project's
              // files was the 2026-12-05 staging failure.
              setShowProjectPicker(true);
            }}
            onPrompt={(text) => onChange(value.trim() ? `${value.trim()} ${text}` : text)}
            onPlugin={(label) => setSelectedPlugins((prev) => prev.includes(label) ? prev : [...prev, label])}
            attachmentCount={attachments.length}
            anchorRect={attachAnchorRect}
            triggerRef={attachTriggerRef}
          />
        )}
        {/* Project file picker — opened by the attach menu's "Choose
            project file". Lists the bound project's workspace files
            only (see ProjectFilePicker); a pick materializes as a File
            and enters the same upload pipeline as a device upload. */}
        <ProjectFilePicker
          open={showProjectPicker}
          projectId={projectId}
          projectName={projectName}
          onClose={() => setShowProjectPicker(false)}
          onAttachFile={addProjectFileUpload}
          anchorRect={attachAnchorRect}
        />
        {/* File input for fallback / project file — sr-only, not
            display:none, so Android WebView will open the chooser on
            the programmatic click (see AttachmentMenu). */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="sr-only"
          title="Upload files"
          aria-label="Upload files attachment"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {/* REMOVED (chat-bar cleanup, Larry 2026-11-20): the unified
            agent + model selector trigger — the round avatar-image
            button that sat in the composer row next to + / mic / send.
            The composer row is text box, + (add), mic, and one clear
            send button, matching the approved mock-up. The selector
            itself (UnifiedSelector.tsx) is unchanged and now opens on
            demand from the chat header menu (desktop Conversation
            menu) and the mobile Tools sheet; CommandStudio owns its
            open state. */}

        {/* Web browsing switch — the user always sees whether chat may
            search the web, and flips it here (Larry, 2026-12-11). The
            choice persists and rides every send as `webBrowsing`. */}
        {/* Voice replies pill removed (Larry 2026-12-13): bottom icon next to gear only. */}

        {selectedPlugins.length > 0 && (
          <div className="order-first flex w-full flex-wrap items-center gap-1.5 px-1 pb-1" data-testid="selected-plugin-chips">
            {selectedPlugins.map((label) => (
              <span key={label} className="flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-black" style={{ borderColor: "rgba(23,122,54,0.45)", color: "#177a36", backgroundColor: "rgba(23,122,54,0.08)" }}>
                {label}
                <button type="button" aria-label={`Remove ${label}`} onClick={() => setSelectedPlugins((prev) => prev.filter((x) => x !== label))} className="grid h-4 w-4 place-items-center rounded-full hover:bg-black/10">×</button>
              </span>
            ))}
            {selectedPlugins.length > 1 && <span className="text-[10px] font-bold" style={{ color: "var(--text-muted)" }}>+{selectedPlugins.length - 1} more</span>}
          </div>
        )}
        {/* Pre-send expectation hint — sits directly above the textarea so the
            user sees it before typing a build request. Send stays enabled:
            chat always works; this only sets expectations. */}
        {/* Status hint moved to settings gear dot (Larry 2026-12-13). */}

        {/* Text input — min 14px font.
            While recording, the interim transcript appears as live placeholder
            text so the user sees their words appearing in the composer itself. */}
        <textarea
          id="command-composer-message"
          name="command-composer-message"
          ref={textareaRef}
          value={value}
          onChange={(e) => {
            if (sendError) setSendError(null);
            // Manual typing always cancels a pending voice reply
            // (Larry, 2026-12-19): the flag used to clear only inside
            // conversation mode or while speaking, so dictating a
            // message and then editing it by hand still sent it as a
            // voice turn — and the typed reply was read aloud.
            pendingVoiceReplyRef.current = false;
            // Typing means the user is taking over — exit the voice
            // conversation and stop speaking immediately.
            if (conversationModeRef.current || voiceOutputState === "speaking") {
              conversationModeRef.current = false;
              exitConversation?.();
              stopSpeaking();
            }
            onChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit(e);
            }
          }}
          placeholder={
            (voiceState === "listening" || voiceState === "user_speaking") && interimTranscript
              ? interimTranscript
              : agentMeta.placeholder
          }
          className={`studio-command-input order-first w-full flex-none resize-none bg-transparent px-1 ${compact ? "py-2" : "py-2.5"} outline-none`}
          style={{
            color: "var(--text-primary)",
            lineHeight: "1.5",
            minHeight: compact ? "40px" : "44px",
            maxHeight: "160px",
          }}
          rows={1}
          aria-label="Message input"
          data-testid="studio-command-input"
        />

        {/* Controls row (walk follow-up, Larry 2026-12-18): every
            control lives in ONE nowrap row under the textarea. The
            panel above wraps (plugin chips + textarea take their
            own full rows), but this row never wraps — when the
            desktop chat column (404px at both 1280px and 1440px
            viewports) squeezes it, the model chip (min-w-0 +
            truncate) absorbs the squeeze and the send arrow stays
            on the row. Before this, the ungated model chip (#1325)
            pushed the row past the column width and the send
            button wrapped onto a row of its own. On the desktop
            (non-compact) surface the round buttons run 40px
            instead of 44px so the whole row — attach, chip,
            speaker, camera, share, mic, orb, send — fits the
            column with the chip's label intact; the phone
            (compact) keeps its 44px touch targets. No control is
            removed or hidden on either surface. */}
        <div className="flex w-full min-w-0 flex-nowrap items-center gap-1" data-testid="composer-controls-row">
        {/* Attachment menu — universal 10-option popover */}
        <button
          ref={attachTriggerRef}
          type="button"
          onClick={() => {
            if (attachTriggerRef.current) setAttachAnchorRect(attachTriggerRef.current.getBoundingClientRect());
            setShowAttach((v) => !v);
          }}
          className={`relative grid ${compact ? "h-11 w-11" : "h-10 w-10"} shrink-0 place-items-center rounded-xl border transition`}
          style={{
            color: showAttach ? "#177a36" : "var(--text-muted)",
            borderColor: showAttach ? "var(--studio-border-strong)" : "transparent",
            backgroundColor: showAttach ? "rgba(23,122,54,0.08)" : "transparent",
          }}
          aria-label="Attach files, media, or links"
          title="Attach"
          aria-expanded={Boolean(showAttach)}
        >
          <Plus
            size={18}
            className={`pointer-events-none shrink-0 transition-transform ${showAttach ? "rotate-45" : ""}`}
          />
          {attachments.length > 0 && (
            <span
              className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[8px] font-black"
              style={{ backgroundColor: "#177a36", color: "#fff" }}
            >
              {attachments.length}
            </span>
          )}
        </button>
        {/* REMOVED (Larry, 2026-12-18): the settings gear. It duplicated
            the speaker's Voice Settings sheet — two doors to one panel.
            The speaker/orb is now the only voice door; the gear's live-
            feed status dot rides on the orb button below. */}
        {/* Model chip on EVERY form factor (walk fix, 2026-12-18):
            PR #1316 gated this chip on `compact`, which only the
            phone layout passes, so desktop Studio showed no model
            name in or near the composer — only "LiTT Auto" in the
            Operator status line. The label comes from the same
            useStudioModelStore object that drives sends, so the
            chip and the sent model can never drift apart. */}
        {modelLabel && onOpenSelector && (
          <button type="button" onClick={onOpenSelector} className={`flex ${compact ? "h-11" : "h-10"} min-w-0 shrink items-center gap-1.5 rounded-xl border px-2 text-[11px] font-bold transition active:scale-95`} style={{ borderColor: "color-mix(in srgb, var(--litt-primary) 40%, transparent)", color: "var(--litt-primary)" }} aria-label={`Change model, current ${modelLabel}`} data-testid="composer-model-chip">
            {/* Green status dot (Floating Glass A control row). */}
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: "#22C55E" }} aria-hidden />
            <span className="max-w-[110px] truncate">{modelLabel}</span>
          </button>
        )}

        {/* Spoken replies toggle — visible at phone width too: Larry
            drives Studio from his phone, and a speak-back control he
            cannot see is a control he does not have (2026-12-11). */}
        <button
          type="button"
          onClick={() => {
            // Re-read the stored selection on every open: Settings →
            // Voice may have changed it since this composer mounted.
            setVoicePreset(storedVoicePreset().id);
            setTtsPopoverOpen((v) => !v);
          }}
          data-testid="composer-tts-settings"
          className={`pointer-events-auto flex ${compact ? "h-11 w-11" : "h-10 w-10"} shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5`}
          style={{
            color: ttsEnabled ? "var(--color-accent)" : "var(--text-muted)",
            boxShadow: voiceOutputState === "speaking" ? "0 0 0 2px color-mix(in srgb, var(--color-accent) 35%, transparent)" : undefined,
          }}
          aria-label="Voice reply settings"
          title={ttsEnabled ? "Spoken replies on" : "Spoken replies off"}
        >
          {ttsEnabled ? (
            <Volume2 size={17} className="pointer-events-none shrink-0" />
          ) : (
            <VolumeX size={17} className="pointer-events-none shrink-0" />
          )}
        </button>
        {ttsPopoverOpen && (
          <VoiceSettingsSheet
            ttsEnabled={ttsEnabled}
            toggleTts={toggleTts}
            stopSpeaking={stopSpeaking}
            isSpeaking={voiceOutputState === "speaking"}
            autoSendEnabled={autoSendEnabled}
            toggleAutoSend={toggleAutoSend}
            voicePreset={voicePreset}
            onSelectVoicePreset={chooseVoicePreset}
            executionHint={executionHint}
            liveSiteOn={liveSiteOn}
            onOpenLiveSite={onOpenLiveSite}
            onClose={() => setTtsPopoverOpen(false)}
          />
        )}

        {/* Camera — hidden on mobile to save space */}
        <button
          type="button"
          onClick={() => setCameraPreviewOpen((v) => !v)}
          className={`pointer-events-auto hidden sm:flex ${compact ? "h-11 w-11" : "h-10 w-10"} shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5`}
          style={{
            color: cameraPreviewOpen ? "var(--color-accent)" : "var(--text-muted)",
            boxShadow: cameraPreviewOpen ? "0 0 0 2px color-mix(in srgb, var(--color-accent) 30%, transparent)" : undefined,
          }}
          aria-label={cameraPreviewOpen ? "Close camera preview" : "Open camera preview"}
          title="Camera — capture photo"
        >
          <Camera size={18} className="pointer-events-none shrink-0" />
        </button>

        {/* Share / Live — hidden on mobile to save space */}
        <button
          type="button"
          onClick={() => setShareMenuOpen((v) => !v)}
          className={`pointer-events-auto hidden sm:flex ${compact ? "h-11 w-11" : "h-10 w-10"} shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5`}
          style={{
            color: shareMenuOpen || liveActive ? "#177a36" : "var(--text-muted)",
            boxShadow: shareMenuOpen ? "0 0 0 2px rgba(23,122,54,0.35)" : undefined,
          }}
          aria-label={shareMenuOpen ? "Close share menu" : "Open share menu"}
          title="Share — screen, window, tab, or Live Voice"
        >
          {liveActive ? (
            <span className="relative flex h-4 w-4 items-center justify-center">
              <span className="absolute h-4 w-4 animate-ping rounded-full bg-purple-500/40" />
              <span className="h-2.5 w-2.5 rounded-full bg-purple-400" />
            </span>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none shrink-0">
              <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
              <polyline points="16 6 12 2 8 6" />
              <line x1="12" y1="2" x2="12" y2="15" />
            </svg>
          )}
        </button>

        {/* Microphone — directly beside camera */}
        <button
          type="button"
          onClick={micState.onClick}
          disabled={micState.disabled}
          className={`pointer-events-auto flex ${compact ? "h-11 w-11" : "h-10 w-10"} shrink-0 touch-manipulation items-center justify-center rounded-full transition-all ${
            !micState.disabled && "hover:bg-black/5"
          } ${micState.disabled && "cursor-not-allowed"}`}
          style={{
            color: micState.color,
            boxShadow:
              voiceState === "listening" || voiceState === "user_speaking"
                ? "0 0 0 2px color-mix(in srgb, var(--color-accent) 30%, transparent)"
                : undefined,
          }}
          aria-label={micState.ariaLabel}
          title={micState.title}
        >
          <MicIcon
            size={18}
            className={`pointer-events-none shrink-0 ${
              voiceState === "requesting_permission" ||
              voiceState === "connecting" ||
              voiceState === "processing"
                ? "animate-spin"
                : ""
            }`}
          />
        </button>

        {/* REMOVED (spec §2c, Larry 2026-11-16): the glowing circle
            that sat here between the mic and the send arrow — the
            LiTT presence indicator (an idle/working status ring with
            a glowing inner dot, not wired to any action; it only
            reflected `busy`). Larry: "no need for this", and no pink /
            glowing ornament stays in the composer row. Busy state is
            still carried by the send button itself (it becomes the
            cancel control while a run is live). */}

        {/* Voice Orb (Option A, Larry 2026-12-18; speaking button
            2+4, Larry 2026-12-19): starts the live voice
            conversation — the microphone beside it is dictation
            only. While the voice surface is closed, this button
            carries the REAL honeycomb orb (Larry's uploaded
            <litt-voice-orb>, used as-is): 60px, 56px on the phone
            tier — purple glass core, lime audio-reactive waveform,
            pulsing green listening ring, rotating purple thinking
            rings, voice-synced speaking waveform, breathing idle
            glow, NO sound effects, inline — never floating. When
            the panel/mini surface opens (or the welcome screen
            holds the element), the button falls back to the glyph
            disc so exactly one orb element exists. Tapping toggles
            the full panel and the in-flow mini orb. The live-feed
            status dot that used to ride the removed gear lives
            here. */}
        <button
          type="button"
          onClick={() => {
            if (orbUiOpen) setOrbSurface(orbHidden ? "panel" : "mini");
            else openOrb();
          }}
          data-testid="composer-voice-orb"
          className={`pointer-events-auto relative flex shrink-0 touch-manipulation items-center justify-center rounded-full transition-all ${
            showButtonOrb
              ? compact
                ? "h-14 w-14"
                : "h-[60px] w-[60px]"
              : `${compact ? "h-11 w-11" : "h-10 w-10"} hover:bg-black/5`
          }`}
          style={{
            boxShadow: conversationMode
              ? "0 0 0 2px rgba(168,85,247,0.45)"
              : undefined,
          }}
          aria-label={conversationMode ? "Voice conversation is on — show or hide the voice orb" : "Start voice conversation"}
          title={
            voiceAvailable
              ? "Start voice conversation — talk, pause, LiTT answers aloud"
              : "Voice input isn't supported in this browser. Tap for details."
          }
        >
          {showButtonOrb ? (
            <span aria-hidden className="pointer-events-none block">
              <LittVoiceOrb
                state={buttonOrbState}
                analyser={speakingAnalyser}
                size={compact ? 56 : 60}
              />
            </span>
          ) : (
            <span
              aria-hidden
              className="pointer-events-none relative block h-6 w-6 shrink-0 rounded-full"
              style={{
                background: "radial-gradient(circle at 35% 30%, #B48AFF, #7C3AED 55%, #2A1650)",
                boxShadow: "inset 0 0 0 1.5px rgba(182,255,0,0.55), 0 0 8px rgba(168,85,247,0.35)",
              }}
            />
          )}
          {executionHint ? <span data-testid="settings-status-dot" className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full" style={{ backgroundColor: "#e3b341" }} /> : null}
        </button>

        {/* Send — Floating Glass A (Larry, 2026-12-18): the big
            glowing lime circle, ~48px, bold dark up-arrow, at the
            far right of the control row. While a run is live it
            becomes the Stop control, as before. */}
        <button
          type="button"
          data-testid="studio-send-button"
          onClick={busy ? () => onCancel?.("composer_stop") : submit}
          disabled={disabled || (!busy && !value.trim() && snapshots.length === 0 && attachments.length === 0)}
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={busy ? "Cancel response" : "Send message"}
          title={busy ? "Cancel response" : "Send message"}
          style={{
            background: busy
              ? "rgba(227,179,65,0.18)"
              : value.trim() || snapshots.length || attachments.length
                ? "linear-gradient(135deg, var(--litt-primary), var(--color-accent-strong))"
                : "color-mix(in srgb, var(--text-muted) 14%, transparent)",
            color: busy ? "#e3b341" : value.trim() || snapshots.length || attachments.length ? "#0B0F06" : "var(--text-muted)",
            boxShadow: value.trim() || snapshots.length || attachments.length ? "var(--studio-glow-green), 0 6px 20px rgba(182,255,0,0.35)" : "none",
          }}
        >
          {busy ? (
            <Square size={17} className="pointer-events-none shrink-0" />
          ) : (
            <ArrowUp size={22} strokeWidth={2.75} className="pointer-events-none shrink-0" />
          )}
        </button>
        </div>
      </div>

      {/* The recording-indicator strip that lived here is DELETED
          (C+, Larry 2026-12-19): listening / speaking / paused /
          thinking all read out in the ComposerStatusHeader inside
          the panel now — one status surface, not two. Its Stop /
          Cancel / Stop-&-send actions folded into the header's
          single Stop (stopVoice finalizes; conversation Stop exits
          the conversation). */}

      {/* Error / permission denied status. For permission_denied the
          errorMessage IS the full plain-language text (the canonical
          messages already open with the label's words), so render it
          alone instead of "label — label repeated…". The generic error
          state keeps label + message. The unsupported state is NOT an
          error and renders separately below in plain grey. */}
      {(voiceState === "permission_denied" || voiceState === "error") && (
        <div className="px-3 py-1 text-[11px] font-bold leading-snug" style={{ color: "#ef4444" }} role="alert" data-testid="mic-error-status">
          {voiceState === "error" ? (
            <>
              {STATUS_LABELS[voiceState]}
              {errorMessage && (
                <span className="ml-1">— {linkifyErrorMessage(errorMessage)}</span>
              )}
            </>
          ) : errorMessage ? (
            linkifyErrorMessage(errorMessage)
          ) : (
            STATUS_LABELS[voiceState]
          )}
        </div>
      )}

      {/* Unsupported browser (e.g. the Facebook / Instagram in-app
          WebView): a plain grey note, never a red error — nothing
          broke, the browser just has no voice (Larry, 2026-12-18). */}
      {voiceState === "unsupported" && (
        <div className="px-3 py-1 text-[11px] font-semibold leading-snug" style={{ color: "var(--text-muted)" }} role="status" data-testid="mic-unsupported-note">
          {errorMessage ?? STATUS_LABELS.unsupported}
        </div>
      )}

      {/* Notice set while idle (B-11): #882's "didn't hear anything"
          message is written to errorMessage at the moment the state
          returns to idle — rendering errors only in error states made
          it invisible. It clears on the next mic start. The same
          applies in transcript_ready, where a mic tap that cannot
          restart recording explains itself here instead of looking
          like a dead button. */}
      {(voiceState === "idle" || voiceState === "transcript_ready") && errorMessage && (
        <div className="px-3 py-1 text-[11px] font-bold leading-snug" style={{ color: "#ef4444" }} role="alert" data-testid="mic-error-status">
          {linkifyErrorMessage(errorMessage)}
        </div>
      )}

      {/* Media recorder panel — audio/video/screen capture */}
      {recorderMode && (
        <MediaRecorderPanel
          mode={recorderMode}
          onClose={() => setRecorderMode(null)}
          onComplete={(file, source) => {
            if (source === "record-audio") addRecording(file, "record-audio");
            else if (source === "record-video") addRecording(file, "record-video");
            else addRecording(file, "screen");
            setRecorderMode(null);
          }}
        />
      )}

      {/* Camera preview popover — compact live preview with capture → attach */}
      {cameraPreviewOpen && (
        <CameraPreview
          onClose={() => setCameraPreviewOpen(false)}
          onCapture={(file) => {
            addCameraPhoto(file);
            setCameraPreviewOpen(false);
          }}
        />
      )}

      {/* Share menu popover — screen/window/tab sharing + Live Voice */}
      {shareMenuOpen && (
        <ShareMenu
          onClose={() => setShareMenuOpen(false)}
          onToggleLive={() => onToggleLive?.()}
        />
      )}
    </div>
  );
}

/* ── Voice Settings sheet — the one voice door (Larry 2026-12-18).
   The old gear settings panel is gone; the speaker button and the
   chat header's More → Voice Settings both open THIS sheet, whose
   body is the shared VoiceSettingsPanel (the same controls Settings
   → Voice carries). Named presets only, in Larry's two columns of
   three; tap to hear; selected state explicit. No raw browser voice
   names, no duplicate panel. */
function VoiceSettingsSheet({
  ttsEnabled,
  toggleTts,
  stopSpeaking,
  isSpeaking,
  autoSendEnabled,
  toggleAutoSend,
  voicePreset,
  onSelectVoicePreset,
  executionHint = null,
  liveSiteOn = false,
  onOpenLiveSite,
  onClose,
}: {
  ttsEnabled: boolean;
  toggleTts: () => void;
  stopSpeaking: () => void;
  isSpeaking: boolean;
  autoSendEnabled: boolean;
  toggleAutoSend: () => void;
  voicePreset: VoicePresetId;
  onSelectVoicePreset: (presetId: VoicePresetId) => void;
  executionHint?: string | null;
  liveSiteOn?: boolean;
  onOpenLiveSite?: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      if (target.closest('[data-testid="composer-tts-settings"]')) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Voice settings"
      className="fixed bottom-20 right-3 z-[10016] w-72 max-w-[calc(100vw-1.5rem)] rounded-2xl border shadow-2xl backdrop-blur-md studio-anim-dropdown sm:right-20"
      style={{
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border-strong)",
      }}
      data-testid="tts-popover"
    >
      <VoiceSettingsPanel
        ttsEnabled={ttsEnabled}
        onToggleTts={toggleTts}
        autoSendEnabled={autoSendEnabled}
        onToggleAutoSend={toggleAutoSend}
        voicePreset={voicePreset}
        onSelectVoicePreset={onSelectVoicePreset}
        isSpeaking={isSpeaking}
        onStopSpeaking={stopSpeaking}
        statusRow={{ executionHint, liveSiteOn, onOpenLiveSite }}
      />
    </div>
  );
}
