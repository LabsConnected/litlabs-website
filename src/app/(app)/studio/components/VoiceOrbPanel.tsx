"use client";

/**
 * VoiceOrbPanel — the live voice conversation surface (Option A,
 * Larry 2026-12-18).
 *
 * One unified voice session: the composer orb button, this full orb,
 * and the floating mini orb all reflect the same VoiceSessionContext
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
 * the mini orb; the session keeps running), end session (releases
 * the mic via exitConversation), and quick voice switching.
 *
 * Single-orb rule (double-orb fix, 2026-12-18): this panel and the
 * mini orb below are rendered ONLY by the composer instance that
 * owns the shared orb surface (orb-surface-store) — one page-wide
 * surface value (closed | panel | mini) means the two can never be
 * on screen together, and a second composer instance renders no orb
 * at all.
 */

import { useEffect, useRef, useState } from "react";
import { EyeOff, Mic, MicOff, RotateCcw, Volume2, VolumeX, X } from "lucide-react";
import { useVoiceSession } from "@/app/(app)/studio/context/VoiceSessionContext";
import { LittVoiceOrb, type LittOrbState } from "@/features/voice/components/LittVoiceOrb";
import { getSpeakingAnalyser } from "@/features/voice/lib/edge-voice-client";
import { VOICE_PRESETS, type VoicePresetId } from "@/features/voice/lib/browser-voice";

interface VoiceOrbPanelProps {
  voicePreset: VoicePresetId;
  onSelectVoicePreset: (presetId: VoicePresetId) => void;
  /** Collapse to the floating mini orb (session keeps running). */
  onHide: () => void;
  /** End the session and close the panel. */
  onClose: () => void;
}

export function VoiceOrbPanel({ voicePreset, onSelectVoicePreset, onHide, onClose }: VoiceOrbPanelProps) {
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

  return (
    <div
      className="relative mx-auto mb-1.5 flex w-full max-w-md flex-col items-center gap-1 rounded-2xl border px-3 pb-2.5 pt-2"
      style={{
        borderColor: "var(--studio-border-strong)",
        backgroundColor: "var(--studio-elevated)",
        boxShadow: "0 12px 32px rgba(14,60,26,0.18)",
      }}
      data-testid="voice-orb-panel"
      role="group"
      aria-label="Voice conversation"
    >
      <div className="relative grid place-items-center">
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

      {/* Quick voice switching during a live session (approved
          settings architecture): the same presets, the same write
          path as the settings sheet. */}
      {!failed && (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-1" role="group" aria-label="Switch voice">
          {VOICE_PRESETS.map((preset) => {
            const selected = voicePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onSelectVoicePreset(preset.id)}
                aria-pressed={selected}
                data-testid="voice-orb-preset"
                data-preset={preset.id}
                className="rounded-full border px-2 py-1 text-[10px] font-bold transition"
                style={{
                  borderColor: selected ? "#177a36" : "var(--studio-border-strong)",
                  backgroundColor: selected ? "rgba(23,122,54,0.12)" : "transparent",
                  color: selected ? "#177a36" : "var(--text-muted)",
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Floating mini orb — shown while the full panel is hidden and the
// session is still live. Drag to reposition; tap restores the panel.
// Ending the session (panel End, or the composer's stop controls)
// unmounts it. The orb element inside is the same component at phone
// size, reflecting the same session state.
// ---------------------------------------------------------------------------

export function VoiceMiniOrb({
  state,
  onRestore,
}: {
  state: LittOrbState;
  onRestore: () => void;
}) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number; moved: boolean } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      baseX: rect.left,
      baseY: rect.top,
      moved: false,
    };
    (e.target as Element).setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
    if (drag.moved) {
      const maxX = window.innerWidth - 72;
      const maxY = window.innerHeight - 72;
      setPos({
        x: Math.max(4, Math.min(maxX, drag.baseX + dx)),
        y: Math.max(4, Math.min(maxY, drag.baseY + dy)),
      });
    }
  };
  const onPointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag && !drag.moved) onRestore();
  };

  return (
    <div
      ref={wrapRef}
      className="fixed z-[10015] cursor-pointer"
      style={
        pos
          ? { left: pos.x, top: pos.y, touchAction: "none" }
          : { right: 14, bottom: 132, touchAction: "none" }
      }
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      role="button"
      aria-label="Show voice orb"
      title="Voice conversation is on — tap to show the orb, drag to move"
      data-testid="voice-mini-orb"
    >
      <LittVoiceOrb state={state} size={64} />
    </div>
  );
}
