"use client";

/**
 * VoiceOrbPanel — the live voice conversation surface (Option A,
 * Larry 2026-12-18).
 *
 * One unified voice session: the composer orb button, this full orb,
 * and the in-flow mini orb all reflect the same VoiceSessionContext
 * state. Orb states are wired to REAL session events only:
 *   requesting_permission / connecting → Connecting ring (session UI
 *     state around the element; the element itself has no such state)
 *   listening / user_speaking          → listening
 *   processing / sending               → thinking
 *   assistant_speaking                 → speaking (Edge-route audio
 *     feeds the element a real AnalyserNode; browser speechSynthesis
 *     has no tap, so the state alone carries it — no fake levels)
 *   muted                              → muted
 *   error / permission_denied          → Failed: plain words + Retry
 *
 * Controls: mute/unmute, assistant audio on/off, hide (collapses to
 * the mini orb; the session keeps running), and end session
 * (releases the mic via exitConversation). Voice preset switching
 * lives in the voice settings sheet / dropdown, not around the orb
 * (Larry, 2026-12-24: "just the orb not all the options").
 *
 * Placement (Larry, 2026-12-24): the expanded panel rises UPWARD
 * out of the composer into the chat area, centered horizontally,
 * orb first with status and controls underneath it. The composer
 * stays pinned at the bottom and the mini orb stays in the
 * composer. The panel RESERVES layout space in the composer column
 * (in-flow, not an overlay): the column grows upward and the
 * transcript shrinks, so the card can never cover the latest reply
 * or the New-messages button. It also carries NO z-index: the voice
 * settings sheet lives inside the composer glass-panel (a
 * backdrop-filter stacking context at z-auto, later in DOM order),
 * so any z-index here would stack the orb card above the sheet and
 * eat preset taps. Layout only: session handling and controls are
 * unchanged.
 *
 * Single-orb rule (double-orb fix, 2026-12-18): this panel and the
 * mini orb below are rendered ONLY by the composer instance that
 * owns the shared orb surface (orb-surface-store) — one page-wide
 * surface value (closed | panel | mini) means the two can never be
 * on screen together, and a second composer instance renders no orb
 * at all.
 */

import { useEffect, useState } from "react";
import { EyeOff, Mic, MicOff, RotateCcw, Volume2, VolumeX, X } from "lucide-react";
import { useVoiceSession } from "@/app/(app)/studio/context/VoiceSessionContext";
import { LittVoiceOrb, type LittOrbState } from "@/features/voice/components/LittVoiceOrb";
import { getSpeakingAnalyser } from "@/features/voice/lib/edge-voice-client";

interface VoiceOrbPanelProps {
  /** Collapse to the in-flow mini orb (session keeps running). */
  onHide: () => void;
  /** End the session and close the panel. */
  onClose: () => void;
}

export function VoiceOrbPanel({ onHide, onClose }: VoiceOrbPanelProps) {
  const {
    voiceState,
    voiceOutputState,
    isMuted,
    toggleMute,
    ttsEnabled,
    toggleTts,
    errorMessage,
    startVoice,
    exitConversation,
  } = useVoiceSession();

  const connecting = voiceState === "requesting_permission" || voiceState === "connecting";
  const failed = voiceState === "error" || voiceState === "permission_denied";

  const orbState: LittOrbState = isMuted
    ? "muted"
    : voiceState === "assistant_speaking"
      ? "speaking"
      : voiceState === "processing" || voiceState === "sending"
        ? "thinking"
        : voiceState === "listening" || voiceState === "user_speaking"
          ? "listening"
          : "idle";

  // The speaking analyser exists only while Edge-route audio plays;
  // poll for it while the session says LiTT is speaking.
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  useEffect(() => {
    if (voiceOutputState !== "speaking") {
      setAnalyser(null);
      return;
    }
    const tick = () => setAnalyser(getSpeakingAnalyser());
    tick();
    const t = setInterval(tick, 300);
    return () => clearInterval(t);
  }, [voiceOutputState]);

  const statusWord = failed
    ? "Voice ran into a problem"
    : connecting
      ? "Connecting…"
      : isMuted
        ? "Muted"
        : orbState === "speaking"
          ? "Speaking"
          : orbState === "thinking"
            ? "Thinking"
            : orbState === "listening"
              ? "Listening — talk whenever you're ready"
              : "Voice conversation";

  const controlButton =
    "flex min-h-10 items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11px] font-bold transition hover:bg-black/5";

  // Halo color follows the REAL session state so the orb reads
  // alive at a glance: green while listening, lime while speaking,
  // purple while thinking/connecting, quiet otherwise.
  const haloColor =
    orbState === "listening"
      ? "rgba(34,197,94,0.85)"
      : orbState === "speaking"
        ? "rgba(168,255,47,0.55)"
        : orbState === "thinking" || connecting
          ? "rgba(168,85,247,0.5)"
          : "rgba(168,85,247,0.28)";

  return (
    <div
      className="relative flex justify-center px-3 pb-1.5 pt-1"
      data-testid="voice-orb-panel-anchor"
    >
    <div
      className="voice-orb-rise relative flex w-full max-w-xs flex-col items-center gap-1 rounded-3xl border px-3 pb-2.5 pt-3"
      style={{
        borderColor: "var(--studio-border-strong)",
        backgroundColor: "var(--studio-elevated)",
        boxShadow: "0 18px 44px rgba(76,29,149,0.28)",
      }}
      data-testid="voice-orb-panel"
      role="group"
      aria-label="Voice conversation"
    >
      <div className="relative grid place-items-center">
        <span
          className="voice-orb-halo absolute rounded-full"
          style={{
            width: 156,
            height: 156,
            background: `radial-gradient(circle, ${haloColor} 0%, transparent 68%)`,
          }}
          aria-hidden
          data-testid="voice-orb-halo"
        />
        {connecting && (
          <span
            className="absolute rounded-full border-2 border-transparent animate-spin"
            style={{
              width: 148,
              height: 148,
              borderTopColor: "#A855F7",
              borderRightColor: "rgba(168,85,247,0.35)",
            }}
            aria-hidden
          />
        )}
        <LittVoiceOrb state={orbState} analyser={analyser} size={140} />
      </div>

      <div
        className="text-center text-[12px] font-bold"
        style={{ color: failed ? "#ef4444" : "var(--text-main)" }}
        role={failed ? "alert" : "status"}
        aria-live="polite"
        data-testid="voice-orb-status"
      >
        {statusWord}
      </div>
      {failed && (
        <p className="max-w-sm text-center text-[11px] leading-snug" style={{ color: "var(--text-muted)" }}>
          {errorMessage ?? "Voice stopped. Tap Retry to start again, or type your message instead."}
        </p>
      )}

      <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
        {failed ? (
          <button
            type="button"
            onClick={() => void startVoice({ conversation: true })}
            className={controlButton}
            style={{ borderColor: "var(--studio-border-strong)", color: "var(--text-primary)" }}
            data-testid="voice-orb-retry"
          >
            <RotateCcw size={13} className="pointer-events-none" /> Retry
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={toggleMute}
              className={controlButton}
              style={{ borderColor: "var(--studio-border-strong)", color: isMuted ? "#e3b341" : "var(--text-primary)" }}
              aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
              aria-pressed={isMuted}
              data-testid="voice-orb-mute"
            >
              {isMuted ? <MicOff size={13} className="pointer-events-none" /> : <Mic size={13} className="pointer-events-none" />}
              {isMuted ? "Unmute" : "Mute"}
            </button>
            <button
              type="button"
              onClick={toggleTts}
              className={controlButton}
              style={{ borderColor: "var(--studio-border-strong)", color: "var(--text-primary)" }}
              aria-label={ttsEnabled ? "Turn assistant audio off" : "Turn assistant audio on"}
              aria-pressed={ttsEnabled}
              data-testid="voice-orb-audio"
            >
              {ttsEnabled ? <Volume2 size={13} className="pointer-events-none" /> : <VolumeX size={13} className="pointer-events-none" />}
              {ttsEnabled ? "Sound on" : "Sound off"}
            </button>
            <button
              type="button"
              onClick={onHide}
              className={controlButton}
              style={{ borderColor: "var(--studio-border-strong)", color: "var(--text-primary)" }}
              aria-label="Hide voice orb"
              data-testid="voice-orb-hide"
            >
              <EyeOff size={13} className="pointer-events-none" /> Hide
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            exitConversation?.();
            onClose();
          }}
          className={controlButton}
          style={{ borderColor: "rgba(239,68,68,0.4)", color: "#ef4444" }}
          aria-label="End voice session"
          data-testid="voice-orb-end"
        >
          <X size={13} className="pointer-events-none" /> End
        </button>
      </div>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mini orb — shown while the full panel is hidden and the session
// is still live. IN-FLOW since the layout finish (Larry, 2026-12-19:
// "no float" — the floating, draggable orb covered his messages;
// the orb steps out of the composer and shrinks back into it, it
// never floats over the chat). It renders in the composer column
// directly above the composer, centered; tap restores the panel.
// Ending the session (panel End, or the composer's stop controls)
// unmounts it. The orb element inside is the same component at
// phone size, reflecting the same session state.
// ---------------------------------------------------------------------------

export function VoiceMiniOrb({
  state,
  onRestore,
}: {
  state: LittOrbState;
  onRestore: () => void;
}) {
  return (
    <div className="relative flex justify-center py-1">
      <button
        type="button"
        onClick={onRestore}
        className="grid cursor-pointer place-items-center rounded-full transition active:scale-95"
        style={{ filter: "drop-shadow(0 10px 24px rgba(76,29,149,0.45))" }}
        aria-label="Show voice orb"
        title="Voice conversation is on — tap to show the orb"
        data-testid="voice-mini-orb"
      >
        <LittVoiceOrb state={state} size={64} />
      </button>
    </div>
  );
}
