"use client";

/**
 * ComposerStatusHeader — the C+ integrated status header
 * (Larry, 2026-12-19; his option-C pick refined to C+).
 *
 * ONE status row inside the composer box, hidden when idle. It is
 * the only status surface left in Studio chat: the chat Thinking
 * card, the composer recording strip, and the Operator header line
 * were all deleted in its favor, because three surfaces kept
 * contradicting each other (a strip reading "Operator · Complete"
 * over a failed run). State comes from deriveComposerStatus over
 * the existing sources — this component only presents it.
 *
 * Settled states (Pro HD reference):
 * - Listening: green live waveform + "Listening… speak now" + Stop
 * - Thinking: purple animated dots + elapsed timer + Stop
 * - Speaking: purple reactive mark + "Speaking…" + Stop
 * - Building: green moving progress line (indeterminate — no fake
 *   percentages) + timer + Stop
 * - Completed: green "Done", fades after 3 seconds
 * - Failed: red "Couldn't respond." + the plain reason, Retry + ×
 * - Paused (voice conversation): the session's mic status line
 */

import { useEffect, useRef, useState } from "react";
import { Check, Pause, RotateCcw, X } from "lucide-react";
import type { ComposerStatus } from "../lib/composer-status";

const PURPLE = "#A855F7";
const GREEN = "#22C55E";
const RED = "#EF4444";

export interface ComposerStatusHeaderProps {
  status: ComposerStatus;
  /** Live mic level 0..1 for the listening waveform. */
  micLevel?: number;
  /** Elapsed recording seconds for the listening row. */
  recordingSeconds?: number;
  /** Speaking sub-label: the active voice preset's name. */
  voiceName?: string | null;
  onRetry?: () => void;
  onDismissError?: () => void;
  onStopListening?: () => void;
  /** Aria label for the listening Stop (send vs conversation). */
  stopListeningLabel?: string;
  /**
   * Dictation only: discard the in-progress recording instead of
   * finalizing it. The old strip carried Cancel beside Stop; the
   * header keeps it for one-shot dictation (conversation mode's
   * single Stop exits the conversation, per the Pro HD header).
   */
  onCancelRecording?: () => void;
  onStopSpeaking?: () => void;
  onStopThinking?: () => void;
  onStopBuilding?: () => void;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function StopButton({
  onClick,
  label,
  ariaLabel,
  testId,
}: {
  onClick?: () => void;
  label: string;
  ariaLabel: string;
  testId?: string;
}) {
  if (!onClick) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      className="h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-[11px] font-black transition hover:bg-black/5"
      style={{ color: "#e3b341" }}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {label}
    </button>
  );
}

export default function ComposerStatusHeader({
  status,
  micLevel = 0,
  recordingSeconds = 0,
  voiceName = null,
  onRetry,
  onDismissError,
  onStopListening,
  stopListeningLabel = "Stop",
  onCancelRecording,
  onStopSpeaking,
  onStopThinking,
  onStopBuilding,
}: ComposerStatusHeaderProps) {
  const kind = status.kind;

  // Completed: shown for 3s after an active state settles back to
  // idle WITHOUT failing (a failure replaces it — never "Done" over
  // an error).
  const [showCompleted, setShowCompleted] = useState(false);
  const wasActiveRef = useRef(false);
  useEffect(() => {
    if (
      kind === "thinking" ||
      kind === "building" ||
      kind === "listening" ||
      kind === "speaking"
    ) {
      wasActiveRef.current = true;
      setShowCompleted(false);
      return;
    }
    if (kind === "failed") {
      wasActiveRef.current = false;
      setShowCompleted(false);
      return;
    }
    if (kind === "idle" && wasActiveRef.current) {
      wasActiveRef.current = false;
      setShowCompleted(true);
      const timer = window.setTimeout(() => setShowCompleted(false), 3000);
      return () => window.clearTimeout(timer);
    }
  }, [kind]);

  // Elapsed timer for Thinking / Building.
  const [elapsedMs, setElapsedMs] = useState(0);
  const startRef = useRef<number | null>(null);
  useEffect(() => {
    if (kind === "thinking" || kind === "building") {
      if (startRef.current === null) startRef.current = Date.now();
      const id = window.setInterval(
        () => setElapsedMs(Date.now() - (startRef.current ?? Date.now())),
        500,
      );
      return () => window.clearInterval(id);
    }
    startRef.current = null;
    setElapsedMs(0);
  }, [kind]);

  if (kind === "idle" && !showCompleted) return null;

  const rowClass =
    "order-first flex h-9 w-full flex-none items-center gap-2 overflow-hidden px-1 text-[12px] font-semibold";

  if (kind === "idle" && showCompleted) {
    return (
      <div className={rowClass} data-testid="composer-status-header" data-state="completed" role="status">
        <Check size={15} style={{ color: GREEN }} aria-hidden />
        <span style={{ color: GREEN }}>Done</span>
      </div>
    );
  }

  switch (status.kind) {
    case "failed":
      return (
        <div
          className={rowClass}
          data-testid="composer-status-header"
          data-state="failed"
          role="alert"
        >
          <span className="shrink-0" style={{ color: RED }}>
            Couldn&rsquo;t respond.
          </span>
          {/* The rejected-send reason lives here now (it was the red
              banner above the composer) — one error, in one place. */}
          <span
            className="min-w-0 flex-1 truncate font-medium"
            style={{ color: RED }}
            data-testid="composer-send-error"
            title={status.detail}
          >
            {status.detail}
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11px] font-black transition hover:bg-black/5"
              style={{ color: RED }}
              aria-label="Retry sending"
              data-testid="composer-status-retry"
            >
              <RotateCcw size={12} aria-hidden />
              Retry
            </button>
          )}
          {onDismissError && (
            <button
              type="button"
              onClick={onDismissError}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-full transition hover:bg-black/5"
              style={{ color: RED }}
              aria-label="Dismiss error"
              data-testid="composer-status-dismiss"
            >
              <X size={13} className="pointer-events-none" aria-hidden />
            </button>
          )}
        </div>
      );
    case "listening":
      return (
        <div className={rowClass} data-testid="composer-status-header" data-state="listening" role="status" aria-live="polite">
          <span className="flex items-end gap-0.5" aria-hidden>
            {[0, 1, 2, 3, 4].map((i) => {
              const levelHeight = Math.max(3, Math.round(micLevel * 14));
              const height =
                i === 2
                  ? levelHeight
                  : Math.max(3, Math.round(levelHeight * (0.5 + Math.abs(Math.sin(Date.now() / 200 + i)) * 0.5)));
              return (
                <span
                  key={i}
                  className="inline-block w-1 rounded-full transition-all"
                  style={{ height: `${height}px`, backgroundColor: GREEN }}
                />
              );
            })}
          </span>
          <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-primary)" }}>
            Listening&hellip; speak now
          </span>
          <span className="shrink-0 tabular-nums" style={{ color: "var(--text-muted)" }}>
            {String(Math.floor(recordingSeconds / 60)).padStart(2, "0")}:
            {String(recordingSeconds % 60).padStart(2, "0")}
          </span>
          {onCancelRecording && (
            <button
              type="button"
              onClick={onCancelRecording}
              className="h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-[11px] font-bold transition hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Cancel recording"
            >
              Cancel
            </button>
          )}
          <StopButton
            onClick={onStopListening}
            label="Stop"
            ariaLabel={stopListeningLabel}
            testId="voice-conversation-stop"
          />
        </div>
      );
    case "speaking":
      return (
        <div className={rowClass} data-testid="composer-status-header" data-state="speaking" role="status" aria-live="polite">
          <span className="relative flex h-3 w-3 shrink-0 items-center justify-center" aria-hidden>
            <span className="absolute h-3 w-3 animate-ping rounded-full" style={{ backgroundColor: "rgba(168,85,247,0.4)" }} />
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: PURPLE }} />
          </span>
          <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-primary)" }}>
            Speaking&hellip;
            {voiceName ? (
              <span className="font-medium" style={{ color: "var(--text-muted)" }}>
                {" "}&middot; {voiceName}
              </span>
            ) : null}
          </span>
          <StopButton onClick={onStopSpeaking} label="Stop" ariaLabel="Stop speaking" />
        </div>
      );
    case "thinking":
      return (
        <div className={rowClass} data-testid="composer-status-header" data-state="thinking" role="status" aria-live="polite">
          <span className="flex shrink-0 items-center gap-1" aria-hidden>
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="litt-loading-dot"
                style={{ backgroundColor: PURPLE, animationDelay: `${i * 0.15}s` }}
              />
            ))}
          </span>
          <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-primary)" }}>
            {status.label}
          </span>
          <span className="shrink-0 tabular-nums" style={{ color: "var(--text-muted)" }}>
            {formatElapsed(elapsedMs)}
          </span>
          <StopButton onClick={onStopThinking} label="Stop" ariaLabel="Stop response" />
        </div>
      );
    case "building":
      return (
        <div className={rowClass} data-testid="composer-status-header" data-state="building" role="status" aria-live="polite">
          <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-primary)" }}>
            {status.label}
          </span>
          <span
            className="relative h-1.5 w-20 shrink-0 overflow-hidden rounded-full"
            style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 18%, transparent)" }}
            role="progressbar"
            aria-label="Building in progress"
          >
            <span className="litt-loading-bar block h-full rounded-full" style={{ backgroundColor: GREEN }} />
          </span>
          <span className="shrink-0 tabular-nums" style={{ color: "var(--text-muted)" }}>
            {formatElapsed(elapsedMs)}
          </span>
          <StopButton onClick={onStopBuilding} label="Stop" ariaLabel="Stop build" />
        </div>
      );
    case "paused":
      return (
        <div className={rowClass} data-testid="composer-status-header" data-state="paused" role="status" aria-live="polite">
          <Pause size={13} className="shrink-0" style={{ color: "var(--text-muted)" }} aria-hidden />
          <span
            className="min-w-0 flex-1 truncate font-medium"
            style={{ color: "var(--text-muted)" }}
            data-testid="mic-status-line"
          >
            {status.detail}
          </span>
        </div>
      );
    default:
      return null;
  }
}
