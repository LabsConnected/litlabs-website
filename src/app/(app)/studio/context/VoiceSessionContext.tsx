"use client";

/**
 * VoiceSessionContext — Studio chat voice on the browser's built-in speech.
 *
 * Larry's ruling (2026-12-11): chat voice is FREE browser speech, not the
 * paid cloud path. The old paid cloud voice path billed per minute and
 * needed always-on voice servers; it was removed from the codebase
 * entirely (Larry, 2026-12-20) — this file is the only voice system.
 *
 * - Input: Web Speech API recognition (see browser-voice.ts). Tap mic,
 *   talk, interim words show live; a short silence endpoint stops the
 *   mic cleanly when he is done. Auto-send then sends it, or the words
 *   land IN the composer for review when auto-send is off.
 *   Browsers without recognition get a plain unsupported message, never a
 *   silent dead button and never a surprise cloud fallback.
 * - Output: speechSynthesis. Typed turns speak only when spoken replies
 *   are on. Voice-in turns speak back unless the user explicitly turned
 *   spoken replies off — talking to LiTT must not get silent text back.
 *   Long replies are trimmed locally to speak their first sentences;
 *   full text stays on screen.
 * - Auto-send (autoSendEnabled) governs browser dictation too: on means
 *   silence-stop sends the finalized words; off means review in composer.
 * - State machine: idle → requesting_permission → listening → processing
 *   → idle (dictation) / assistant_speaking → idle (spoken replies).
 *
 * Provider hierarchy (mounted in StudioOS.tsx):
 *   <VoiceSessionProvider>  ← this file
 *     <StudioShell>         ← tool switching happens here, voice persists
 *
 * @see src/features/voice/lib/browser-voice.ts
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { sanitizeSpeech } from "@/features/voice/lib/sanitizeSpeech";
import { SPOKEN_DIRECT_MAX_CHARS } from "@/features/voice/lib/spokenSummary";
import {
  chunkForSpeech,
  classifyRecognitionError,
  getSpeechRecognitionCtor,
  isBrowserVoiceOutputSupported,
  isBrowserVoiceSupported,
  SPOKEN_REPLIES_UNSUPPORTED_NOTE,
  listPickableVoices,
  loadBrowserVoices,
  pickBrowserVoice,
  spokenForm,
  voicePitchFor,
  voiceRateFor,
  VOICE_CHOICE_PREF_KEY,
  isBannedVoice,
  storedVoicePreset,
  type BrowserSpeechRecognition,
} from "@/features/voice/lib/browser-voice";
import { speakVoicePreset, speechChunkBudgetMs, stopEdgeVoice } from "@/features/voice/lib/edge-voice-client";
import { useVoiceStore } from "@/features/voice/store/useVoiceStore";
import { setVoiceSessionLiveForCancelGuard } from "../lib/voice-cancel-guard";
import { createInitialTimingMetrics, computeLatencies, type VoiceTimingMetrics } from "@/features/voice/types";
import { isIncompleteUtterance, normalizeTranscriptForDedup } from "@/features/voice/lib/turn-detection";
import { VOICE_GATE_CONFIG } from "@/features/voice/lib/voice-gate-config";
import { readAutoSendEnabled, readTtsEnabled } from "@/features/voice/lib/voice-prefs";
import {
  isInsecureVoiceOrigin,
  VOICE_FAILURE_MESSAGES,
} from "@/features/voice/lib/voice-failure";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VoiceState =
  | "idle"
  | "requesting_permission"
  | "connecting"
  | "listening"
  | "user_speaking"
  | "processing"
  | "transcript_ready"
  | "sending"
  | "assistant_speaking"
  | "muted"
  | "permission_denied"
  | "unsupported"
  | "error";

export type VoiceOutputState = "idle" | "connecting" | "speaking" | "error";

export type VoiceInputState =
  | "idle"
  | "requesting_permission"
  | "connecting"
  | "listening"
  | "error";

export type MicrophoneStartSource =
  | "composer_mic_click"
  | "floating_voice_button"
  | "mount_effect"
  | "tts_started"
  | "tts_finished"
  | "session_connected"
  | "store_hydration"
  | "unknown";

export interface VoiceDiagnostics {
  provider: string;
  transportConnected: boolean;
  micActive: boolean;
  voicePhase: VoiceState;
  inputState: VoiceInputState;
  outputState: VoiceOutputState;
  lastTranscript: string | null;
  lastError: string | null;
  turnNumber: number;
  /** Last transcript disposition (or "accepted"). */
  lastRejectionReason: string | null;
  /** Last disposition explanation. */
  lastRejectionExplanation: string | null;
  /** Active MediaStream track count. */
  activeStreamCount: number;
  /** Current session generation (increments on each startListening). */
  sessionGeneration: number;
}

export interface VoiceSessionCtx {
  voiceState: VoiceState;
  voiceOutputState: VoiceOutputState;
  voiceInputState: VoiceInputState;
  voiceTransportConnected: boolean;
  /** Live interim transcript (updates as user speaks). */
  transcript: string;
  /** Finalized transcript pending user review (editable draft). */
  pendingTranscript: string | null;
  micLevel: number;
  errorMessage: string | null;
  isMuted: boolean;
  selectedDeviceId: string | null;
  availableDevices: MediaDeviceInfo[];
  voiceMode: "live" | "recording" | null;
  timing: VoiceTimingMetrics;
  latencies: ReturnType<typeof computeLatencies>;
  ttsEnabled: boolean;
  /**
   * Browser voice availability: true when this browser ships speech
   * recognition and/or speech synthesis. Studio chat voice is free
   * browser speech (Larry, 2026-12-11) — no server probe, no cloud
   * provider. Truthful UI state keys off this, not optimism.
   */
  voiceAvailable: boolean;
  /** Auto-send finalized transcript (default: VOICE_GATE_CONFIG.ptt.autoSendDefault). */
  autoSendEnabled: boolean;
  diagnostics: VoiceDiagnostics;
  startVoice: (options?: { conversation?: boolean }) => void;
  /** Continuous conversation loop (Larry, 2026-12-11): tap mic once,
   *  talk, silence sends, LiTT speaks back, mic reopens by itself. */
  conversationMode?: boolean;
  /** Plain visible mic status: hearing you / words so far / stopped because X. */
  micStatus?: string | null;
  exitConversation?: () => void;
  resumeConversation?: () => void;
  pauseConversation?: (status: string) => void;
  stopVoice: () => void;
  toggleMute: () => void;
  interrupt: () => void;
  speakText: (text: string, options?: { voiceTurn?: boolean; userInitiated?: boolean }) => Promise<void>;
  stopSpeaking: () => void;
  selectDevice: (deviceId: string) => void;
  /**
   * Register the turn handler. The handler MAY return a promise: the
   * session then releases the "sending" state when that promise settles
   * (resolve or reject), independent of the TTS chain (B-02). Handlers
   * returning void keep the legacy behavior (exit via speakText).
   */
  setOnTurn: (handler: (text: string) => void | Promise<void>) => void;
  toggleTts: () => void;
  toggleAutoSend: () => void;
  /** Submit the pending transcript (explicit Send button). */
  submitTranscript: () => void;
  /** Cancel the current recording / clear pending transcript. */
  cancelRecording: () => void;
  /** Clear the pending transcript without sending. */
  clearPendingTranscript: () => void;
  /** Edit the pending transcript. */
  setPendingTranscript: (text: string) => void;
  /** Set the callback that receives finalized transcripts directly into the composer. */
  setOnTranscriptComplete: (handler: ((text: string) => void) | null) => void;
  /** Recording elapsed time in seconds (updates every second while recording). */
  recordingSeconds: number;
  /** Persisted spoken-reply voice name (Larry's pick), null = auto-best. */
  voiceName?: string | null;
  /** Pickable built-in voices, best first, for the composer picker. */
  availableVoices?: SpeechSynthesisVoice[];
  /** Choose + persist a voice by name and speak a short preview. */
  selectVoice?: (name: string) => void;
  /** Clear any raw browser-voice pick so the named preset is authoritative. */
  clearVoiceSelection?: () => void;
}

// ---------------------------------------------------------------------------
// Singleton stream guard — survives provider remounts
// ---------------------------------------------------------------------------

let activeStream: MediaStream | null = null;

// ---------------------------------------------------------------------------
// Context default
// ---------------------------------------------------------------------------

const noop = () => {};

const defaultDiagnostics: VoiceDiagnostics = {
  provider: "browser",
  transportConnected: false,
  micActive: false,
  voicePhase: "idle",
  inputState: "idle",
  outputState: "idle",
  lastTranscript: null,
  lastError: null,
  turnNumber: 0,
  lastRejectionReason: null,
  lastRejectionExplanation: null,
  activeStreamCount: 0,
  sessionGeneration: 0,
};

const defaultCtx: VoiceSessionCtx = {
  voiceState: "idle",
  voiceOutputState: "idle",
  voiceInputState: "idle",
  voiceTransportConnected: false,
  transcript: "",
  pendingTranscript: null,
  micLevel: 0,
  errorMessage: null,
  isMuted: false,
  selectedDeviceId: null,
  availableDevices: [],
  voiceMode: null,
  timing: createInitialTimingMetrics(),
  latencies: computeLatencies(createInitialTimingMetrics()),
  ttsEnabled: false,
  voiceAvailable: false,
  autoSendEnabled: VOICE_GATE_CONFIG.ptt.autoSendDefault,
  diagnostics: defaultDiagnostics,
  startVoice: noop,
  conversationMode: false,
  micStatus: null,
  exitConversation: noop,
  resumeConversation: noop,
  pauseConversation: noop,
  stopVoice: noop,
  toggleMute: noop,
  interrupt: noop,
  speakText: noop as unknown as VoiceSessionCtx["speakText"],
  stopSpeaking: noop,
  selectDevice: noop,
  setOnTurn: noop,
  toggleTts: noop,
  toggleAutoSend: noop,
  submitTranscript: noop,
  cancelRecording: noop,
  clearPendingTranscript: noop,
  setPendingTranscript: noop,
  setOnTranscriptComplete: noop as unknown as (handler: ((text: string) => void) | null) => void,
  recordingSeconds: 0,
};

export const VoiceSessionContext = createContext<VoiceSessionCtx>(defaultCtx);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

const DEVICE_STORAGE_KEY = "litt:voice:deviceId";
const TTS_PREF_KEY = "litt:voice:ttsEnabled";
const AUTO_SEND_PREF_KEY = "litt:voice:autoSendEnabled";

// Transcript-aware turn-taking (Larry, 2026-12-19): a finalized fragment
// that reads unfinished ("who made the", "…bigger and") is NOT a turn.
// In conversation mode the session accumulates fragments across the
// recognizer's own endpoints (Android ends a session per utterance) and
// delivers ONE merged turn. The caps below bound every false positive:
// after this many continuation restarts — or this much elapsed turn
// time — whatever exists is delivered as-is, and Larry's explicit Stop
// always flushes immediately. See lib/turn-detection.ts for why the
// LiveKit/Pipecat detectors do not fit this architecture.
const TURN_SILENCE_STOP_MS = 2_200;
const TURN_SILENCE_STOP_INCOMPLETE_MS = 4_000;
const TURN_FRAGMENT_MAX_RESTARTS = 4;
const TURN_FRAGMENT_MAX_MS = 30_000;
/** Same words delivered again inside this window = the same turn. */
const DELIVERY_DEDUP_WINDOW_MS = 3_000;

// Speech lifecycle backstops (voice audit 1.8, 2026-12-20): a spoken
// reply whose end event never arrives — the known Android Chrome
// "onend never fires" case, a stalled Edge fetch/play — must not
// wedge the session on "assistant_speaking" forever. The watchdog is
// a backstop, not the normal path, and it is armed PER CHUNK with
// that chunk's own budget (edge-voice-client's speechChunkBudgetMs:
// the fetch bound plus the playback allowance for the chunk's
// length). The previous design ran ONE timer for the whole reply,
// sized from character count alone; every chunk's Edge fetch
// latency is real elapsed time that math never counted, so on a
// multi-chunk reply the timer could fire during healthy playback
// and cut the speech off mid-reply (Dec 21 voice-cutoff lane).
// Recovery is finishing the turn, never an unbounded retry.

/** Conversation silence bounds (Larry, 2026-12-21): the loop used
 *  to pause the conversation on the third consecutive silent
 *  recognizer session. Android ends a no-speech session in a few
 *  seconds, so three sessions could burn in well under half a
 *  minute — the conversation "paused itself" before he had a fair
 *  chance to speak. The pause now requires BOTH the turn bound and
 *  this much wall-clock silence, with a hard turn ceiling so a
 *  fast-cycling recognizer still settles eventually. Resuming
 *  stays one tap: the panel's button restarts conversation mode. */
const CONVERSATION_SILENT_MIN_MS = 45_000;
const CONVERSATION_SILENT_MAX_TURNS = 8;
/** After stop(), a recognizer that never fires onend gets one manual
 *  onend after this long (audit 1.5c) — the delivered-once guard in
 *  onend makes the late real event a no-op. */
const RECOGNITION_END_WATCHDOG_MS = 3_000;

export function VoiceSessionProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  // --- State ---
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [voiceOutputState, setVoiceOutputState] = useState<VoiceOutputState>("idle");
  const [voiceInputState, setVoiceInputState] = useState<VoiceInputState>("idle");
  // Browser voice has no server transport to connect, so this stays false;
  // the field remains in the context contract for existing consumers.
  const voiceTransportConnected = false;
  const [transcript, setTranscript] = useState("");
  const [micLevel, setMicLevel] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(
    () => {
      if (typeof window === "undefined") return null;
      return localStorage.getItem(DEVICE_STORAGE_KEY);
    },
  );
  const [availableDevices, setAvailableDevices] = useState<MediaDeviceInfo[]>([]);
  const [voiceMode, setVoiceMode] = useState<"live" | "recording" | null>(null);
  // Spoken replies default OFF (no surprise audio); a stored pref wins.
  // Read through the SAME helper Settings uses so they cannot disagree.
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(() =>
    readTtsEnabled(),
  );
  // B-01: read through the SAME helper voice-prefs/Settings use — a
  // stored pref wins; when nothing is stored the config default applies.
  // The previous initializer (`getItem(...) === "1"`) hard-coded unset →
  // OFF in the live session while Settings showed ON (the #880 semantics
  // #882 silently reverted).
  const [autoSendEnabled, setAutoSendEnabled] = useState<boolean>(() =>
    readAutoSendEnabled(),
  );
  const [voiceAvailable] = useState<boolean>(() => isBrowserVoiceSupported());
  // Spoken-reply voice: Larry's persisted pick by name, else auto-best
  // natural en-US (never the arbitrary browser default).
  const [voiceName, setVoiceName] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try { return localStorage.getItem(VOICE_CHOICE_PREF_KEY); } catch { return null; }
  });
  const voiceNameRef = useRef(voiceName);
  useEffect(() => { voiceNameRef.current = voiceName; }, [voiceName]);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    let live = true;
    void loadBrowserVoices(2000).then((voices) => {
      if (live) setAvailableVoices(listPickableVoices(voices));
    });
    const onChanged = () => {
      if (typeof window !== "undefined" && window.speechSynthesis) {
        setAvailableVoices(listPickableVoices(window.speechSynthesis.getVoices()));
      }
    };
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.addEventListener?.("voiceschanged", onChanged);
    }
    return () => {
      live = false;
      if (typeof window !== "undefined" && window.speechSynthesis) {
        window.speechSynthesis.removeEventListener?.("voiceschanged", onChanged);
      }
    };
  }, []);
  const clearVoiceSelection = useCallback(() => {
    setVoiceName(null);
    voiceNameRef.current = null;
    try { localStorage.removeItem(VOICE_CHOICE_PREF_KEY); } catch {}
  }, []);
  const selectVoice = useCallback((name: string) => {
    if (isBannedVoice(name)) return;
    setVoiceName(name);
    voiceNameRef.current = name;
    try { localStorage.setItem(VOICE_CHOICE_PREF_KEY, name); } catch {}
    // Preview by ear: one short line in the chosen voice.
    if (typeof window !== "undefined" && window.speechSynthesis) {
      void loadBrowserVoices().then((voices) => {
        const voice = pickBrowserVoice(voices, null, name);
        if (!voice || voice.name !== name) return;
        stopEdgeVoice();
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(
          "Hey Larry, this is LiTT. This is how I will sound.",
        );
        utterance.voice = voice;
        utterance.lang = voice.lang;
        utterance.rate = 1;
        utterance.pitch = 1;
        window.speechSynthesis.speak(utterance);
      });
    }
  }, []);
  const [diagnostics, setDiagnostics] = useState<VoiceDiagnostics>(defaultDiagnostics);
  const [pendingTranscript, setPendingTranscriptState] = useState<string | null>(null);
  const [conversationMode, setConversationMode] = useState(false);
  const [micStatus, setMicStatus] = useState<string | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const voiceStore = useVoiceStore();
  const setTiming = voiceStore.setTiming;

  // --- Refs ---
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const activeRef = useRef(false);
  const voiceStateRef = useRef<VoiceState>("idle");
  const voiceInputStateRef = useRef<VoiceInputState>("idle");
  const voiceOutputStateRef = useRef<VoiceOutputState>("idle");
  const onTurnRef = useRef<(text: string) => void | Promise<void>>(noop);
  const submittedTranscriptRef = useRef("");
  const sessionGenerationRef = useRef(0);
  const micStartInProgressRef = useRef(false);
  const micActiveRef = useRef(false);
  const ttsEnabledRef = useRef(ttsEnabled);
  const autoSendEnabledRef = useRef(autoSendEnabled);
  const turnNumberRef = useRef(0);
  const pendingTranscriptRef = useRef<string | null>(null);
  /** Callback that writes finalized transcripts directly into the composer. */
  const onTranscriptCompleteRef = useRef<((text: string) => void) | null>(null);
  /** Recording timer interval. */
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Live browser speech-recognition session (free dictation path). */
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  /** Accumulated final transcript for the live dictation session. */
  const dictationFinalRef = useRef("");
  /** True when the user cancelled dictation — onend discards silently. */
  const dictationCancelledRef = useRef(false);
  /** Silence endpoint: done talking stops recognition without another tap. */
  const dictationSilenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conversationModeRef = useRef(false);
  /**
   * True when pauseConversation suspended a LIVE conversation (an
   * approval pause) rather than the user ending it (voice round 2,
   * Dec 21). pauseConversation clears conversationModeRef, which
   * made resumeConversation a permanent no-op after any approval
   * pause — the loop could never restart when the gated run settled.
   * This flag is what lets resumeConversation restore the loop after
   * a pause; exitConversation / cancelRecording clear it, so a
   * conversation the user deliberately ended stays ended.
   */
  const conversationPausedRef = useRef(false);
  const dictationInterimRef = useRef("");
  const dictationErrorRef = useRef<string | null>(null);
  /**
   * Turn accumulation (2026-12-19): fragments of ONE conversation turn
   * held across recognizer sessions while the words still read
   * unfinished. Cleared on delivery, on cancel/exit, and when the
   * restart/time caps force a flush.
   */
  const turnFragmentsRef = useRef("");
  const turnRestartsRef = useRef(0);
  const turnStartedAtRef = useRef<number | null>(null);
  /** True once THIS recognition session's onend has run its delivery —
   *  the silence-stop catch invokes onend manually, and the browser
   *  may still fire the real one; the second run must be a no-op. */
  const sessionEndedRef = useRef(false);
  /** True when the user tapped Stop — onend flushes whatever exists,
   *  even a fragment that still reads unfinished. */
  const dictationFlushRef = useRef(false);
  /** Last delivered turn (normalized) + when — the delivery dedup guard
   *  so one spoken turn can never be delivered twice. */
  const lastDeliveryRef = useRef<{ text: string; at: number } | null>(null);
  /**
   * Consecutive silent turns inside a voice conversation (2026-12-18).
   * The loop reopening to silence used to end the conversation AND
   * raise the red "didn't hear anything — check your microphone"
   * lecture. Now a silent turn quietly retries listening (bounded);
   * only after the bound does the conversation pause — with a soft
   * status line, never an error. Reset whenever words are heard.
   */
  const conversationSilentTurnsRef = useRef(0);
  /** When the current run of silent conversation turns began. The
   *  pause bound is wall-clock as well as a turn count (see
   *  CONVERSATION_SILENT_MIN_MS): Android's short no-speech sessions
   *  must not add up to a "fair chance" in a few seconds. */
  const conversationSilentSinceRef = useRef<number | null>(null);
  /** startVoice, reachable from the recognition onend closure defined
   *  before it. */
  const startVoiceRef = useRef<(options?: { conversation?: boolean }) => Promise<void>>(
    async () => {},
  );
  const speechCancelledRef = useRef(false);
  /** Mute truth readable inside the recognition closures (audit 5.6):
   *  the React state cannot be consulted there, and a muted session
   *  must be able to prove no result reached a send path. */
  const isMutedRef = useRef(false);
  /** The live recognition session was aborted BY the mute toggle:
   *  its onend discards the session's words instead of delivering
   *  them — and unlike a cancel, it does NOT end the conversation. */
  const dictationMutedRef = useRef(false);
  /**
   * Speech ownership token (audit 1.8): every speakText run and every
   * deliberate stop increments it. Utterance handlers, the preset
   * chunk loop, and finishSpeaking all check it, so events belonging
   * to a superseded or stopped reply are no-ops instead of running
   * against state a newer reply owns — the cross-turn race where the
   * cancel() opening a new reply killed the new reply's own loop.
   */
  const speechGenerationRef = useRef(0);
  /** The armed speech watchdog timer, or null. */
  const speechWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setConversation = useCallback((next: boolean) => {
    conversationModeRef.current = next;
    setConversationMode(next);
    // Voice cancel guard mirror (round 3): every conversation-mode
    // transition funnels through here, so this is the one place the
    // conversation hook's guard learns whether a voice session is
    // live. An approval pause still counts as live — pauseConversation
    // sets conversationPausedRef BEFORE calling setConversation(false),
    // while exitConversation / cancelRecording clear it first — so the
    // paused run stays protected and a deliberately ended session does
    // not.
    setVoiceSessionLiveForCancelGuard(next || conversationPausedRef.current);
  }, []);
  const clearDictationSilenceTimer = useCallback(() => {
    if (dictationSilenceTimerRef.current) {
      clearTimeout(dictationSilenceTimerRef.current);
      dictationSilenceTimerRef.current = null;
    }
  }, []);

  const clearSpeechWatchdog = useCallback(() => {
    if (speechWatchdogRef.current) {
      clearTimeout(speechWatchdogRef.current);
      speechWatchdogRef.current = null;
    }
  }, []);

  /**
   * Claim the delivery of a turn's text. Returns false when the same
   * normalized words were already delivered inside the dedup window —
   * whichever run asks second is the duplicate and must not deliver
   * again.
   */
  const claimDelivery = useCallback((text: string): boolean => {
    const normalized = normalizeTranscriptForDedup(text);
    if (!normalized) return false;
    const now = Date.now();
    const last = lastDeliveryRef.current;
    if (last && last.text === normalized && now - last.at < DELIVERY_DEDUP_WINDOW_MS) {
      return false;
    }
    lastDeliveryRef.current = { text: normalized, at: now };
    return true;
  }, []);

  /** Drop any accumulated turn fragments (delivery done, or discarded). */
  const resetTurnAccumulation = useCallback(() => {
    turnFragmentsRef.current = "";
    turnRestartsRef.current = 0;
    turnStartedAtRef.current = null;
  }, []);

  // Keep pref refs in sync
  useEffect(() => { ttsEnabledRef.current = ttsEnabled; }, [ttsEnabled]);
  useEffect(() => { autoSendEnabledRef.current = autoSendEnabled; }, [autoSendEnabled]);
  useEffect(() => { pendingTranscriptRef.current = pendingTranscript; }, [pendingTranscript]);

  // Update diagnostics helper — shallow-compares the patch to avoid
  // infinite setState loops when the effect deps trigger but values
  // haven't actually changed.
  const updateDiagnostics = useCallback((patch: Partial<VoiceDiagnostics>) => {
    setDiagnostics((prev) => {
      let changed = false;
      for (const key in patch) {
        if (prev[key as keyof VoiceDiagnostics] !== patch[key as keyof VoiceDiagnostics]) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return { ...prev, ...patch };
    });
  }, []);

  // ---------------------------------------------------------------------------
  // dispatchTurn — invoke the registered turn handler for a transcript.
  //
  // B-02: the "sending" state's only exit used to run through speakText,
  // which early-returns when TTS is disabled — and a failed send was
  // swallowed by the composer — so the mic wedged as a disabled spinner
  // until reload. Now: when the handler returns a promise, the session
  // releases "sending" as soon as it settles (resolve OR reject),
  // independent of TTS; a rejection also surfaces an error. Handlers
  // returning void keep the legacy exit (via the speakText chain).
  // ---------------------------------------------------------------------------
  const dispatchTurn = useCallback((text: string) => {
    const finishSending = (failed: boolean) => {
      if (failed) {
        setErrorMessage(
          "That message couldn't be sent. Check your connection and try again.",
        );
        updateDiagnostics({ lastError: "turn_handler_failed" });
      }
      if (voiceStateRef.current === "sending") {
        setVoiceState("idle");
        voiceStateRef.current = "idle";
      }
    };
    try {
      const result = onTurnRef.current(text) as unknown;
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        (result as Promise<void>).then(
          () => finishSending(false),
          () => finishSending(true),
        );
      }
    } catch {
      finishSending(true);
    }
  }, [updateDiagnostics]);

  // Keep voiceStateRef in sync
  useEffect(() => { voiceStateRef.current = voiceState; }, [voiceState]);
  useEffect(() => { voiceInputStateRef.current = voiceInputState; }, [voiceInputState]);
  useEffect(() => { voiceOutputStateRef.current = voiceOutputState; }, [voiceOutputState]);

  // Sync diagnostics from state
  useEffect(() => {
    updateDiagnostics({
      micActive: micActiveRef.current,
      voicePhase: voiceState,
      inputState: voiceInputState,
      outputState: voiceOutputState,
      sessionGeneration: sessionGenerationRef.current,
      activeStreamCount: streamRef.current?.getTracks().length ?? 0,
    });
  }, [voiceState, voiceInputState, voiceOutputState, updateDiagnostics]);

  // ---------------------------------------------------------------------------
  // cleanup — fully idempotent
  // ---------------------------------------------------------------------------

  const cleanup = useCallback(() => {
    activeStream?.getTracks().forEach((t) => t.stop());
    activeStream = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
  }, []);

  // ---------------------------------------------------------------------------
  // Device enumeration
  // ---------------------------------------------------------------------------

  const enumerateDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === "audioinput");
      setAvailableDevices(inputs);
    } catch {
      // permissions not yet granted
    }
  }, []);

  useEffect(() => {
    if (!navigator.mediaDevices) return;
    const run = () => { void enumerateDevices(); };
    run();
    navigator.mediaDevices.addEventListener("devicechange", run);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", run);
    };
  }, [enumerateDevices]);

  // ---------------------------------------------------------------------------
  // requestMicrophoneStart — the SINGLE guarded entry point for mic activation
  // ---------------------------------------------------------------------------

  const logMicStart = useCallback(
    (source: MicrophoneStartSource, accepted: boolean, reason?: string) => {
      console.debug("[Voice]", { event: "microphone_start_requested", source, accepted, reason });
    },
    [],
  );

  const requestMicrophoneStart = useCallback(
    async (args: {
      source: MicrophoneStartSource;
      trustedUserGesture?: boolean;
      conversation?: boolean;
    }): Promise<void> => {
      const { source, trustedUserGesture = false, conversation = false } = args;

      if (micActiveRef.current) {
        logMicStart(source, false, "already_active");
        return;
      }
      if (micStartInProgressRef.current) {
        logMicStart(source, false, "start_in_progress");
        return;
      }
      // The mic never opens over LiTT's own voice (audit 1.8): a
      // recognizer starting mid-reply both chops the reply on Android
      // and hears it as input. Speech owns the floor until its end
      // event (or the speech watchdog) releases it; every legitimate
      // reopen path — finishSpeaking, interrupt — clears the output
      // state BEFORE asking for the mic, so this guard only stops
      // the overlap, never the loop.
      if (voiceOutputStateRef.current === "speaking") {
        logMicStart(source, false, "speech_playing");
        return;
      }

      const isExplicitGesture =
        trustedUserGesture &&
        (source === "composer_mic_click" || source === "floating_voice_button");
      // Hands-free mode removed — only explicit user gestures start the mic
      if (!isExplicitGesture) {
        logMicStart(source, false, "rejected_source");
        return;
      }

      logMicStart(source, true);

      micStartInProgressRef.current = true;
      const current = voiceStateRef.current;
      if (current === "transcript_ready") {
        // The composer still wires this button to startVoice while a
        // transcript waits. Swallowing the tap made the mic look dead on
        // mobile — say why recording did not restart instead.
        setConversation(false);
        setMicStatus("Stopped — a transcript is waiting in the box.");
        setErrorMessage(
          "You have a transcript waiting — send it or clear it, then tap the mic to record again.",
        );
        micStartInProgressRef.current = false;
        return;
      }
      if (
        current !== "idle" &&
        current !== "error" &&
        current !== "permission_denied" &&
        current !== "unsupported"
      ) {
        micStartInProgressRef.current = false;
        return;
      }

      setVoiceState("requesting_permission");
      voiceStateRef.current = "requesting_permission";
      setVoiceInputState("requesting_permission");
      voiceInputStateRef.current = "requesting_permission";
      setConversation(conversation);
      setMicStatus("Starting microphone — allow access if Chrome asks…");
      setErrorMessage(null);
      setTranscript("");
      setIsMuted(false);
      isMutedRef.current = false;
      submittedTranscriptRef.current = "";
      setTiming({ recordingStartedAt: Date.now() });
      updateDiagnostics({ lastError: null });

      activeRef.current = false;
      sessionGenerationRef.current += 1;
      const generation = sessionGenerationRef.current;
      cleanup();

      // Free browser dictation (Larry, 2026-12-11): recognition runs in
      // the browser — no voice server, no per-minute cloud bill. A
      // browser without recognition gets a plain message, never a silent
      // dead button and never a surprise cloud fallback.
      // Insecure origin (plain-HTTP tailnet address): Chrome blocks
      // the microphone outright and reports it as "not-allowed" — the
      // same code as a site-settings block. Check FIRST so Larry gets
      // the secure-address remedy, never site-settings steps that
      // cannot help on an http page (his 2026-12-11 21:20 paste).
      if (isInsecureVoiceOrigin()) {
        const msg = VOICE_FAILURE_MESSAGES.insecure_origin;
        setConversation(false);
        setMicStatus(msg);
        setVoiceState("permission_denied");
        voiceStateRef.current = "permission_denied";
        setVoiceInputState("error");
        voiceInputStateRef.current = "error";
        setErrorMessage(msg);
        updateDiagnostics({ lastError: msg, provider: "browser" });
        micStartInProgressRef.current = false;
        return;
      }
      const RecognitionCtor = getSpeechRecognitionCtor();
      if (!RecognitionCtor) {
        const msg =
          "Voice input isn't supported in this browser. Try Chrome or Edge, or type your message instead.";
        setConversation(false);
        setMicStatus(msg);
        setVoiceState("unsupported");
        voiceStateRef.current = "unsupported";
        setVoiceInputState("error");
        voiceInputStateRef.current = "error";
        setErrorMessage(msg);
        updateDiagnostics({ lastError: msg, provider: "browser" });
        micStartInProgressRef.current = false;
        return;
      }

      try {
        const recognition = new RecognitionCtor();
        // Android Chrome's continuous mode is unreliable (it ends and
        // restarts the engine mid-turn and can swallow the final
        // result); one utterance per recognition session is the
        // dependable shape there, and the conversation loop reopens
        // the mic for the next turn. Desktop keeps continuous so a
        // mid-sentence pause does not cut him off.
        recognition.continuous =
          typeof navigator === "undefined" ||
          !/Android/i.test(navigator.userAgent ?? "");
        recognition.interimResults = true;
        recognition.lang = "en-US";
        recognition.maxAlternatives = 1;
        dictationFinalRef.current = "";
        dictationInterimRef.current = "";
        dictationErrorRef.current = null;
        dictationCancelledRef.current = false;
        dictationMutedRef.current = false;
        recognitionRef.current = recognition;
        const scheduleSilenceStop = (delayMs: number) => {
          clearDictationSilenceTimer();
          dictationSilenceTimerRef.current = setTimeout(() => {
            if (generation !== sessionGenerationRef.current) return;
            if (recognitionRef.current !== recognition) return;
            micActiveRef.current = false;
            setVoiceInputState("idle");
            voiceInputStateRef.current = "idle";
            setMicLevel(0);
            setMicStatus(
              dictationFinalRef.current.trim() || dictationInterimRef.current.trim()
                ? "Stopped listening — sending what you said…"
                : "Stopped — I did not hear anything.",
            );
            setVoiceState("processing");
            voiceStateRef.current = "processing";
            updateDiagnostics({ micActive: false });
            try {
              recognition.stop();
            } catch {
              recognition.onend?.();
            }
            // Backstop (audit 1.5c): a recognizer whose stop()
            // succeeded but whose onend never fires would sit in
            // "processing" forever. Invoke onend manually after a
            // bounded wait; the delivered-once guard inside onend
            // makes the late real event a no-op.
            setTimeout(() => {
              if (generation !== sessionGenerationRef.current) return;
              if (recognitionRef.current !== recognition) return;
              if (sessionEndedRef.current) return;
              recognition.onend?.();
            }, RECOGNITION_END_WATCHDOG_MS);
          }, delayMs);
        };
        // If he taps and says nothing, do not leave a live mic hanging.
        scheduleSilenceStop(10_000);

        recognition.onstart = () => {
          if (generation !== sessionGenerationRef.current) return;
          setMicStatus("Talk now. Pause when done and I will send.");
          setVoiceState("listening");
          voiceStateRef.current = "listening";
          setVoiceInputState("listening");
          voiceInputStateRef.current = "listening";
        };
        recognition.onaudiostart = () => {
          if (generation !== sessionGenerationRef.current) return;
          setMicStatus("Microphone is on — listening…");
        };
        recognition.onspeechstart = () => {
          if (generation !== sessionGenerationRef.current) return;
          setMicStatus("Hearing you…");
        };
        recognition.onresult = (event) => {
          if (generation !== sessionGenerationRef.current) return;
          // Muted means the words do not exist (audit 5.6): a result
          // that was already in flight when the recognizer was
          // aborted for mute is dropped here, before it can be
          // accumulated, shown, or delivered by any later path.
          if (isMutedRef.current) return;
          let interim = "";
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            const text = result[0]?.transcript ?? "";
            if (result.isFinal) {
              dictationFinalRef.current =
                `${dictationFinalRef.current} ${text}`.trim();
            } else {
              interim += text;
            }
          }
          dictationInterimRef.current = interim.trim();
          // Live words in the composer placeholder while speaking —
          // prefixed with any fragments already accumulated for this
          // turn, so what he sees is the whole turn, not just this
          // recognizer session's slice of it.
          const sessionWords = `${dictationFinalRef.current} ${interim}`.trim();
          const heardSoFar = turnFragmentsRef.current
            ? `${turnFragmentsRef.current} ${sessionWords}`.trim()
            : sessionWords;
          setTranscript(heardSoFar);
          if (heardSoFar) {
            // Words are landing — any stale "didn't hear anything"
            // banner from a previous attempt is now false. Clear it
            // the moment speech is heard, not on the next mic start.
            setErrorMessage(null);
            conversationSilentTurnsRef.current = 0;
            conversationSilentSinceRef.current = null;
            setMicStatus(`Hearing you: “${heardSoFar.slice(-90)}”`);
          }
          if (interim && voiceStateRef.current === "listening") {
            setVoiceState("user_speaking");
            voiceStateRef.current = "user_speaking";
          }
          // Endpointing: every heard word resets the silence clock.
          // About two seconds after he stops talking, recognition stops
          // itself and onend delivers/sends the finalized words. When
          // the words so far read UNFINISHED (trailing "and", "who made
          // the"), the clock runs longer — a mid-sentence pause to
          // think must not end the turn (Larry, 2026-12-19).
          if (dictationFinalRef.current.trim() || interim.trim()) {
            scheduleSilenceStop(
              isIncompleteUtterance(heardSoFar)
                ? TURN_SILENCE_STOP_INCOMPLETE_MS
                : TURN_SILENCE_STOP_MS,
            );
          }
        };

        recognition.onerror = (event) => {
          if (generation !== sessionGenerationRef.current) return;
          clearDictationSilenceTimer();
          dictationErrorRef.current = event.error;
          const kind = classifyRecognitionError(event.error);
          if (kind === "aborted" && dictationCancelledRef.current) {
            setMicStatus("Stopped — microphone off.");
            return;
          }
          if (kind === "no_speech" || kind === "aborted") {
            // onend delivers any words already heard (final or interim);
            // with none, it shows this stopped-because reason plainly.
            setMicStatus(
              kind === "no_speech"
                ? "Stopped — I did not hear anything."
                : "Stopped — the microphone cut out before I heard you.",
            );
            return;
          }
          dictationCancelledRef.current = true;
          setConversation(false);
          micActiveRef.current = false;
          activeRef.current = false;
          recognitionRef.current = null;
          setMicLevel(0);
          const msg =
            kind === "permission_denied"
              ? isInsecureVoiceOrigin()
                ? VOICE_FAILURE_MESSAGES.insecure_origin
                : VOICE_FAILURE_MESSAGES.permission_denied
              : kind === "network"
                ? "Voice input needs a connection and it dropped — check your connection, then tap the mic and try again."
                : kind === "audio_capture"
                  ? "The microphone could not capture sound — check it is not muted or being used by another app, then tap the mic and try again."
                  : kind === "language_not_supported"
                    ? "Voice input does not support this language in this browser — type your message instead."
                    : `Voice input stopped (${event.error}) — tap the mic and try again, or type your message instead.`;
          setMicStatus(msg);
          setVoiceState(kind === "permission_denied" ? "permission_denied" : "error");
          voiceStateRef.current = kind === "permission_denied" ? "permission_denied" : "error";
          setVoiceInputState("error");
          voiceInputStateRef.current = "error";
          setErrorMessage(msg);
          updateDiagnostics({ lastError: msg, micActive: false });
        };

        recognition.onend = () => {
          if (generation !== sessionGenerationRef.current) return;
          // Delivered-once (2026-12-19): the silence-stop catch invokes
          // onend manually when stop() throws, and the browser may
          // still fire the real onend afterwards — the same words ran
          // through delivery twice and showed up as two messages.
          // The first run owns the session; later runs are no-ops.
          if (sessionEndedRef.current) return;
          sessionEndedRef.current = true;
          clearDictationSilenceTimer();
          recognitionRef.current = null;
          micActiveRef.current = false;
          activeRef.current = false;
          setMicLevel(0);
          setVoiceInputState("idle");
          voiceInputStateRef.current = "idle";
          // Android Chrome often ends with only an interim result and
          // no final — discarding it made real speech vanish. The
          // words he saw on screen are the words that send.
          let finalText = (
            dictationFinalRef.current.trim() || dictationInterimRef.current.trim()
          ).trim();
          // A continuation session that heard nothing new flushes the
          // fragments already accumulated for this turn (see below).
          const flushedFragments = !finalText && Boolean(turnFragmentsRef.current);
          if (flushedFragments) {
            finalText = turnFragmentsRef.current;
          }
          const endError = dictationErrorRef.current;
          dictationFinalRef.current = "";
          dictationInterimRef.current = "";
          dictationErrorRef.current = null;
          if (dictationMutedRef.current || isMutedRef.current) {
            // This session ended because Larry muted (audit 5.6):
            // everything it captured is discarded — never delivered,
            // never merged into a held turn — and unlike a cancel,
            // the conversation itself stays alive for the unmute.
            dictationMutedRef.current = false;
            dictationFlushRef.current = false;
            resetTurnAccumulation();
            setTranscript("");
            if (
              voiceStateRef.current === "listening" ||
              voiceStateRef.current === "user_speaking" ||
              voiceStateRef.current === "processing"
            ) {
              setVoiceState("muted");
              voiceStateRef.current = "muted";
            }
            setMicStatus("Muted — the microphone is off.");
            updateDiagnostics({ micActive: false });
            return;
          }
          if (dictationCancelledRef.current) {
            dictationCancelledRef.current = false;
            resetTurnAccumulation();
            dictationFlushRef.current = false;
            setTranscript("");
            setConversation(false);
            setMicStatus(null);
            if (
              voiceStateRef.current === "listening" ||
              voiceStateRef.current === "user_speaking" ||
              voiceStateRef.current === "processing"
            ) {
              setVoiceState("idle");
              voiceStateRef.current = "idle";
            }
            updateDiagnostics({ micActive: false });
            return;
          }
          if (!finalText) {
            setTranscript("");
            // Voice conversation (Larry, 2026-12-18): a silent turn is
            // not a failure and never earns the red lecture. The loop
            // reopened and heard nothing — maybe he paused, maybe he
            // is reading. Quietly listen again (bounded); after the
            // bound, pause the conversation with a soft status line.
            // No errorMessage either way: nothing broke.
            if (
              conversationModeRef.current &&
              endError !== "not-allowed" &&
              endError !== "service-not-allowed" &&
              endError !== "audio-capture"
            ) {
              conversationSilentTurnsRef.current += 1;
              if (conversationSilentSinceRef.current === null) {
                conversationSilentSinceRef.current = Date.now();
              }
              const silentElapsedMs =
                Date.now() - conversationSilentSinceRef.current;
              // A fair chance to speak is measured in time, not just
              // recognizer sessions (Larry, 2026-12-21): pause only
              // once the turn bound AND the wall-clock floor are
              // both spent — or the hard turn ceiling is reached, so
              // a fast-cycling recognizer still settles eventually.
              const fairChanceSpent =
                conversationSilentTurnsRef.current >= CONVERSATION_SILENT_MAX_TURNS ||
                (conversationSilentTurnsRef.current > 2 &&
                  silentElapsedMs >= CONVERSATION_SILENT_MIN_MS);
              setVoiceState("idle");
              voiceStateRef.current = "idle";
              updateDiagnostics({ micActive: false });
              if (!fairChanceSpent) {
                setMicStatus("Still listening — talk whenever you're ready.");
                void startVoiceRef.current({ conversation: true });
              } else {
                conversationSilentTurnsRef.current = 0;
                conversationSilentSinceRef.current = null;
                setConversation(false);
                setMicStatus(
                  "I didn't hear anything, so I paused the conversation. Tap the mic when you're ready to talk again.",
                );
              }
              return;
            }
            setConversation(false);
            const msg =
              endError === "aborted"
                ? "The microphone stopped before I heard you — tap the mic and try again."
                : "I didn't hear anything — check that the right microphone is selected and not muted, then tap the mic and try again.";
            setMicStatus(`Stopped — ${msg}`);
            setErrorMessage(msg);
            setVoiceState("idle");
            voiceStateRef.current = "idle";
            updateDiagnostics({ micActive: false });
            return;
          }
          // Words arrived: the silent-turn count resets, and any stale
          // mic error is cleared below with the successful turn.
          conversationSilentTurnsRef.current = 0;
          conversationSilentSinceRef.current = null;
          // Successful dictation: the error banner must not outlive
          // the turn it failed on (Larry, 2026-12-12: dictated turn
          // landed and LiTT replied, banner still showing).
          setErrorMessage(null);
          // The whole turn: fragments accumulated from earlier
          // recognizer sessions in this turn + this session's words.
          const mergedText = flushedFragments
            ? finalText
            : turnFragmentsRef.current
              ? `${turnFragmentsRef.current} ${finalText}`.trim()
              : finalText;
          const explicitStop = dictationFlushRef.current;
          dictationFlushRef.current = false;
          // Turn-taking (Larry, 2026-12-19): in a voice conversation,
          // a fragment that still reads unfinished is NOT a turn yet.
          // Hold it, reopen the mic for the SAME turn, and merge the
          // continuation when it lands — "who made the" must never be
          // sent as a whole message. Bounded by the restart and
          // turn-time caps; Larry's explicit Stop flushes at once.
          if (
            conversationModeRef.current &&
            !explicitStop &&
            !flushedFragments &&
            mergedText.split(/\s+/).length >= 2 &&
            isIncompleteUtterance(mergedText)
          ) {
            if (turnStartedAtRef.current === null) {
              turnStartedAtRef.current = Date.now();
            }
            const turnElapsed = Date.now() - turnStartedAtRef.current;
            if (
              turnRestartsRef.current < TURN_FRAGMENT_MAX_RESTARTS &&
              turnElapsed < TURN_FRAGMENT_MAX_MS
            ) {
              turnFragmentsRef.current = mergedText;
              turnRestartsRef.current += 1;
              setTranscript(mergedText);
              setMicStatus("Still listening — go on…");
              setVoiceState("idle");
              voiceStateRef.current = "idle";
              updateDiagnostics({ micActive: false });
              void startVoiceRef.current({ conversation: true }).then(() => {
                // The reopened session start clears the transcript
                // line — put his held words back so he can see the
                // turn he is still in the middle of.
                if (turnFragmentsRef.current) {
                  setTranscript(turnFragmentsRef.current);
                }
              });
              return;
            }
          }
          resetTurnAccumulation();
          // One spoken turn = one delivery: if these exact words
          // were already delivered for this turn, this run is the
          // duplicate — drop it quietly. State is left alone: the
          // first delivery's flow owns it.
          if (!claimDelivery(mergedText)) {
            updateDiagnostics({ micActive: false });
            return;
          }
          // Words land in the composer for review; the user sends them.
          submittedTranscriptRef.current = mergedText;
          setTranscript(mergedText);
          turnNumberRef.current += 1;
          setTiming({
            recordingEndedAt: Date.now(),
            transcriptionCompletedAt: Date.now(),
          });
          updateDiagnostics({
            micActive: false,
            provider: "browser",
            turnNumber: turnNumberRef.current,
            lastTranscript: mergedText.slice(0, 60),
            lastRejectionReason: "accepted",
            lastRejectionExplanation: "Browser dictation into composer.",
          });
          if (onTranscriptCompleteRef.current) {
            if (conversationModeRef.current) {
              setMicStatus("LiTT is working on it…");
              setVoiceState("processing");
              voiceStateRef.current = "processing";
            } else {
              setMicStatus(null);
              setVoiceState("idle");
              voiceStateRef.current = "idle";
            }
            onTranscriptCompleteRef.current(mergedText);
          } else {
            setConversation(false);
            setMicStatus(null);
            setPendingTranscriptState(mergedText);
            setVoiceState("transcript_ready");
            voiceStateRef.current = "transcript_ready";
          }
        };

        // Fresh recognition session: its onend has not run yet, and no
        // explicit Stop is pending against it.
        sessionEndedRef.current = false;
        dictationFlushRef.current = false;
        recognition.start();
        activeRef.current = true;
        micActiveRef.current = true;
        setVoiceMode("live");
        setVoiceState("listening");
        voiceStateRef.current = "listening";
        setVoiceInputState("listening");
        voiceInputStateRef.current = "listening";
        // Decorative level for the recording indicator bars; recognition
        // gives no raw level, and a flat meter reads as a dead mic.
        setMicLevel(0.35);
        updateDiagnostics({
          provider: "browser",
          transportConnected: false,
          micActive: true,
          voicePhase: "listening",
        });
      } catch (err) {
        console.warn("[Voice] browser recognition failed to start:", err);
        recognitionRef.current = null;
        setConversation(false);
        const msg =
          "Voice input couldn't start — tap the mic and try again, or type your message instead.";
        setMicStatus(msg);
        setVoiceState("error");
        voiceStateRef.current = "error";
        setVoiceInputState("error");
        voiceInputStateRef.current = "error";
        setErrorMessage(msg);
        updateDiagnostics({ lastError: msg, voicePhase: "error" });
      } finally {
        micStartInProgressRef.current = false;
      }
    },
    [cleanup, clearDictationSilenceTimer, logMicStart, setConversation, setTiming, updateDiagnostics, claimDelivery, resetTurnAccumulation],
  );

  // ---------------------------------------------------------------------------
  // startVoice — backward-compat wrapper around requestMicrophoneStart.
  // ---------------------------------------------------------------------------

  const startVoice = useCallback(
    async (options?: { conversation?: boolean }) => {
      await requestMicrophoneStart({
        source: "composer_mic_click",
        trustedUserGesture: true,
        conversation: options?.conversation ?? false,
      });
    },
    [requestMicrophoneStart],
  );

  useEffect(() => {
    startVoiceRef.current = startVoice;
  }, [startVoice]);

  // ---------------------------------------------------------------------------
  // stopVoice
  // ---------------------------------------------------------------------------

  const stopVoice = useCallback(() => {
    console.debug("[Voice] stopVoice");
    // Browser dictation: stop() flushes final results, then onend lands
    // the words in the composer for review.
    if (recognitionRef.current) {
      // Explicit Stop (2026-12-19): flush whatever exists — even a
      // fragment that still reads unfinished. The turn-taking hold in
      // onend applies to recognizer endpoints, never to Larry's tap.
      dictationFlushRef.current = true;
      clearDictationSilenceTimer();
      setMicStatus(
        dictationFinalRef.current.trim() || dictationInterimRef.current.trim()
          ? "Stopped listening — sending what you said…"
          : "Stopped — I did not hear anything.",
      );
      const wasSpeaking = voiceOutputStateRef.current === "speaking";
      micActiveRef.current = false;
      micStartInProgressRef.current = false;
      setVoiceInputState("idle");
      voiceInputStateRef.current = "idle";
      setMicLevel(0);
      if (wasSpeaking) {
        setVoiceState("assistant_speaking");
        voiceStateRef.current = "assistant_speaking";
      } else {
        setVoiceState("processing");
        voiceStateRef.current = "processing";
      }
      updateDiagnostics({ micActive: false });
      try {
        recognitionRef.current.stop();
      } catch {
        // Already ended — onend still delivers what was heard.
      }
      // Backstop (audit 1.5c): if this recognizer never fires onend,
      // invoke it manually after a bounded wait so the words he said
      // still land instead of the session sitting in "processing".
      const stoppedRecognition = recognitionRef.current;
      const stopGeneration = sessionGenerationRef.current;
      window.setTimeout(() => {
        if (stopGeneration !== sessionGenerationRef.current) return;
        if (recognitionRef.current !== stoppedRecognition) return;
        if (sessionEndedRef.current) return;
        stoppedRecognition.onend?.();
      }, RECOGNITION_END_WATCHDOG_MS);
      return;
    }
    const wasSpeaking = voiceOutputStateRef.current === "speaking";
    // No recognizer is live (it already ended, or never started): there
    // is nothing to stop. Settle the state machine truthfully instead of
    // leaving it wherever it was.
    micActiveRef.current = false;
    micStartInProgressRef.current = false;
    setVoiceInputState("idle");
    voiceInputStateRef.current = "idle";
    if (wasSpeaking) {
      setVoiceState("assistant_speaking");
      voiceStateRef.current = "assistant_speaking";
    } else {
      // Transition to "processing" — a transcript may still be in
      // flight from the recognizer that just ended.
      setVoiceState("processing");
      voiceStateRef.current = "processing";
    }
    setMicLevel(0);
    updateDiagnostics({ micActive: false });

    // Safety timeout: if no transcript lands within 8s, transition back
    // to idle so the user isn't stuck in "processing" — and say why, so
    // a silent hold doesn't read as "I talked, hit Stop, nothing
    // happened" with no hint the microphone captured nothing.
    const gen = sessionGenerationRef.current;
    window.setTimeout(() => {
      if (
        gen === sessionGenerationRef.current &&
        voiceStateRef.current === "processing"
      ) {
        console.debug("[Voice] STT timeout — returning to idle");
        setErrorMessage(
          "I didn't hear anything — check that the right microphone is selected and not muted, then tap the mic and try again.",
        );
        setVoiceState("idle");
        voiceStateRef.current = "idle";
      }
    }, 8_000);
  }, [clearDictationSilenceTimer, updateDiagnostics]);

  // ---------------------------------------------------------------------------
  // toggleMute
  // ---------------------------------------------------------------------------

  const toggleMute = useCallback(() => {
    const next = !isMutedRef.current;
    isMutedRef.current = next;
    setIsMuted(next);
    if (next) {
      // Mute is real (audit 5.6): it stops the recognizer itself —
      // not just the label — and discards everything the live
      // session captured but has not delivered. The session's onend
      // takes the mute branch (discard, conversation kept); results
      // still in flight are dropped by the isMuted check in
      // onresult. Nothing from a muted period can reach a send path.
      clearDictationSilenceTimer();
      if (recognitionRef.current) {
        dictationMutedRef.current = true;
        dictationFinalRef.current = "";
        dictationInterimRef.current = "";
        try {
          recognitionRef.current.abort();
        } catch {
          // Already ended — its onend still takes the mute branch.
        }
      }
      micActiveRef.current = false;
      setVoiceInputState("idle");
      voiceInputStateRef.current = "idle";
      setMicLevel(0);
      updateDiagnostics({ micActive: false });
      const current = voiceStateRef.current;
      if (
        current === "listening" ||
        current === "user_speaking" ||
        current === "requesting_permission" ||
        current === "idle"
      ) {
        setVoiceState("muted");
        voiceStateRef.current = "muted";
      }
      setMicStatus(
        "Muted — the microphone is off. Nothing you say is heard or sent.",
      );
      return;
    }
    // Unmute restores listening ONLY by really starting recognition,
    // and only inside a conversation. In one-shot dictation the
    // capture ended at mute: return to a truthful idle — never the
    // old fabricated "listening" state over a dead mic (audit 5.6),
    // which also ran the recording timer against nothing.
    if (voiceStateRef.current === "muted") {
      setVoiceState("idle");
      voiceStateRef.current = "idle";
    }
    if (conversationModeRef.current) {
      // requestMicrophoneStart narrates the start itself ("Starting
      // microphone…" → "Talk now"); if it rejects the start (a reply
      // is still processing), the finish of that turn reopens the
      // mic instead — the flag is already cleared, so it will.
      setMicStatus(null);
      void startVoice({ conversation: true });
    } else {
      setMicStatus(null);
    }
  }, [clearDictationSilenceTimer, startVoice, updateDiagnostics]);

  // ---------------------------------------------------------------------------
  // stopSpeaking
  // ---------------------------------------------------------------------------

  const stopSpeaking = useCallback(() => {
    speechCancelledRef.current = true;
    // Retire the speech generation (audit 1.8): utterance handlers
    // and preset promises belonging to the stopped reply become
    // no-ops, and the watchdog must not "recover" a stop the user
    // asked for.
    speechGenerationRef.current += 1;
    clearSpeechWatchdog();
    stopEdgeVoice();
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    setVoiceOutputState("idle");
    voiceOutputStateRef.current = "idle";
    if (voiceStateRef.current === "assistant_speaking") {
      setVoiceState("idle");
      voiceStateRef.current = "idle";
    }
  }, [clearSpeechWatchdog]);

  // ---------------------------------------------------------------------------
  // speakText — spoken replies via the browser's built-in speechSynthesis.
  // Free, no servers (Larry, 2026-12-11): the old paid cloud speech chain
  // billed per minute and is no longer used for Studio chat. Long replies
  // speak their first sentences locally; the full text stays on screen.
  // Only runs when the user turned spoken replies on (default OFF).
  // ---------------------------------------------------------------------------

  const speakText = useCallback(
    async (text: string, options?: { voiceTurn?: boolean; userInitiated?: boolean }): Promise<void> => {
      // B-02: when nothing will be spoken, a turn waiting in "sending"
      // must still be released — no completion event will ever arrive
      // for it, and the composer leaves the mic disabled in "sending".
      const finishUnspokenTurn = (resumeConversationLoop = true) => {
        if (voiceStateRef.current === "sending" || voiceStateRef.current === "processing") {
          setVoiceState("idle");
          voiceStateRef.current = "idle";
        }
        if (conversationModeRef.current && resumeConversationLoop) {
          if (isMutedRef.current) {
            // Muted (audit 5.6): the loop must not reopen a mic
            // Larry believes is off — and it is off.
            setMicStatus("Muted — tap Mute again when you're ready to keep talking.");
          } else {
            setMicStatus("Talk now — I am listening again.");
            void startVoice({ conversation: true });
          }
        } else if (!resumeConversationLoop) {
          setConversation(false);
        }
      };
      if (!text.trim()) {
        finishUnspokenTurn();
        return;
      }
      let explicitlyOff = false;
      try {
        explicitlyOff = localStorage.getItem(TTS_PREF_KEY) === "0";
      } catch {
        explicitlyOff = false;
      }
      // A deliberate tap on one message's speak button (userInitiated)
      // is the user asking for audio for THAT message: it speaks even
      // when spoken replies are off, and it changes no preference
      // (walk2 D4, 2026-12-19 — the button must keep working now that
      // the unset default is silent).
      if (
        !ttsEnabledRef.current &&
        !options?.userInitiated &&
        !(options?.voiceTurn && !explicitlyOff)
      ) {
        finishUnspokenTurn();
        return;
      }
      // Voice in = voice out — for THIS turn only (Larry, 2026-12-19).
      // A voice turn used to flip the spoken-replies preference ON and
      // persist it, so every later TYPED reply was read aloud too —
      // the setting silently diverged from what the user chose in
      // Settings → Voice, the single source of truth for this pref.
      // The preference now changes only through toggleTts / Settings;
      // a voice turn speaks its own reply and writes nothing.

      const sanitized = sanitizeSpeech(text);
      if (!sanitized) {
        finishUnspokenTurn();
        return;
      }

      if (!isBrowserVoiceOutputSupported()) {
        // Not an error (Larry, 2026-12-18): in-app WebViews (Facebook /
        // Instagram) simply have no speech voice — nothing broke. The
        // reply already landed on screen as text, so the turn completes
        // quietly and the plain note rides the muted mic-status line.
        // Never errorMessage: that renders as a red failure.
        setMicStatus(SPOKEN_REPLIES_UNSUPPORTED_NOTE);
        finishUnspokenTurn(false);
        return;
      }

      speechCancelledRef.current = false;
      // This run owns the speech lifecycle until it finishes, is
      // stopped, or is superseded by a newer reply (audit 1.8).
      const speechGen = ++speechGenerationRef.current;
      setMicStatus("Tap the mic to jump in, or Stop to end.");
      setVoiceOutputState("speaking");
      voiceOutputStateRef.current = "speaking";
      setVoiceState("assistant_speaking");
      voiceStateRef.current = "assistant_speaking";
      updateDiagnostics({
        provider: "browser",
        voicePhase: "assistant_speaking",
        outputState: "speaking",
      });

      // Cancel any currently playing speech before starting the new reply.
      window.speechSynthesis.cancel();
      window.speechSynthesis.resume?.();
      // Warm the voice list; some Android Chrome builds populate it async.
      window.speechSynthesis.getVoices();

      let speechDone = false;
      const finishSpeaking = (resumeConversationLoop = true) => {
        // A superseded or stopped reply's late events end here:
        // they must not touch state the current reply owns, and
        // they must never reopen the mic (audit 1.8, death path 1).
        if (speechDone || speechGen !== speechGenerationRef.current) return;
        speechDone = true;
        clearSpeechWatchdog();
        setVoiceOutputState("idle");
        voiceOutputStateRef.current = "idle";
        if (voiceStateRef.current === "assistant_speaking") {
          setVoiceState("idle");
          voiceStateRef.current = "idle";
        }
        updateDiagnostics({ voicePhase: voiceStateRef.current, outputState: "idle" });
        // Conversation loop (Larry, 2026-12-11): after LiTT speaks,
        // the mic reopens by itself for his next turn — like a call.
        // The reply plays to its natural end first; this is the ONLY
        // place the loop reopens the mic after speech.
        if (conversationModeRef.current && resumeConversationLoop && !speechCancelledRef.current) {
          if (isMutedRef.current) {
            setMicStatus("Muted — tap Mute again when you're ready to keep talking.");
            return;
          }
          setMicStatus("Talk now — I am listening again.");
          void startVoice({ conversation: true });
        }
      };

      // Spoken register, computed locally: short replies as-is, long
      // replies speak their first sentences (no paid summary call).
      const agentId = useVoiceStore.getState().activeAgent;
      let spokenText = spokenForm(sanitized, SPOKEN_DIRECT_MAX_CHARS);
      // When most of a long reply stays on screen, the spoken form
      // ends with a spoken sign-off so the ending is unmistakably
      // deliberate. Without it, the reply simply stopped after its
      // first sentences and the mic reopened — which is exactly
      // what "it's cutting off" sounded like (Larry, 2026-12-21).
      if (
        sanitized.length > SPOKEN_DIRECT_MAX_CHARS * 2 &&
        spokenText.length < sanitized.length
      ) {
        spokenText = `${spokenText} The rest is on your screen.`;
      }
      const chunks = chunkForSpeech(spokenText);
      if (chunks.length === 0) {
        finishSpeaking();
        return;
      }

      // Speech watchdog (audit 1.8, death paths 2–3): if no end
      // event ever arrives for the chunk now playing — Android's
      // missing onend, a stalled Edge fetch or play() — the turn
      // still finishes and the loop recovers instead of sitting on
      // "speaking" forever. Armed PER CHUNK with that chunk's own
      // budget (fetch bound + playback allowance): the old single
      // whole-reply timer, sized on character count alone, never
      // counted the per-chunk fetch latency and could fire during
      // healthy playback, cutting speech off mid-reply. A normal
      // end disarms it in finishSpeaking; a deliberate stop retires
      // the generation.
      const armSpeechWatchdog = (budgetMs: number) => {
        clearSpeechWatchdog();
        speechWatchdogRef.current = setTimeout(() => {
          if (speechDone || speechGen !== speechGenerationRef.current) return;
          console.warn("[Voice] speech watchdog — no end event arrived; finishing the turn");
          window.speechSynthesis.cancel();
          stopEdgeVoice();
          finishSpeaking();
        }, budgetMs);
      };
      armSpeechWatchdog(speechChunkBudgetMs(chunks[0]));

      // Named preset route (2026-12-18): every preset is a real named
      // neural voice — the preset path resolves an exact/same-gender
      // browser voice or the Edge route, never a wrong-gender
      // fallback. It is the default for every LiTT turn unless Larry
      // made a raw browser-voice pick, which stays authoritative.
      const preset = storedVoicePreset();
      if (agentId !== "spark" && !voiceNameRef.current) {
        try {
          for (const chunk of chunks) {
            if (
              speechCancelledRef.current ||
              speechDone ||
              speechGen !== speechGenerationRef.current
            ) {
              break;
            }
            // Each chunk gets the watchdog budget for its own fetch
            // + playback; the timer from the previous chunk must
            // never outlive the chunk it was guarding.
            armSpeechWatchdog(speechChunkBudgetMs(chunk));
            await speakVoicePreset(chunk, preset.id);
          }
          finishSpeaking(!speechCancelledRef.current);
        } catch {
          // A stopped, superseded, or watchdog-finished reply's
          // failure is not news: that ending already owns the state.
          if (
            speechDone ||
            speechGen !== speechGenerationRef.current ||
            speechCancelledRef.current
          ) {
            return;
          }
          const msg = `${preset.label} voice could not speak that reply — the full reply is on screen.`;
          // A speech failure is not a conversation failure (audit
          // 1.8, death path 4): the reply is on screen, the error
          // says so, and the loop reopens the mic — the old code
          // ended the whole conversation here. The error is posted
          // AFTER the reopen because a mic start clears the error
          // line for its own session; posted before, the failure
          // notice would be wiped by the very reopen that proves
          // the conversation survived.
          finishSpeaking(true);
          setErrorMessage(msg);
          setMicStatus(msg);
        }
        return;
      }
      const voices = await loadBrowserVoices();
      const voice = pickBrowserVoice(voices, agentId, voiceNameRef.current);
      chunks.forEach((chunk, index) => {
        const utterance = new SpeechSynthesisUtterance(chunk);
        if (voice) utterance.voice = voice;
        utterance.lang = voice?.lang ?? "en-US";
        utterance.rate = agentId === "spark" ? 1.0 : voiceRateFor();
        utterance.pitch = voicePitchFor(voice, agentId);
        const isLastChunk = index === chunks.length - 1;
        utterance.onend = () => {
          // Stale or already-finished replies end silently (audit
          // 1.8): their events must not move state a newer reply
          // owns. Only the last chunk's end finishes the turn.
          if (speechGen !== speechGenerationRef.current || speechDone) return;
          if (isLastChunk) {
            finishSpeaking();
          } else {
            // The next queued chunk is now the one playing — the
            // watchdog follows it with its own budget.
            armSpeechWatchdog(speechChunkBudgetMs(chunks[index + 1]));
          }
        };
        utterance.onerror = (e) => {
          if (speechGen !== speechGenerationRef.current || speechDone) return;
          // A deliberate stop owns the state — stopSpeaking already
          // reset it, and the canceled events trailing that stop
          // are expected, not failures.
          if (speechCancelledRef.current) return;
          if (e.error === "canceled" || e.error === "interrupted") {
            // Not a failure (audit 1.8, death path 1): a routine
            // cancel — the next reply opening, a system cancel —
            // ends this utterance without ending the conversation
            // and without an error. The old code ran
            // finishSpeaking(false) from EVERY canceled event,
            // including ones belonging to the previous reply,
            // tearing down state the new reply owned.
            if (isLastChunk) {
              finishSpeaking();
            } else {
              armSpeechWatchdog(speechChunkBudgetMs(chunks[index + 1]));
            }
            return;
          }
          console.warn("[Voice] browser speech failed:", e.error);
          const msg = "LiTT could not speak that reply aloud — the full reply is on screen.";
          window.speechSynthesis.cancel();
          // The reply is on screen and the conversation survives
          // (audit 1.8, death path 4): reopen the mic instead of
          // ending the conversation over a speech failure. The
          // error posts after the reopen — a mic start clears the
          // error line for its own session.
          finishSpeaking(true);
          setErrorMessage(msg);
          setMicStatus(msg);
        };
        window.speechSynthesis.speak(utterance);
      });
    },
    [clearSpeechWatchdog, setConversation, startVoice, updateDiagnostics],
  );

  // ---------------------------------------------------------------------------
  // interrupt
  // ---------------------------------------------------------------------------

  const interrupt = useCallback(() => {
    if (process.env.NODE_ENV !== "production") console.debug("[Voice] interrupt");
    // Barge-in: tapping the mic while LiTT speaks stops speech at
    // once and reopens listening for his turn.
    stopSpeaking();
    if (conversationModeRef.current) {
      setMicStatus("Talk now. Pause when done and I will send.");
      void startVoice({ conversation: true });
    }
  }, [startVoice, stopSpeaking]);

  // ---------------------------------------------------------------------------
  // selectDevice
  // ---------------------------------------------------------------------------

  const selectDevice = useCallback(
    (deviceId: string) => {
      try { localStorage.setItem(DEVICE_STORAGE_KEY, deviceId); } catch {}
      setSelectedDeviceId(deviceId);
      if (activeRef.current) {
        stopVoice();
        setTimeout(() => startVoice(), 300);
      }
    },
    [stopVoice, startVoice],
  );

  const setOnTurn = useCallback((handler: (text: string) => void | Promise<void>) => {
    onTurnRef.current = handler;
  }, []);

  const setOnTranscriptComplete = useCallback((handler: ((text: string) => void) | null) => {
    onTranscriptCompleteRef.current = handler;
  }, []);

  // ---------------------------------------------------------------------------
  // Recording timer — tracks elapsed seconds while listening/processing
  // ---------------------------------------------------------------------------

  useEffect(() => {
    if (voiceState === "listening" || voiceState === "user_speaking") {
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } else {
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
    }
    return () => {
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
    };
  }, [voiceState]);

  // ---------------------------------------------------------------------------
  // toggleTts / toggleAutoSend
  // ---------------------------------------------------------------------------

  const toggleTts = useCallback(() => {
    setTtsEnabled((prev) => {
      const next = !prev;
      try { localStorage.setItem(TTS_PREF_KEY, next ? "1" : "0"); } catch {}
      ttsEnabledRef.current = next;
      return next;
    });
  }, []);

  const toggleAutoSend = useCallback(() => {
    setAutoSendEnabled((prev) => {
      const next = !prev;
      try { localStorage.setItem(AUTO_SEND_PREF_KEY, next ? "1" : "0"); } catch {}
      autoSendEnabledRef.current = next;
      return next;
    });
  }, []);

  // ---------------------------------------------------------------------------
  // submitTranscript — explicit Send button for the editable draft
  // ---------------------------------------------------------------------------

  const submitTranscript = useCallback(() => {
    const draft = pendingTranscriptRef.current;
    if (!draft || !draft.trim()) return;
    const trimmed = draft.trim();
    submittedTranscriptRef.current = trimmed;
    setPendingTranscriptState(null);
    setVoiceState("sending");
    voiceStateRef.current = "sending";
    if (process.env.NODE_ENV !== "production") console.debug("[Voice Pipeline] user submitted transcript", { transcript: trimmed.slice(0, 80) });
    dispatchTurn(trimmed);
    setTiming({ aiResponseCompletedAt: Date.now() });
  }, [setTiming, dispatchTurn]);

  // ---------------------------------------------------------------------------
  // cancelRecording — stop recording and clear pending transcript
  // ---------------------------------------------------------------------------

  const cancelRecording = useCallback(() => {
    if (process.env.NODE_ENV !== "production") console.debug("[Voice] cancelRecording");
    conversationPausedRef.current = false;
    conversationSilentTurnsRef.current = 0;
    conversationSilentSinceRef.current = null;
    // Cancel discards the whole turn, accumulated fragments included.
    resetTurnAccumulation();
    setConversation(false);
    setMicStatus(null);
    clearDictationSilenceTimer();
    if (recognitionRef.current) {
      dictationCancelledRef.current = true;
      dictationFinalRef.current = "";
      try {
        recognitionRef.current.abort();
      } catch {
        // Already ended.
      }
      recognitionRef.current = null;
    }
    micActiveRef.current = false;
    micStartInProgressRef.current = false;
    activeRef.current = false;
    setVoiceInputState("idle");
    voiceInputStateRef.current = "idle";
    setVoiceState("idle");
    voiceStateRef.current = "idle";
    // A cancelled recording is a full reset: mute does not survive it.
    isMutedRef.current = false;
    setIsMuted(false);
    setPendingTranscriptState(null);
    setTranscript("");
    setMicLevel(0);
    updateDiagnostics({ micActive: false });
  }, [clearDictationSilenceTimer, setConversation, updateDiagnostics, resetTurnAccumulation]);

  const exitConversation = useCallback(() => {
    conversationPausedRef.current = false;
    conversationSilentTurnsRef.current = 0;
    conversationSilentSinceRef.current = null;
    // Leaving the conversation discards any held turn fragments.
    resetTurnAccumulation();
    setConversation(false);
    setMicStatus(null);
    stopSpeaking();
    if (recognitionRef.current) {
      clearDictationSilenceTimer();
      dictationCancelledRef.current = true;
      dictationFinalRef.current = "";
      dictationInterimRef.current = "";
      try {
        recognitionRef.current.abort();
      } catch {
        // Already ended.
      }
      recognitionRef.current = null;
    }
    micActiveRef.current = false;
    micStartInProgressRef.current = false;
    activeRef.current = false;
    setVoiceInputState("idle");
    voiceInputStateRef.current = "idle";
    // End ends (audit 5.4): EVERY state returns to idle — the old
    // conditional reset left "sending", "error", "muted", and
    // "transcript_ready" stuck after the panel closed — the error
    // message is cleared, and mute does not leak into the next
    // conversation.
    setVoiceState("idle");
    voiceStateRef.current = "idle";
    setErrorMessage(null);
    isMutedRef.current = false;
    setIsMuted(false);
    setTranscript("");
    setMicLevel(0);
    updateDiagnostics({ micActive: false });
  }, [clearDictationSilenceTimer, setConversation, stopSpeaking, updateDiagnostics, resetTurnAccumulation]);

  const resumeConversation = useCallback(() => {
    if (!conversationModeRef.current && !conversationPausedRef.current) return;
    if (!conversationModeRef.current) {
      // Resuming from an approval pause: restore the conversation
      // flag BEFORE listening restarts, so speakText's
      // finishSpeaking sees the loop live and reopens the mic when
      // the resumed run's reply has been spoken. When speech is in
      // flight, startVoice's speaking guard declines the mic start
      // and finishSpeaking performs the reopen instead — the mic
      // never opens over live speech either way.
      conversationPausedRef.current = false;
      setConversation(true);
    }
    setMicStatus("Talk now — I am listening again.");
    if (voiceStateRef.current === "processing" || voiceStateRef.current === "sending") {
      setVoiceState("idle");
      voiceStateRef.current = "idle";
    }
    void startVoice({ conversation: true });
  }, [startVoice, setConversation]);

  const pauseConversation = useCallback(
    (status: string) => {
      if (conversationModeRef.current) conversationPausedRef.current = true;
      setConversation(false);
      setMicStatus(status);
      if (voiceStateRef.current === "processing" || voiceStateRef.current === "sending") {
        setVoiceState("idle");
        voiceStateRef.current = "idle";
      }
    },
    [setConversation],
  );

  // ---------------------------------------------------------------------------
  // clearPendingTranscript — clear the draft without sending
  // ---------------------------------------------------------------------------

  const clearPendingTranscript = useCallback(() => {
    setPendingTranscriptState(null);
    if (voiceStateRef.current === "transcript_ready") {
      setVoiceState("idle");
      voiceStateRef.current = "idle";
    }
  }, []);

  const setPendingTranscript = useCallback((text: string) => {
    setPendingTranscriptState(text);
  }, []);

  // ---------------------------------------------------------------------------
  // Hands-free resume — REMOVED. Push-to-talk only.
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Cleanup on unmount
  // ---------------------------------------------------------------------------

  useEffect(() => {
    return () => {
      activeRef.current = false;
      micActiveRef.current = false;
      micStartInProgressRef.current = false;
      // The provider is gone — no voice session can be live, and the
      // cancel guard must not keep blocking untagged cancels.
      setVoiceSessionLiveForCancelGuard(false);
      cleanup();
      clearDictationSilenceTimer();
      clearSpeechWatchdog();
      speechGenerationRef.current += 1;
      if (recognitionRef.current) {
        dictationCancelledRef.current = true;
        try {
          recognitionRef.current.abort();
        } catch {
          // Already ended.
        }
        recognitionRef.current = null;
      }
      if (typeof window !== "undefined" && window.speechSynthesis) {
        window.speechSynthesis.cancel();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------
  // Stop mic on tab hidden / page hide (prevents ghost capture in background)
  // ---------------------------------------------------------------------------

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden && micActiveRef.current) {
        setConversation(false);
        if (process.env.NODE_ENV !== "production") console.debug("[Voice] tab hidden — stopping mic");
        stopVoice();
      }
    };
    const handlePageHide = () => {
      if (micActiveRef.current) {
        setConversation(false);
        if (process.env.NODE_ENV !== "production") console.debug("[Voice] page hide — stopping mic");
        stopVoice();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [setConversation, stopVoice]);

  // ---------------------------------------------------------------------------
  // Context value
  // ---------------------------------------------------------------------------

  const latencies = useMemo(
    () => computeLatencies(voiceStore.timing),
    [voiceStore.timing],
  );

  const ctx = useMemo<VoiceSessionCtx>(
    () => ({
      voiceState,
      voiceOutputState,
      voiceInputState,
      voiceTransportConnected,
      transcript,
      pendingTranscript,
      micLevel,
      errorMessage,
      isMuted,
      selectedDeviceId,
      availableDevices,
      voiceMode,
      timing: voiceStore.timing,
      latencies,
      ttsEnabled,
      voiceAvailable,
      autoSendEnabled,
      diagnostics,
      startVoice,
      conversationMode,
      micStatus,
      exitConversation,
      resumeConversation,
      pauseConversation,
      stopVoice,
      toggleMute,
      interrupt,
      speakText,
      stopSpeaking,
      selectDevice,
      setOnTurn,
      toggleTts,
      toggleAutoSend,
      submitTranscript,
      cancelRecording,
      clearPendingTranscript,
      setPendingTranscript,
      setOnTranscriptComplete,
      recordingSeconds,
      voiceName,
      availableVoices,
      selectVoice,
      clearVoiceSelection,
    }),
    [
      voiceState, voiceOutputState, voiceInputState, voiceTransportConnected,
      transcript, pendingTranscript, micLevel, errorMessage, isMuted,
      selectedDeviceId, availableDevices, voiceMode, voiceStore.timing,
      latencies, ttsEnabled, voiceAvailable, autoSendEnabled, diagnostics,
      startVoice, conversationMode, micStatus, exitConversation,
      resumeConversation, pauseConversation, stopVoice, toggleMute,
      interrupt, speakText, stopSpeaking,
      selectDevice, setOnTurn, toggleTts, toggleAutoSend,
      submitTranscript, cancelRecording, clearPendingTranscript, setPendingTranscript,
      setOnTranscriptComplete, recordingSeconds,
      voiceName, availableVoices, selectVoice, clearVoiceSelection,
    ],
  );

  return (
    <VoiceSessionContext.Provider value={ctx}>
      {children}
    </VoiceSessionContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useVoiceSession(): VoiceSessionCtx {
  return useContext(VoiceSessionContext);
}
