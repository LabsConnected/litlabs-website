"use client";

/**
 * VoiceBar — LiTT voice surface (Larry, 2026-12-31, approved visual
 * direction: lime waveform growing into roots).
 * Composer becomes the voice bar. NO orb, NO popup, NO modal:
 * slim in-flow bar above composer, chat visible full width on phone.
 * One Mute, one End, live transcript, tap bar while speaking to interrupt.
 */

import { Mic, MicOff, RotateCcw, X } from "lucide-react";
import { useVoiceSession } from "@/app/(app)/studio/context/VoiceSessionContext";

export type VoiceBarState = "listening" | "thinking" | "speaking" | "error" | "muted" | "connecting" | "idle";

export function RootsWaveform({ state, level = 0 }: { state: VoiceBarState; level?: number }) {
  const active = state === "listening" || state === "speaking";
  const heights = [10, 18, 26, 34, 26, 18, 10];
  const boost = active ? Math.min(1, Math.max(0.25, level)) : 0.18;
  const color = state === "error" ? "#ef4444" : state === "thinking" || state === "connecting" ? "#c084fc" : "#b6ff00";
  return (
    <svg viewBox="0 0 220 44" className="h-9 w-full min-w-0 flex-1" role="img" aria-label={`Voice ${state}`} data-testid="voice-roots-waveform" preserveAspectRatio="xMidYMid meet">
      <g stroke={color} strokeWidth="1.6" fill="none" strokeLinecap="round" opacity={active ? 0.95 : 0.55}>
        <path d="M8 22 C 34 14, 52 30, 78 22" />
        <path d="M14 22 C 36 26, 54 16, 78 21" opacity="0.7" />
        <path d="M30 20 C 40 12, 52 12, 62 18" opacity="0.6" />
        <path d="M212 22 C 186 14, 168 30, 142 22" />
        <path d="M206 22 C 184 26, 166 16, 142 21" opacity="0.7" />
        <path d="M190 20 C 180 12, 168 12, 158 18" opacity="0.6" />
      </g>
      <g fill={color}>
        {heights.map((h, i) => {
          const height = Math.max(4, h * boost * (state === "thinking" ? 0.55 : 1));
          return <rect key={i} x={88 + i * 7} y={22 - height / 2} width="3.6" height={height} rx="1.8" className={active ? "animate-pulse" : undefined} style={active ? { animationDelay: `${i * 90}ms` } : undefined} />;
        })}
      </g>
    </svg>
  );
}

interface VoiceBarProps { onClose: () => void; onHide?: () => void; }

export function VoiceBar({ onClose }: VoiceBarProps) {
  const { voiceState, voiceOutputState, isMuted, toggleMute, errorMessage, startVoice, exitConversation, interrupt, transcript, micLevel } = useVoiceSession();
  const connecting = voiceState === "requesting_permission" || voiceState === "connecting";
  const failed = voiceState === "error" || voiceState === "permission_denied";
  const speaking = voiceState === "assistant_speaking" || voiceOutputState === "speaking";
  const state: VoiceBarState = failed ? "error" : connecting ? "connecting" : isMuted ? "muted" : speaking ? "speaking" : voiceState === "processing" || voiceState === "sending" ? "thinking" : voiceState === "listening" || voiceState === "user_speaking" ? "listening" : "idle";
  const statusWord = failed ? "Error" : connecting ? "Connecting…" : isMuted ? "Muted" : state === "speaking" ? "Speaking — tap to interrupt" : state === "thinking" ? "Thinking" : state === "listening" ? "Listening" : "Voice";
  const btn = "flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-bold transition hover:bg-black/5 touch-manipulation";
  return (
    <div className="relative w-full px-0 pb-1.5" data-testid="voice-bar-anchor">
      <div className="relative flex w-full items-center gap-2 rounded-full border px-3 py-1.5" style={{ borderColor: "var(--studio-border-strong)", backgroundColor: "var(--studio-elevated)", minHeight: 58 }} data-testid="voice-bar" role="group" aria-label="Voice conversation" onClick={speaking ? () => interrupt() : undefined}>
        <div className="min-w-0 shrink-0">
          <div className="text-[12px] font-bold leading-tight" style={{ color: failed ? "#ef4444" : "var(--text-main)" }} role={failed ? "alert" : "status"} aria-live="polite" data-testid="voice-bar-status">{statusWord}</div>
          {transcript ? (
            <div className="max-w-[34vw] truncate text-[11px] leading-tight sm:max-w-xs" style={{ color: "var(--text-muted)" }} data-testid="voice-bar-transcript">{transcript}</div>
          ) : failed ? (
            <div className="max-w-[34vw] truncate text-[11px] leading-tight sm:max-w-xs" style={{ color: "var(--text-muted)" }}>{errorMessage ?? "Voice stopped. Tap Retry or type instead."}</div>
          ) : null}
        </div>
        <RootsWaveform state={state} level={micLevel} />
        {failed ? (
          <button type="button" onClick={(e) => { e.stopPropagation(); void startVoice({ conversation: true }); }} className={btn} style={{ borderColor: "var(--studio-border-strong)", color: "var(--text-primary)" }} data-testid="voice-bar-retry"><RotateCcw size={14} className="pointer-events-none" /> Retry</button>
        ) : (
          <button type="button" onClick={(e) => { e.stopPropagation(); toggleMute(); }} className={btn} style={{ borderColor: "var(--studio-border-strong)", color: isMuted ? "#e3b341" : "var(--text-primary)" }} aria-label={isMuted ? "Unmute microphone" : "Mute microphone"} aria-pressed={isMuted} data-testid="voice-bar-mute">{isMuted ? <MicOff size={14} className="pointer-events-none" /> : <Mic size={14} className="pointer-events-none" />}{isMuted ? "Unmute" : "Mute"}</button>
        )}
        <button type="button" onClick={(e) => { e.stopPropagation(); exitConversation?.(); onClose(); }} className={btn} style={{ borderColor: "rgba(239,68,68,0.4)", color: "#ef4444" }} aria-label="End voice session" data-testid="voice-bar-end"><X size={14} className="pointer-events-none" /> End</button>
      </div>
    </div>
  );
}

export const VoiceOrbPanel = VoiceBar;
export function VoiceMiniOrb({ onRestore }: { state?: string; onRestore: () => void }) {
  return (
    <div className="relative w-full py-1">
      <button type="button" onClick={onRestore} className="flex min-h-11 w-full items-center rounded-full border px-3 touch-manipulation" style={{ borderColor: "var(--studio-border-strong)", backgroundColor: "var(--studio-elevated)" }} aria-label="Show voice bar" data-testid="voice-mini-bar"><RootsWaveform state="listening" /></button>
    </div>
  );
}
