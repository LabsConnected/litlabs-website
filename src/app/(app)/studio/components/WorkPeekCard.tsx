"use client";

/**
 * WorkPeekCard — stage one of the two-stage pop-out system applied
 * to LiTT's work itself (Larry's design rulings, 2026-11-25; repair
 * 2026-12-05).
 *
 * The #1124 system shipped peeks ONLY for LiTT-driven Browser opens:
 * a peek appeared when chat routing emitted a browser intent, and
 * for nothing else. Ordinary work — reading files, editing,
 * building, checking — never emits a browser intent, so on the live
 * Studio no peek ever appeared while LiTT worked, on desktop or on
 * mobile (live proof, 2026-12-05). Larry's design keys the peek to
 * LiTT WORKING, full stop.
 *
 * This card is that work peek. The parent mounts it only while a
 * run is active and the pop-up rules allow it (Auto pop-ups on;
 * on desktop the area must also be visible). It shows the run's
 * real phase from the execution store — the same live feed the
 * Activity panel reads, never a fabricated status — and it NEVER
 * auto-expands: clicking Open is stage two (the full live view),
 * clicking Close dismisses the peek for the current run only.
 *
 * On mobile there is no separate area chrome, so the card carries
 * the area's own Auto pop-ups switch itself (showAutoPopupsSwitch).
 */

import { Activity, Maximize2, X } from "lucide-react";
import { useExecutionStore, type ExecutionPhase } from "../stores/useExecutionStore";
import { AutoPopupsSwitch } from "./PopupAreaControls";

const PHASE_LABELS: Record<ExecutionPhase, string> = {
  idle: "Working…",
  planning: "Planning",
  researching: "Researching",
  reading: "Reading",
  answering: "Answering",
  creating: "Creating",
  inspecting: "Inspecting",
  editing: "Editing",
  browsing: "Working in the browser",
  running: "Running commands",
  testing: "Testing",
  verifying: "Verifying",
  deploying: "Deploying",
  awaiting_approval: "Waiting for your approval",
  awaiting_input: "Waiting for your reply",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

interface WorkPeekCardProps {
  onExpand: () => void;
  onClose: () => void;
  /** Mobile: the peek carries the pop-up area's Auto pop-ups switch. */
  showAutoPopupsSwitch?: boolean;
  /** Mobile: stretch to the sheet width instead of the area's card width. */
  variant?: "area" | "mobile";
}

export default function WorkPeekCard({
  onExpand,
  onClose,
  showAutoPopupsSwitch = false,
  variant = "area",
}: WorkPeekCardProps) {
  const phase = useExecutionStore((s) => s.phase);
  const isRunning = useExecutionStore((s) => s.isRunning);
  const statusLine = PHASE_LABELS[phase] ?? "Working…";

  return (
    <div
      className={
        variant === "mobile"
          ? "m-2 flex w-[calc(100%-16px)] shrink-0 flex-col gap-2 rounded-xl border p-3 shadow-lg"
          : "m-2 flex w-[calc(100%-16px)] max-w-[320px] shrink-0 flex-col gap-2 rounded-xl border p-3 shadow-lg"
      }
      style={{
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border-strong)",
      }}
      data-testid="work-peek-card"
    >
      <div className="flex items-center gap-2">
        <Activity
          size={14}
          style={{ color: "var(--color-accent)" }}
          className={isRunning ? "animate-pulse" : undefined}
          aria-hidden
        />
        <span
          className="text-[11px] font-black uppercase tracking-[0.12em]"
          style={{ color: "var(--text-main)" }}
        >
          LiTT is working
        </span>
        <span
          className="rounded-full px-2 py-0.5 text-[10px] font-bold"
          style={{
            backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)",
            color: "var(--text-secondary)",
          }}
          data-testid="work-peek-status"
        >
          {statusLine}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
          style={{ color: "var(--text-muted)" }}
          aria-label="Dismiss work peek"
          title="Dismiss for this run"
          data-testid="work-peek-close"
        >
          <X size={13} className="pointer-events-none" />
        </button>
      </div>
      <p className="text-[11px] leading-4" style={{ color: "var(--text-muted)" }}>
        LiTT is working on your project. The full live view opens only when you ask.
      </p>
      <button
        type="button"
        onClick={onExpand}
        className="flex min-h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[11px] font-bold transition-all hover:opacity-90 active:scale-95"
        style={{
          backgroundColor: "var(--color-accent)",
          color: "var(--on-accent, #fff)",
        }}
        data-testid="work-peek-open"
      >
        <Maximize2 size={12} className="pointer-events-none" />
        Open live view
      </button>
      {showAutoPopupsSwitch && (
        <div className="flex items-center gap-2 border-t pt-2" style={{ borderColor: "var(--studio-border)" }}>
          <div className="flex-1" />
          <AutoPopupsSwitch labelId="work-peek-auto-label" />
        </div>
      )}
    </div>
  );
}
