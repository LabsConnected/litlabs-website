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
  compact: _compact = false,
}: WorkPeekCardProps) {
  void _compact;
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
    const id = window.setInterval(() => setNowMs(Date.now()), 400);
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
  const movingPhrases = ["Working on it", "Checking the project", "Building the next piece", "Verifying as it goes"];
  const movingPhrase = movingPhrases[Math.floor(elapsedSec / 3) % movingPhrases.length];
  const dots = ".".repeat(1 + (Math.floor(nowMs / 400) % 3));
  const detailLine =
    approvalPhase === "executing" && isDeployGate
      ? "Publishing your site. This finishes or fails on its own — you will see the result here."
      : kind === "approval"
      ? (pendingApproval?.reason ?? "LiTT needs your approval to continue.")
      : kind === "done"
        ? changesSummary
          ? `${changesSummary.added + changesSummary.modified + changesSummary.deleted + changesSummary.renamed} file change(s) — view the result.`
          : "LiTT finished. View the result when you are ready."
        : (plainDetail ?? `${movingPhrase}${dots}`);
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
      className="pointer-events-auto relative flex h-[52px] w-full max-w-[calc(100vw-24px)] shrink-0 items-center gap-2 overflow-hidden rounded-full border px-3 shadow-2xl"
      style={{ backgroundColor: "var(--studio-elevated)", borderColor: "var(--color-accent)", boxShadow: "0 10px 28px rgba(0,0,0,0.42)" }}
      data-testid="work-peek-card"
      data-variant={variant}
      role="region"
      aria-label="LiTT work window"
    >
      {isRunning && <span aria-hidden className="absolute bottom-0 left-0 h-[3px] w-1/3 animate-[workpeek-slide_1.2s_ease-in-out_infinite] rounded-full" style={{ backgroundColor: "var(--color-accent)" }} />}
      <style>{`@keyframes workpeek-slide{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}`}</style>
      <KindIcon size={14} style={{ color: "var(--color-accent)" }} className={isRunning ? "animate-pulse shrink-0" : "shrink-0"} aria-hidden />
      <span className="shrink-0 text-[11px] font-black" style={{ color: "var(--text-main)" }}>{headline}</span>
      <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: "var(--text-muted)" }} data-testid="work-peek-detail" data-kind={kind}>{detailLine}</span>
      <span className="sr-only" data-testid="work-peek-status">{statusLine}</span>
      {progressLine && <span className="shrink-0 text-[10px] font-bold" style={{ color: "var(--text-secondary)" }} data-testid="work-peek-progress">{progressLine}</span>}
      {showAutoPopupsSwitch && <span className="hidden shrink-0 min-[430px]:block"><AutoPopupsSwitch labelId="work-peek-auto-label" /></span>}
      <button type="button" onClick={onExpand} className="flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-black" style={{ backgroundColor: "var(--color-accent)", color: "var(--on-accent, #fff)" }} data-testid="work-peek-open">
        <Maximize2 size={12} className="pointer-events-none" />
        {kind === "approval" ? "Review approval" : kind === "done" ? "View result" : "Open"}
      </button>
      <button type="button" onClick={onClose} className="grid h-8 w-8 shrink-0 place-items-center rounded-full hover:bg-black/5" style={{ color: "var(--text-muted)" }} aria-label="Dismiss work peek" title="Dismiss for this run" data-testid="work-peek-close">
        <X size={13} className="pointer-events-none" />
      </button>
    </div>
  );
}
