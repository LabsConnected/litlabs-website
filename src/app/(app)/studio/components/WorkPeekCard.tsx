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

import { useEffect, useState } from "react";
import { Activity, CheckCircle2, Image as ImageIcon, Maximize2, Terminal, TriangleAlert, X } from "lucide-react";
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
  awaiting_approval: "Approval needed",
  awaiting_input: "Waiting for your reply",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};


/**
 * What kind of work the peek is showing (Larry, 2026-12-11): the PiP
 * is the live window into ALL of LiTT's work — terminal runs, image
 * making, builds/file writes, approvals, completion — derived from
 * the same execution-store feed the Activity panel reads, never a
 * fabricated status.
 */
export type WorkPeekKind =
  | "approval"
  | "terminal"
  | "image"
  | "build"
  | "browsing"
  | "done"
  | "failed"
  | "working";

export function deriveWorkPeekKind(input: {
  phase: ExecutionPhase;
  pendingApproval: unknown;
  latestToolId?: string;
  approvalPhase?: string;
}): WorkPeekKind {
  // Once the user has decided (submitting/executing) the gate is no
  // longer waiting on them — the peek shows the work, not the ask.
  const awaitingDecision =
    input.approvalPhase !== "submitting" && input.approvalPhase !== "executing";
  if (awaitingDecision && (input.pendingApproval || input.phase === "awaiting_approval")) return "approval";
  if (input.phase === "done") return "done";
  if (input.phase === "failed" || input.phase === "cancelled") return "failed";
  const tool = input.latestToolId ?? "";
  if (/^(web\.|browser\.|search\.)/.test(tool)) return "browsing";
  if (tool === "terminal.execute" || input.phase === "running") return "terminal";
  if (tool.startsWith("image.") || input.phase === "creating") return "image";
  if (
    input.phase === "editing" ||
    input.phase === "testing" ||
    input.phase === "deploying" ||
    /^(files\.|workspace\.write|site\.|build\.|test\.|lint\.|typecheck\.|apply_patch)/.test(tool)
  ) {
    return "build";
  }
  return "working";
}

const KIND_HEADLINES: Record<WorkPeekKind, string> = {
  approval: "Waiting for your approval",
  terminal: "Terminal",
  image: "Making image",
  build: "Building",
  browsing: "Browsing the web",
  done: "Done",
  failed: "Stopped",
  working: "Working",
};

interface WorkPeekCardProps {
  onExpand: () => void;
  onClose: () => void;
  /** Mobile: the peek carries the pop-up area's Auto pop-ups switch. */
  showAutoPopupsSwitch?: boolean;
  /** Mobile vs desktop anchoring; both render the same small PiP window. */
  variant?: "area" | "mobile";
  /** Narrower when sitting beside the live preview in one row. */
  compact?: boolean;
}

export default function WorkPeekCard({
  onExpand,
  onClose,
  showAutoPopupsSwitch = false,
  variant = "area",
  compact = false,
}: WorkPeekCardProps) {
  const phase = useExecutionStore((s) => s.phase);
  const isRunning = useExecutionStore((s) => s.isRunning);
  const pendingApproval = useExecutionStore((s) => s.pendingApproval);
  const approvalPhase = useExecutionStore((s) => s.approvalPhase);
  const events = useExecutionStore((s) => s.events);
  const changesSummary = useExecutionStore((s) => s.changesSummary);
  const currentStep = useExecutionStore((s) => s.currentStep);
  const runStartedAt = useExecutionStore((s) => s.runStartedAt);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);
  const elapsedSec = runStartedAt ? Math.max(0, Math.floor((nowMs - runStartedAt) / 1000)) : 0;
  const isDeployGate =
    pendingApproval?.toolId === "project.deploy" || pendingApproval?.toolId === "deploy.preview";
  const latestEvent = [...events].reverse().find((e) => e.summary?.trim());
  const latestToolEvent = [...events].reverse().find((e) => e.toolId);
  const kind = deriveWorkPeekKind({
    phase,
    pendingApproval,
    latestToolId: latestToolEvent?.toolId,
    approvalPhase,
  });
  // The status pill must never contradict the kind: a pending gate
  // read "Planning" for 12 minutes in the dog-grooming proof because
  // the pill followed the raw phase while the run waited on approval.
  const statusLine =
    kind === "approval"
      ? "Waiting for your approval"
      : approvalPhase === "executing"
        ? isDeployGate
          ? "Publishing…"
          : "Working…"
        : approvalPhase === "submitting"
          ? "Sending approval…"
          : (PHASE_LABELS[phase] ?? "Working…");
  const headline = KIND_HEADLINES[kind];
  const progressLine = isRunning
    ? `Step ${Math.max(1, currentStep)} · ${elapsedSec}s${elapsedSec >= 20 && kind !== "approval" ? " — still working, waiting on the model" : ""}`
    : null;
  const rawDetail = latestEvent?.summary?.trim();
  const plainDetail =
    rawDetail && /^(Excluded:|Provider|credential_|no_reliable|user_funded|litt_paid)/i.test(rawDetail)
      ? "LiTT is planning the next step in the target project."
      : rawDetail;
  const detailLine =
    approvalPhase === "executing" && isDeployGate
      ? "Publishing your site. This finishes or fails on its own — you will see the result here."
      : kind === "approval"
      ? (pendingApproval?.reason ?? "LiTT needs your approval to continue.")
      : kind === "done"
        ? changesSummary
          ? `${changesSummary.added + changesSummary.modified + changesSummary.deleted + changesSummary.renamed} file change(s) — view the result.`
          : "LiTT finished. View the result when you are ready."
        : (plainDetail ??
          "LiTT is working on your project. The full live view opens only when you ask.");
  const KindIcon =
    kind === "approval" || kind === "failed"
      ? TriangleAlert
      : kind === "terminal"
        ? Terminal
        : kind === "image"
          ? ImageIcon
          : kind === "done"
            ? CheckCircle2
            : Activity;

  return (
    <div
      className={
        compact
          ? "pointer-events-auto flex max-h-[190px] w-[144px] max-w-[calc(100vw-32px)] shrink-0 flex-col gap-1.5 overflow-hidden rounded-2xl border p-2.5 shadow-2xl"
          : variant === "mobile"
          ? "pointer-events-auto flex max-h-[160px] w-[176px] max-w-[calc(100vw-32px)] shrink-0 flex-col gap-1.5 overflow-hidden rounded-2xl border p-2.5 shadow-2xl"
          : "pointer-events-auto flex max-h-[160px] w-[192px] max-w-[calc(100vw-32px)] shrink-0 flex-col gap-1.5 overflow-hidden rounded-2xl border p-2.5 shadow-2xl"
      }
      style={{
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--color-accent)",
        boxShadow: "0 14px 36px rgba(0,0,0,0.48)",
      }}
      data-testid="work-peek-card"
      data-variant={variant}
      role="region"
      aria-label="LiTT work window"
    >
      <div
        className="-mx-2.5 -mt-2.5 flex min-h-8 items-center gap-1.5 border-b px-2.5 py-1"
        style={{
          borderColor: "var(--studio-border)",
          backgroundColor: "color-mix(in srgb, var(--color-accent) 10%, var(--studio-surface))",
        }}
        data-testid="work-peek-titlebar"
      >
        <KindIcon
          size={14}
          style={{ color: "var(--color-accent)" }}
          className={isRunning ? "animate-pulse" : undefined}
          aria-hidden
        />
        <span
          className="min-w-0 flex-1 break-words text-[10px] font-black uppercase leading-tight tracking-[0.08em]"
          style={{ color: "var(--text-main)" }}
        >
          {headline}
        </span>
        <span className="sr-only">LiTT work window</span>
        <span
          className="max-w-[92px] shrink rounded-full px-1.5 py-0.5 text-center text-[9px] font-bold leading-tight [overflow-wrap:anywhere]"
          style={{
            backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)",
            color: "var(--text-secondary)",
          }}
          data-testid="work-peek-status"
        >
          {statusLine}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-black/5"
          style={{ color: "var(--text-muted)", width: 32, height: 32, minWidth: 32, minHeight: 32, padding: 0 }}
          aria-label="Dismiss work peek"
          title="Dismiss for this run"
          data-testid="work-peek-close"
        >
          <X size={13} className="pointer-events-none" />
        </button>
      </div>
      <p
        className={kind === "done" ? "whitespace-normal break-words text-[11px] leading-4 [overflow-wrap:anywhere]" : "line-clamp-3 whitespace-normal break-words text-[11px] leading-4 [overflow-wrap:anywhere]"}
        style={{ color: "var(--text-muted)" }}
        data-testid="work-peek-detail"
        data-kind={kind}
      >
        {detailLine}
      </p>
      {progressLine && (
        <p className="text-[10px] font-bold leading-4" style={{ color: "var(--text-secondary)" }} data-testid="work-peek-progress">
          {progressLine}
        </p>
      )}
      <button
        type="button"
        onClick={onExpand}
        className="flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-[11px] font-black transition-all hover:opacity-90 active:scale-95"
        style={{
          backgroundColor: "var(--color-accent)",
          color: "var(--on-accent, #fff)",
          minHeight: 36,
        }}
        data-testid="work-peek-open"
      >
        <Maximize2 size={12} className="pointer-events-none" />
        {kind === "approval"
          ? "Review approval"
          : kind === "done"
            ? "View result"
            : kind === "terminal"
              ? "Open terminal output"
              : kind === "image"
                ? "Open live view"
                : "Open live view"}
      </button>
      {showAutoPopupsSwitch && (
        <div className="flex items-center gap-1.5 border-t pt-1.5" style={{ borderColor: "var(--studio-border)" }}>
          <div className="flex-1" />
          <AutoPopupsSwitch labelId="work-peek-auto-label" />
        </div>
      )}
    </div>
  );
}
