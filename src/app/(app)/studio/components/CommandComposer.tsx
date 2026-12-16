"use client";

import Image from "next/image";
import { FormEvent, useEffect, useRef, useState, useCallback } from "react";
import {
  Camera,
  Mic,
  MicOff,
  MousePointer2,
  Send,
  Square,
  Loader2,
  Plus,
  Settings,
  X,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useVoiceSession,
  type VoiceState,
} from "@/app/(app)/studio/context/VoiceSessionContext";
import { mobileDiag } from "../lib/mobileDiagnostics";
import { voiceGender, loadBrowserVoices, pickBrowserVoice, listPickableVoices, voicePitchFor, voiceRateFor } from "@/features/voice/lib/browser-voice";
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
  onCancel?: () => void;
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
  /** Approved mockup (Larry, 2026-12-15): visible FREE ONLY + model
   *  chip in the composer, one tap opens the selector. */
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
  const [showSettings, setShowSettings] = useState(false);
  const [voiceOptions, setVoiceOptions] = useState<SpeechSynthesisVoice[]>([]);
  const [chosenVoiceName, setChosenVoiceName] = useState<string | null>(() => { try { return window.localStorage.getItem("litt:voice:voiceName"); } catch { return null; } });
  const [voiceGenderPref, setVoiceGenderPref] = useState<"man" | "woman">(() => {
    try { return window.localStorage.getItem("litt:voice:gender") === "woman" ? "woman" : "man"; } catch { return "man"; }
  });
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [recorderMode, setRecorderMode] = useState<"audio" | "video" | "screen" | null>(null);
  const [attachAnchorRect, setAttachAnchorRect] = useState<DOMRect | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [cameraPreviewOpen, setCameraPreviewOpen] = useState(false);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const [ttsPopoverOpen, setTtsPopoverOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingVoiceReplyRef = useRef(false);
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
    voiceName = null,
    availableVoices = [],
    selectVoice,
  } = useVoiceSession();
  const conversationModeRef = useRef(false);
  useEffect(() => {
    conversationModeRef.current = conversationMode;
  }, [conversationMode]);
  const startConversation = useCallback(() => {
    void startVoice({ conversation: true });
  }, [startVoice]);

  // Canonical voice pipeline: final transcript -> onSend -> speakText.
  // The handler RETURNS its promise (B-02): VoiceSessionContext releases
  // the "sending" state when it settles, so a failed send or a TTS-off
  // speakText early-return can no longer wedge the mic — and a rejection
  // surfaces there instead of being swallowed here.
  useEffect(() => {
    setOnTurn((text) =>
      onSend(text).then((result) => {
        if (result?.reply) void speakText(result.reply, { voiceTurn: true });
      }),
    );
  }, [onSend, setOnTurn, speakText]);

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
      onChange("");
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
            const stillInConversation = conversationModeRef.current;
            // Voice in = voice out for one-shot dictation too; typing
            // during the send clears this and suppresses the reply.
            const speakReply = stillInConversation || pendingVoiceReplyRef.current;
            pendingVoiceReplyRef.current = false;
            if (result.pendingApproval) {
              // Approvals still surface for his tap (small PiP); the
              // loop pauses instead of listening over the decision.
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
          } else {
            pendingVoiceReplyRef.current = false;
            onChange(dictated);
            exitConversation?.();
            setSendError(sendErrorMessage(result?.errorKind));
          }
        } catch {
          pendingVoiceReplyRef.current = false;
          onChange(dictated);
          exitConversation?.();
          setSendError(sendErrorMessage("network"));
        }
      })();
    });
    return () => setOnTranscriptComplete(null);
  }, [autoSendEnabled, busy, disabled, exitConversation, onChange, onSend, pauseConversation, resumeConversation, setOnTranscriptComplete, speakText]);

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
    try {
      const result = await onSend(textToSend, attachments.length ? attachments : undefined);
      if (result?.detached) return;
      if (!result?.accepted) {
        // Controller rejected — restore text and snapshots
        onChange(textToSend);
        setSnapshots(attachments.filter((a) => a.startsWith("data:")));
        // Note: new attachment system files are not restored — user re-adds
        setSendError(sendErrorMessage(result?.errorKind));
      }
      if (result?.reply) {
        void speakText(result.reply, { voiceTurn: pendingVoiceReplyRef.current });
      }
      if (result?.accepted) pendingVoiceReplyRef.current = false;
    } finally {
      submittingRef.current = false;
    }
  };

  // Note: legacy handleFile removed — universal attachment system handles all file types.
  // Camera snapshots from CameraTool still use the `snapshots` state directly.

  // Mic button state. The button itself carries the voice truth via its
  // aria-label and title: when the session has failed — including the
  // auth/close-4001 class, whose self-diagnosed explanation the session
  // context puts in errorMessage — the button says "Voice unavailable"
  // and its title carries that diagnosis, instead of the failure living
  // only in a status line (or nowhere visible at all).
  const micState = (() => {
    switch (voiceState) {
      case "idle": return {
        icon: Mic, color: "var(--text-muted)", disabled: false, onClick: startConversation,
        ariaLabel: "Start voice conversation",
        title: voiceAvailable
          ? "Start voice conversation — talk, pause, LiTT answers"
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
        icon: Mic, color: "var(--color-accent)", disabled: false, onClick: startConversation,
        ariaLabel: "Start voice", title: "Start voice",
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
        icon: MicOff, color: "#ef4444", disabled: false, onClick: startConversation,
        ariaLabel: "Microphone permission denied — tap to retry",
        title: errorMessage ?? "Microphone permission denied — allow microphone access, then tap to retry.",
      };
      case "unsupported": return {
        icon: MicOff, color: "#ef4444", disabled: true, onClick: undefined,
        ariaLabel: STATUS_LABELS.unsupported, title: STATUS_LABELS.unsupported,
      };
      case "error": return {
        icon: MicOff, color: "#ef4444", disabled: false, onClick: startConversation,
        ariaLabel: "Voice unavailable — tap to retry",
        title: errorMessage ?? "Voice unavailable — connection rejected. Tap to retry.",
      };
      default: return {
        icon: Mic, color: "var(--text-muted)", disabled: false, onClick: startConversation,
        ariaLabel: "Start voice", title: "Start voice",
      };
    }
  })();
  const MicIcon = micState.icon;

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

      {/* Rejected-send reason (2026-12-03 Studio reliability audit) — the
          typed text is already restored above; this is the honest reason
          it bounced back, instead of the user guessing why "nothing
          happened." */}
      {sendError && (
        <p
          role="alert"
          data-testid="composer-send-error"
          className="mx-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium"
          style={{ backgroundColor: "rgba(239,68,68,0.1)", color: "#EF4444" }}
        >
          {sendError}
        </p>
      )}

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

      {/* Composer — input gets its own row so controls cannot squeeze it */}
      <div
        className={`glass-panel relative flex flex-wrap items-end gap-1.5 px-2 py-2 transition-all ${dragOver ? "glass-active" : ""}`}
        style={{
          borderColor: dragOver ? "rgba(23,122,54,0.55)" : "var(--studio-border)",
          backgroundColor: dragOver ? "rgba(23,122,54,0.08)" : "var(--bg-main)",
          maxWidth: "var(--studio-composer-max-w)",
          width: "100%",
          margin: "0 auto",
          boxShadow: "0 8px 24px rgba(14,60,26,0.08)",
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag overlay */}
        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl" style={{ backgroundColor: "rgba(23,122,54,0.08)" }}>
            <span className="text-[11px] font-bold" style={{ color: "#0c5a26" }}>
              Drop files to attach
            </span>
          </div>
        )}

        {/* Attachment menu — universal 10-option popover */}
        <button
          ref={attachTriggerRef}
          type="button"
          onClick={() => {
            if (attachTriggerRef.current) setAttachAnchorRect(attachTriggerRef.current.getBoundingClientRect());
            setShowAttach((v) => !v);
          }}
          className="relative grid h-11 w-11 shrink-0 place-items-center rounded-xl border transition"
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
        {modelLabel && onOpenSelector && (
          <button type="button" onClick={onOpenSelector} className="flex h-11 min-w-0 shrink items-center gap-1.5 rounded-xl border px-2 text-[11px] font-bold transition active:scale-95" style={{ borderColor: "color-mix(in srgb, var(--litt-primary) 40%, transparent)", color: "var(--litt-primary)" }} aria-label={`FREE ONLY. Change model, current ${modelLabel}`} data-testid="composer-model-chip">
            <span data-testid="composer-free-only">FREE ONLY</span>
            <span className="max-w-[90px] truncate" style={{ color: "var(--text-muted)" }}>{modelLabel}</span>
          </button>
        )}
        <button type="button" onClick={() => setShowSettings((v) => !v)} className="relative grid h-11 w-11 shrink-0 place-items-center rounded-xl border transition" style={{ color: showSettings ? "#177a36" : "var(--text-muted)", borderColor: showSettings ? "var(--studio-border-strong)" : "transparent", backgroundColor: showSettings ? "rgba(23,122,54,0.08)" : "transparent" }} aria-label="Chat settings" title="Settings" aria-expanded={showSettings} data-testid="composer-settings-button">
          <Settings size={18} className="pointer-events-none shrink-0" />{executionHint ? <span data-testid="settings-status-dot" className="absolute right-1 top-1 h-2 w-2 rounded-full" style={{ backgroundColor: "#e3b341" }} /> : null}
        </button>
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

        {showSettings && (
          <div className="order-first w-full rounded-xl border p-2" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }} data-testid="composer-settings-sheet">
            <div className="mb-2 text-[12px] font-black" style={{ color: "var(--text-primary)" }}>Settings</div>
            <div className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] font-semibold" style={{ color: "var(--text-primary)" }} data-testid="settings-status-row"><span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: executionHint ? "#e3b341" : "#177a36" }} />{executionHint ?? "Live status feed connected"}</div>
            <button type="button" role="switch" aria-checked={liveSiteOn} data-testid="settings-live-site-toggle" onClick={() => { onOpenLiveSite?.(); }} className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12px] font-semibold hover:bg-black/5" style={{ color: "var(--text-primary)" }}>Live Site <span className="text-[11px] font-black" style={{ color: liveSiteOn ? "#177a36" : "var(--text-muted)" }}>{liveSiteOn ? "On" : "Off"}</span></button>
            <div className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>Browser <span className="text-[11px] font-black" style={{ color: "#177a36" }}>Always on</span></div>
            <div className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
              Voice
              <span className="flex items-center gap-1.5">
                {(["man", "woman"] as const).map((g) => (
                  <button key={g} type="button" onClick={async () => { setVoiceGenderPref(g); setChosenVoiceName(null); try { window.localStorage.setItem("litt:voice:gender", g); window.localStorage.removeItem("litt:voice:voiceName"); } catch {} const voices = await loadBrowserVoices(); setVoiceOptions(listPickableVoices(voices)); const voice = pickBrowserVoice(voices, null, null); const u = new SpeechSynthesisUtterance(g === "woman" ? "Hi Larry, this is LiTT, woman voice." : "Hi Larry, this is LiTT, man voice."); if (voice) { u.voice = voice; u.lang = voice.lang; } u.rate = voiceRateFor(g); u.pitch = voicePitchFor(voice, null, g); window.speechSynthesis.cancel(); window.speechSynthesis.speak(u); }} className="rounded-full border px-3 py-1 text-[11px] font-black capitalize" style={{ borderColor: voiceGenderPref === g ? "#177a36" : "var(--studio-border-strong)", color: voiceGenderPref === g ? "#177a36" : "var(--text-muted)", backgroundColor: voiceGenderPref === g ? "rgba(23,122,54,0.08)" : "transparent" }}>{g}</button>
                ))}
                <button type="button" onClick={async () => {
                  const voices = await loadBrowserVoices();
                  setVoiceOptions(listPickableVoices(voices)); const voice = pickBrowserVoice(voices, null, chosenVoiceName);
                  const u = new SpeechSynthesisUtterance("Hi Larry, this is LiTT. How does this voice sound?");
                  if (voice) { u.voice = voice; u.lang = voice.lang; }
                  u.rate = voiceRateFor(voiceGenderPref); u.pitch = voicePitchFor(voice, null, voiceGenderPref);
                  window.speechSynthesis.cancel();
                  window.speechSynthesis.speak(u);
                }} className="rounded-full border px-3 py-1 text-[11px] font-black" style={{ borderColor: "var(--studio-border-strong)", color: "var(--text-primary)" }}>Test</button>
              </span>
            </div>
          </div>
        )}
        {showSettings && voiceOptions.length > 0 && (
          <div className="order-first flex w-full flex-wrap gap-1 px-1 pb-1" data-testid="voice-picker-list">
            {voiceOptions.map((v) => (
              <button key={v.name} type="button" onClick={() => { setChosenVoiceName(v.name); try { window.localStorage.setItem("litt:voice:voiceName", v.name); } catch {} const u = new SpeechSynthesisUtterance("Hi Larry, this is LiTT."); u.voice = v; u.lang = v.lang; u.rate = voiceRateFor(voiceGenderPref); u.pitch = voicePitchFor(v, null, voiceGenderPref); window.speechSynthesis.cancel(); window.speechSynthesis.speak(u); }} className="max-w-full truncate rounded-full border px-2 py-1 text-[10px] font-bold" style={{ borderColor: chosenVoiceName === v.name ? "#177a36" : "var(--studio-border-strong)", color: chosenVoiceName === v.name ? "#177a36" : "var(--text-muted)" }}>{v.name}</button>
            ))}
          </div>
        )}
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
            // Typing means the user is taking over — exit the voice
            // conversation and stop speaking immediately.
            if (conversationModeRef.current || voiceOutputState === "speaking") {
              conversationModeRef.current = false;
              pendingVoiceReplyRef.current = false;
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

        {/* Spoken replies toggle — visible at phone width too: Larry
            drives Studio from his phone, and a speak-back control he
            cannot see is a control he does not have (2026-12-11). */}
        <button
          type="button"
          onClick={() => setTtsPopoverOpen((v) => !v)}
          data-testid="composer-tts-settings"
          className="pointer-events-auto flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5"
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
          <TtsPopover
            ttsEnabled={ttsEnabled}
            toggleTts={toggleTts}
            stopSpeaking={stopSpeaking}
            isSpeaking={voiceOutputState === "speaking"}
            autoSendEnabled={autoSendEnabled}
            toggleAutoSend={toggleAutoSend}
            voiceName={voiceName}
            availableVoices={availableVoices}
            selectVoice={selectVoice}
            onClose={() => setTtsPopoverOpen(false)}
          />
        )}

        {/* Camera — hidden on mobile to save space */}
        <button
          type="button"
          onClick={() => setCameraPreviewOpen((v) => !v)}
          className="pointer-events-auto hidden sm:flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5"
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
          className="pointer-events-auto hidden sm:flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full transition-all hover:bg-black/5"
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
          className={`pointer-events-auto flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full transition-all ${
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

        {/* Send */}
        <button
          type="button"
          data-testid="studio-send-button"
          onClick={busy ? onCancel : submit}
          disabled={disabled || (!busy && !value.trim() && snapshots.length === 0 && attachments.length === 0)}
          className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-black transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={busy ? "Cancel response" : "Send message"}
          title={busy ? "Cancel response" : "Send message"}
          style={{
            background: busy
              ? "rgba(227,179,65,0.18)"
              : value.trim() || snapshots.length || attachments.length
                ? "linear-gradient(135deg, var(--litt-primary), var(--color-accent-strong))"
                : "transparent",
            color: busy ? "#e3b341" : value.trim() || snapshots.length || attachments.length ? "#000" : "var(--text-muted)",
            boxShadow: value.trim() || snapshots.length || attachments.length ? "var(--studio-glow-green)" : "none",
          }}
        >
          {busy ? (
            <Square size={16} className="pointer-events-none shrink-0" />
          ) : (
            <>
              <Send size={18} className="pointer-events-none shrink-0" />
              {(value.trim() || snapshots.length || attachments.length) ? <span>Send</span> : null}
            </>
          )}
        </button>
      </div>

      {/* Inline recording indicator — replaces the old transcript review panel.
          Shows waveform, timer, and Cancel/Stop while recording.
          No separate textarea, no duplicate Send button. */}
      {(conversationMode ||
        (micStatus && voiceState === "idle" && !errorMessage) ||
        voiceState === "listening" ||
        voiceState === "user_speaking" ||
        voiceState === "requesting_permission" ||
        voiceState === "connecting" ||
        voiceState === "processing" ||
        voiceState === "sending" ||
        voiceState === "assistant_speaking") && (
        <div
          className="flex h-11 max-h-11 flex-nowrap items-center gap-2 overflow-hidden rounded-full border px-3 py-0 text-[11px] font-bold"
          style={{ color: "var(--text-muted)", borderColor: "var(--color-accent)", backgroundColor: "color-mix(in srgb, var(--color-accent) 8%, var(--studio-elevated))" }}
          data-testid="recording-indicator"
        >
          {/* Waveform / level meter — 5 bars that scale with micLevel */}
          {(voiceState === "listening" || voiceState === "user_speaking") && (
            <span className="flex items-end gap-0.5" aria-hidden>
              {[0, 1, 2, 3, 4].map((i) => {
                const baseHeight = 3;
                const levelHeight = Math.max(baseHeight, Math.round(micLevel * 14));
                const height = i === 2 ? levelHeight : Math.max(baseHeight, Math.round(levelHeight * (0.5 + Math.abs(Math.sin(Date.now() / 200 + i)) * 0.5)));
                return (
                  <span
                    key={i}
                    className="inline-block w-1 rounded-full bg-accent transition-all"
                    style={{ height: `${height}px` }}
                  />
                );
              })}
            </span>
          )}

          {/* Timer — mm:ss format */}
          {(voiceState === "listening" || voiceState === "user_speaking") && (
            <span className="tabular-nums text-accent">
              {String(Math.floor(recordingSeconds / 60)).padStart(2, "0")}:
              {String(recordingSeconds % 60).padStart(2, "0")}
            </span>
          )}

          {/* Status text */}
          <span
            className="min-w-0 flex-1 truncate leading-none"
            data-testid="mic-status-line"
            role="status"
            aria-live="polite"
          >
            <span className="font-black uppercase tracking-wide">
              {voiceState === "assistant_speaking"
                ? "Speaking"
                : voiceState === "processing" || voiceState === "sending"
                  ? "Thinking"
                  : voiceState === "idle"
                    ? "Paused"
                    : "Listening"}
            </span>
            {" — "}
            {micStatus ??
              (voiceState === "listening" || voiceState === "user_speaking"
                ? autoSendEnabled || conversationMode
                  ? "Listening — pause when done and I will send"
                  : "Listening — pause when done"
                : STATUS_LABELS[voiceState])}
            {isMuted ? " · muted" : ""}
          </span>

          {(voiceState === "processing" ||
            voiceState === "sending" ||
            voiceState === "assistant_speaking") && (
            <button
              type="button"
              onClick={() => {
                conversationModeRef.current = false;
                pendingVoiceReplyRef.current = false;
                exitConversation?.();
              }}
              className="ml-auto h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-[11px] font-black hover:bg-black/5"
              style={{ color: "#e3b341" }}
              aria-label="Stop voice conversation"
              data-testid="voice-conversation-stop"
            >
              Stop
            </button>
          )}

          {/* Cancel button — discards recording and exits the loop */}
          {(voiceState === "listening" || voiceState === "user_speaking") && (
            <button
              type="button"
              onClick={() => {
                conversationModeRef.current = false;
                pendingVoiceReplyRef.current = false;
                cancelRecording();
              }}
              className="ml-auto h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-[11px] font-bold hover:bg-black/5"
              style={{ color: conversationMode ? "#e3b341" : "var(--text-muted)" }}
              aria-label={conversationMode ? "Stop voice conversation" : "Cancel recording"}
              data-testid={conversationMode ? "voice-conversation-stop" : undefined}
            >
              {conversationMode ? "Stop" : "Cancel"}
            </button>
          )}

          {/* Stop button — finalizes transcript into composer */}
          {(voiceState === "listening" || voiceState === "user_speaking") && (
            <button
              type="button"
              onClick={stopVoice}
              className="h-7 shrink-0 whitespace-nowrap rounded-full bg-accent px-2.5 text-[11px] font-black text-on-accent"
              aria-label={autoSendEnabled ? "Stop and send recording" : "Stop recording"}
            >
              {autoSendEnabled ? "Stop & send" : "Stop"}
            </button>
          )}
        </div>
      )}

      {/* Error / permission denied status. For permission_denied and
          unsupported the errorMessage IS the full plain-language text
          (the canonical messages already open with the label's words),
          so render it alone instead of "label — label repeated…". The
          generic error state keeps label + message. */}
      {(voiceState === "permission_denied" || voiceState === "unsupported" || voiceState === "error") && (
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

/* ── TTS settings popover — separate from mic controls ─────────── */
function TtsPopover({
  ttsEnabled,
  toggleTts,
  stopSpeaking,
  isSpeaking,
  autoSendEnabled,
  toggleAutoSend,
  voiceName,
  availableVoices,
  selectVoice,
  onClose,
}: {
  ttsEnabled: boolean;
  toggleTts: () => void;
  stopSpeaking: () => void;
  isSpeaking: boolean;
  autoSendEnabled: boolean;
  toggleAutoSend: () => void;
  voiceName?: string | null;
  availableVoices?: SpeechSynthesisVoice[];
  selectVoice?: (name: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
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
      aria-label="Reply speech settings"
      className="fixed bottom-20 z-[10016] w-56 rounded-xl border shadow-2xl backdrop-blur-md studio-anim-dropdown"
      style={{
        right: "5rem",
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border-strong)",
      }}
      data-testid="tts-popover"
    >
      <div className="sticky top-0 px-3 py-2 text-[10px] font-black uppercase tracking-[0.18em] border-b" style={{ color: "var(--text-secondary)", borderBottom: "1px solid var(--studio-border)" }}>
        Reply Speech
      </div>
      <div className="p-2 space-y-1">
        {/* TTS on/off */}
        <button
          type="button"
          onClick={toggleTts}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[11px] font-bold transition hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
        >
          <span>Read replies aloud</span>
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: ttsEnabled ? "var(--color-accent)" : "rgba(255,255,255,0.2)" }}
          />
        </button>

        {/* Stop speaking (only while speaking) */}
        {isSpeaking && (
          <button
            type="button"
            onClick={stopSpeaking}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[11px] font-bold transition hover:bg-black/5"
            style={{ color: "#e3b341" }}
          >
            <Square size={12} className="pointer-events-none" />
            Stop speaking
          </button>
        )}

        <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border)" }} />

        {/* Auto-send toggle */}
        <button
          type="button"
          onClick={toggleAutoSend}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[11px] font-bold transition hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
        >
          <span>Auto-send voice</span>
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: autoSendEnabled ? "var(--color-accent)" : "rgba(255,255,255,0.2)" }}
          />
        </button>

        {/* Voice picker — choose by ear (Larry: "not the correct
            voice"). Tap a voice to hear a preview line in it; the
            pick persists. Best natural voice is first and is the
            automatic choice until he picks. */}
        {selectVoice && availableVoices && availableVoices.length > 1 && (
          <>
            <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border)" }} />
            <div
              className="px-2.5 pb-1 pt-1 text-[10px] font-black uppercase tracking-[0.14em]"
              style={{ color: "var(--text-secondary)" }}
            >
              LiTT voice — tap to hear
            </div>
            <div className="max-h-44 overflow-y-auto" data-testid="voice-picker">
              {availableVoices.map((voice) => {
                const selected =
                  voiceName === voice.name ||
                  (!voiceName && voice === availableVoices[0]);
                return (
                  <button
                    key={`${voice.name}-${voice.lang}`}
                    type="button"
                    onClick={() => selectVoice(voice.name)}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[11px] font-bold transition hover:bg-black/5"
                    style={{ color: "var(--text-primary)" }}
                    aria-pressed={selected}
                    data-testid="voice-picker-option"
                  >
                    <span className="min-w-0 truncate">
                      {voice.name.replace(/ - English.*$/, "")}
                      <span className="ml-1 font-semibold" style={{ color: "var(--text-muted)" }}>
                        {voiceGender(voice.name) === "man"
                          ? "Man"
                          : voiceGender(voice.name) === "woman"
                            ? "Woman"
                            : voice.lang.replace(/_/g, "-")}
                      </span>
                    </span>
                    <span
                      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: selected
                          ? "var(--color-accent)"
                          : "rgba(255,255,255,0.2)",
                      }}
                    />
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

