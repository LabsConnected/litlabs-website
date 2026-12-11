"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  XCircle,
  Loader2,
  GitBranch,
  Edit3,
  Shield,
  Circle,
  PanelRightClose,
  AlertTriangle,
  RotateCcw,
  Eye,
  EyeOff,
  Trash2,
} from "lucide-react";
import {
  approvalForConversation,
  customerToolLabel,
  useExecutionStore,
  type ExecutionEvent,
  type ExecutionPhase,
} from "../stores/useExecutionStore";
import { toolActivityDotColor } from "./ExecutionBlock";
import { deriveApprovalDetailsForTool } from "./ApprovalCard";
import type {
  RunOutcome,
  ToolActivityRecord,
} from "../lib/last-run-outcome";
import { useStudioRuntime } from "../context/LiTTRuntimeContext";
import { runtimeFreshnessLabel } from "@/lib/projects/runtime-state";

/* ─────────────────────────────────────────────────────────────────
 * LiTTLiveActivity — right-side panel showing real agent execution.
 *
 * Consumes useExecutionStore, which is fed by real SSE events from
 * the agent loop. No fabricated activity. Shows the full lifecycle:
 *   Planning → Inspecting → Reading → Editing → Running → Testing
 *   → Verifying → Complete/Failed
 *
 * Activity rows are actionable: clicking a file opens Code, clicking
 * a diff opens Changes, clicking a check opens its output.
 * ───────────────────────────────────────────────────────────────── */

interface LiTTLiveActivityProps {
  onClose?: () => void;
  /** Called when a file is clicked — should open Code view with that file. */
  onOpenFile?: (filePath: string) => void;
  /** Called when a diff is clicked — should open Changes/diff view. */
  onOpenDiff?: (diff: string) => void;
  /** Called when a check output is clicked — should open terminal/check output. */
  onOpenCheck?: (checkId: string, output?: string) => void;
  /** Called when terminal should open. */
  onOpenTerminal?: () => void;
  /** Called when an approval should be resolved. */
  onResolveApproval?: (decision: "approved" | "rejected") => void;
  /**
   * ACC-06a item 4: the conversation this panel is showing. The
   * store's approval gate renders here ONLY when it belongs to this
   * conversation — another project's gate never mounts in this
   * session. Absent (legacy mounts) keeps unbound-gate behavior.
   */
  conversationId?: string | null;
  /** Called when the user clicks Stop while LiTT is running. */
  onStop?: () => void;
  /** Called when the user clicks Rollback to the last checkpoint. */
  onRollback?: () => void;
  /**
   * The most recent settled run's recorded activity, derived by the
   * parent from the persisted conversation. The execution store is
   * live-only: after a reload it is empty and this panel would claim
   * "No activity yet" even when a run happened and failed. When live
   * events exist they always win — this is a fallback, never a merge.
   */
  lastRun?: {
    outcome: RunOutcome;
    records: ToolActivityRecord[];
  } | null;
}

const PHASE_CONFIG: Record<ExecutionPhase, { label: string; icon: typeof Activity; color: string }> = {
  idle: { label: "Idle", icon: Circle, color: "var(--text-muted)" },
  planning: { label: "Planning", icon: Activity, color: "var(--spark-primary)" },
  inspecting: { label: "Inspecting", icon: Eye, color: "var(--spark-primary)" },
  editing: { label: "Editing", icon: Edit3, color: "var(--litt-primary)" },
  testing: { label: "Testing", icon: CheckCircle2, color: "#e3b341" },
  verifying: { label: "Verifying", icon: Shield, color: "var(--litt-primary)" },
  done: { label: "Complete", icon: CheckCircle2, color: "var(--litt-primary)" },
  failed: { label: "Needs verification", icon: XCircle, color: "var(--error)" },
  cancelled: { label: "Cancelled", icon: XCircle, color: "var(--error)" },
  awaiting_approval: { label: "Approval needed", icon: AlertTriangle, color: "#e3b341" },
  awaiting_input: { label: "Awaiting input", icon: AlertTriangle, color: "#e3b341" },
  // Station Control bridge (§9) — additive entries for the new phases.
  researching: { label: "Researching", icon: Eye, color: "var(--spark-primary)" },
  reading: { label: "Reading sources", icon: Eye, color: "var(--spark-primary)" },
  answering: { label: "Answering", icon: Eye, color: "var(--spark-primary)" },
  creating: { label: "Creating", icon: Edit3, color: "var(--litt-primary)" },
  browsing: { label: "Browsing", icon: Eye, color: "var(--spark-primary)" },
  running: { label: "Running", icon: Activity, color: "#e3b341" },
  deploying: { label: "Deploying", icon: Loader2, color: "var(--litt-primary)" },
};

export default function LiTTLiveActivity({
  onClose,
  onOpenFile,
  onOpenDiff,
  onOpenCheck,
  onOpenTerminal,
  onResolveApproval,
  conversationId,
  onStop,
  onRollback,
  lastRun,
}: LiTTLiveActivityProps) {
  const events = useExecutionStore((s) => s.events);
  const phase = useExecutionStore((s) => s.phase);
  const isRunning = useExecutionStore((s) => s.isRunning);
  // ACC-06a item 4: scope the store gate to this panel's
  // conversation — another project's gate never renders here.
  const pendingApproval = approvalForConversation(
    useExecutionStore((s) => s.pendingApproval),
    conversationId,
  );
  const approvalPhase = useExecutionStore((s) => s.approvalPhase);
  const approvalError = useExecutionStore((s) => s.approvalError);
  const checkpoint = useExecutionStore((s) => s.checkpoint);
  const changesSummary = useExecutionStore((s) => s.changesSummary);
  const collapseEvent = useExecutionStore((s) => s.collapseEvent);
  const collapseLowLevel = useExecutionStore((s) => s.collapseLowLevel);
  const clearEvents = useExecutionStore((s) => s.clearEvents);

  // Canonical RuntimeStore from terminal-server (Socket.IO)
  // This is the SAME state that PowerShell `litt runtime` sees.
  const { state: runtimeState, freshness, connected: runtimeConnected } = useStudioRuntime();
  const runtimeActiveCmd = runtimeState?.activeCommand ?? null;
  const runtimeLastResult = runtimeState?.lastResult ?? null;
  const runtimeRunId = runtimeActiveCmd?.runId ?? runtimeLastResult?.runId ?? null;
  const runtimeHeartbeat = runtimeState?.heartbeat ?? null;

  const [elapsed, setElapsed] = useState(0);
  const [hideLowLevel, setHideLowLevel] = useState(false);
  const [collapsedAll, setCollapsedAll] = useState(true);

  // Track elapsed time while running
  useEffect(() => {
    if (!isRunning) return;
    const startTs = events[0]?.ts ?? Date.now();
    const interval = setInterval(() => {
      setElapsed(Date.now() - startTs);
    }, 100);
    return () => clearInterval(interval);
  }, [isRunning, events]);

  // Auto-collapse low-level ops when run finishes
  useEffect(() => {
    if (!isRunning && events.length > 0) {
      collapseLowLevel();
    }
  }, [isRunning, events.length, collapseLowLevel]);

  const visibleEvents = useMemo(() => {
    let list = events;
    if (hideLowLevel) list = list.filter((e) => !e.lowLevel);
    if (collapsedAll) list = list.map((e) => ({ ...e, collapsed: true }));
    return list;
  }, [events, hideLowLevel, collapsedAll]);

  const phaseCfg = PHASE_CONFIG[phase] ?? PHASE_CONFIG.idle;
  const PhaseIcon = phaseCfg.icon;

  // Group consecutive tool operations for cleaner display
  const completedSteps = events.filter(
    (e) => e.type === "tool_result" || e.type === "tool_error" || e.type === "build_result",
  ).length;
  const failedSteps = events.filter(
    (e) => e.type === "tool_error" || (e.type === "build_result" && e.success === false),
  ).length;

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      data-testid="litt-live-activity"
    >
      {/* ── Header ── */}
      <div
        className="flex shrink-0 items-center justify-between border-b px-3 py-2"
        style={{ borderColor: "var(--studio-border)" }}
      >
        <div className="flex items-center gap-2">
          <div className="relative">
            <PhaseIcon
              size={14}
              style={{ color: phaseCfg.color }}
              className={`pointer-events-none ${isRunning ? "animate-pulse" : ""}`}
            />
            {isRunning && (
              <span
                className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full animate-pulse"
                style={{ backgroundColor: phaseCfg.color, boxShadow: `0 0 4px ${phaseCfg.color}` }}
                aria-hidden
              />
            )}
          </div>
          <span
            className="text-[10px] font-black uppercase tracking-[0.18em]"
            style={{ color: "var(--text-secondary)" }}
          >
            LiTT Live
          </span>
        </div>
        <div className="flex items-center gap-2">
          {isRunning && (
            <span
              className="text-[9px] font-bold tabular-nums"
              style={{ color: "var(--text-muted)" }}
            >
              {(elapsed / 1000).toFixed(1)}s
            </span>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="grid h-7 w-7 place-items-center rounded-md hover:bg-white/10"
              style={{ color: "var(--text-muted)" }}
              aria-label="Hide LiTT Live Activity"
              title="Hide panel"
              data-testid="litt-live-close"
            >
              <PanelRightClose size={14} />
            </button>
          )}
        </div>
      </div>

      {/* ── Status Bar ── */}
      <div
        className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
        style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}
      >
        <span
          className="flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[9px] font-bold"
          style={{
            color: phaseCfg.color,
            borderColor: `${phaseCfg.color}40`,
            backgroundColor: `${phaseCfg.color}10`,
          }}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${isRunning ? "animate-pulse" : ""}`}
            style={{ backgroundColor: phaseCfg.color, boxShadow: `0 0 4px ${phaseCfg.color}` }}
            aria-hidden
          />
          {phaseCfg.label}
        </span>
        {completedSteps > 0 && (
          <span
            className="text-[9px] font-bold"
            style={{ color: "var(--text-muted)" }}
          >
            {completedSteps} step{completedSteps !== 1 ? "s" : ""}
            {failedSteps > 0 && (
              <span style={{ color: "var(--error)" }}> · {failedSteps} failed</span>
            )}
          </span>
        )}
        {changesSummary && (changesSummary.modified + changesSummary.added + changesSummary.deleted + changesSummary.renamed) > 0 && (
          <span
            className="ml-auto flex items-center gap-1 text-[9px] font-bold"
            style={{ color: "var(--litt-primary)" }}
            title={[
              changesSummary.added > 0 ? `${changesSummary.added} created` : null,
              changesSummary.modified > 0 ? `${changesSummary.modified} modified` : null,
              changesSummary.deleted > 0 ? `${changesSummary.deleted} deleted` : null,
              changesSummary.renamed > 0 ? `${changesSummary.renamed} renamed` : null,
            ].filter(Boolean).join(" · ")}
          >
            <Edit3 size={9} className="pointer-events-none" />
            {changesSummary.modified + changesSummary.added + changesSummary.deleted + changesSummary.renamed} change{(changesSummary.modified + changesSummary.added + changesSummary.deleted + changesSummary.renamed) !== 1 ? "s" : ""}
          </span>
        )}
        {/* Stop control — visible while LiTT is running */}
        {isRunning && onStop && (
          <button
            type="button"
            onClick={onStop}
            className="ml-auto flex items-center gap-1 rounded-md border px-2 py-0.5 text-[9px] font-bold transition hover:bg-white/10"
            style={{
              borderColor: "var(--error)40",
              backgroundColor: "var(--error)10",
              color: "var(--error)",
            }}
            aria-label="Stop LiTT"
            title="Stop execution"
            data-testid="litt-live-stop"
          >
            <span className="h-2 w-2 rounded-[2px]" style={{ backgroundColor: "var(--error)" }} aria-hidden />
            Stop
          </button>
        )}
        {/* Rollback control — visible when a checkpoint exists and not running */}
        {!isRunning && checkpoint && onRollback && (
          <button
            type="button"
            onClick={onRollback}
            className="ml-auto flex items-center gap-1 rounded-md border px-2 py-0.5 text-[9px] font-bold transition hover:bg-white/10"
            style={{
              borderColor: "var(--studio-border-strong)",
              backgroundColor: "var(--studio-card)",
              color: "var(--text-secondary)",
            }}
            aria-label="Rollback to checkpoint"
            title={`Rollback to ${checkpoint.label}`}
            data-testid="litt-live-rollback"
          >
            <RotateCcw size={9} className="pointer-events-none" />
            Rollback
          </button>
        )}
      </div>

      {/* ── Canonical Runtime Status (from terminal-server RuntimeStore) ── */}
      {(runtimeRunId || runtimeActiveCmd || runtimeLastResult || !runtimeConnected) && (
        <div
          className="flex shrink-0 flex-col gap-1 border-b px-3 py-1.5"
          style={{ borderColor: "var(--studio-border)", backgroundColor: "rgba(139,92,246,0.04)" }}
          data-testid="litt-runtime-status"
        >
          {/* Run identity — shared with PowerShell `litt runtime` */}
          {runtimeRunId && (
            <div className="flex items-center gap-1.5">
              <span
                className="text-[8px] font-bold uppercase tracking-wider"
                style={{ color: "var(--text-muted)" }}
              >
                Run
              </span>
              <span
                className="text-[9px] font-bold tabular-nums"
                style={{ color: "var(--litt-primary)" }}
                data-testid="litt-runtime-runid"
              >
                {runtimeRunId}
              </span>
            </div>
          )}
          {/* Active command from canonical RuntimeStore */}
          {runtimeActiveCmd && (
            <div className="flex items-center gap-1.5">
              <Loader2 size={9} className="animate-spin pointer-events-none" style={{ color: "var(--litt-primary)" }} />
              <span className="text-[9px] font-bold" style={{ color: "var(--text-secondary)" }}>
                {runtimeActiveCmd.command}
              </span>
            </div>
          )}
          {/* Last result from canonical RuntimeStore */}
          {runtimeLastResult && !runtimeActiveCmd && (
            <div className="flex items-center gap-1.5">
              {runtimeLastResult.success ? (
                <CheckCircle2 size={9} className="pointer-events-none" style={{ color: "var(--litt-primary)" }} />
              ) : (
                <XCircle size={9} className="pointer-events-none" style={{ color: "var(--error)" }} />
              )}
              <span className="text-[9px] font-bold" style={{ color: "var(--text-secondary)" }}>
                {runtimeLastResult.command} · {runtimeLastResult.durationMs}ms
              </span>
            </div>
          )}
          {/* Heartbeat / connection freshness */}
          <div className="flex items-center gap-1.5">
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor: freshness === "fresh" ? "var(--litt-primary)" : freshness === "stale" ? "#e3b341" : "var(--error)",
                boxShadow: freshness === "fresh" ? "0 0 4px var(--litt-primary)" : "none",
              }}
              aria-hidden
            />
            {/* Human-readable status-feed freshness — the socket is a status
                feed, not the build pipe, so the label says what still works. */}
            <span
              className="text-[8px] font-bold tracking-wider"
              style={{ color: "var(--text-muted)" }}
            >
              {runtimeFreshnessLabel(freshness)}
              {runtimeHeartbeat && ` · hb:${runtimeHeartbeat.seq}`}
            </span>
          </div>
        </div>
      )}

      {/* ── Scrollable Activity Feed ── */}
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2 studio-scroll">
        {events.length === 0 ? (
          lastRun && !isRunning ? (
            <LastRunSummary outcome={lastRun.outcome} records={lastRun.records} />
          ) : (
            <EmptyState />
          )
        ) : (
          <>
            {/* Toolbar */}
            <div className="flex flex-wrap items-center gap-1 pb-1">
              <ToolButton
                icon={Trash2}
                label="Clear"
                title="Clear activity"
                onClick={clearEvents}
              />
              <ToolButton
                icon={collapsedAll ? ChevronDown : ChevronRight}
                label="Collapse"
                title="Collapse all"
                active={collapsedAll}
                onClick={() => setCollapsedAll((v) => !v)}
              />
              <ToolButton
                icon={hideLowLevel ? Eye : EyeOff}
                label={hideLowLevel ? "Show all" : "Hide noise"}
                title="Toggle low-level operations"
                active={hideLowLevel}
                onClick={() => setHideLowLevel((v) => !v)}
              />
            </div>

            {/* Pending Approval Card — same store gate as the chat card;
                phase/error flow through so a decision made in chat locks
                this card instead of leaving a stale actionable duplicate. */}
            {pendingApproval && (
              <ApprovalCard
                approval={pendingApproval}
                onResolve={onResolveApproval}
                phase={approvalPhase}
                error={approvalError}
              />
            )}

            {/* Checkpoint Banner */}
            {checkpoint && (
              <CheckpointBanner checkpoint={checkpoint} />
            )}

            {/* Activity Timeline */}
            <div className="flex flex-col gap-0.5">
              {visibleEvents.map((evt) => (
                <ActivityRow
                  key={evt.id}
                  event={evt}
                  onToggleCollapse={() => collapseEvent(evt.id)}
                  onOpenFile={onOpenFile}
                  onOpenDiff={onOpenDiff}
                  onOpenCheck={onOpenCheck}
                  onOpenTerminal={onOpenTerminal}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ── Last Run (persisted fallback) ──────────────────────────────── */
/**
 * The last settled run's recorded activity, shown when the live
 * execution store is empty (e.g. after a reload). These are the run's
 * factual per-step records from the persisted conversation — the same
 * records the transcript's Details expander shows — never a fabricated
 * live feed.
 */
function LastRunSummary({
  outcome,
  records,
}: {
  outcome: RunOutcome;
  records: ToolActivityRecord[];
}) {
  const failed = outcome === "failed";
  return (
    <div className="flex flex-col gap-1.5 py-3" data-testid="litt-last-run">
      <div className="flex items-center gap-1.5 px-1">
        {failed ? (
          <XCircle size={12} className="pointer-events-none shrink-0" style={{ color: "var(--error)" }} />
        ) : (
          <CheckCircle2 size={12} className="pointer-events-none shrink-0" style={{ color: "var(--litt-primary)" }} />
        )}
        <span className="text-[11px] font-bold" style={{ color: "var(--text-secondary)" }}>
          Last run · {failed ? "Failed" : "Completed"}
        </span>
      </div>
      <div className="px-1 text-[9px] leading-tight" style={{ color: "var(--text-muted)" }}>
        Recorded from the conversation. Live activity appears here while a run is in progress.
      </div>
      {records.length > 0 && (
        <ul className="flex flex-col gap-1">
          {records.map((record, index) => (
            <li
              key={`${record.toolId}-${index}`}
              className="flex items-start gap-1.5 px-1 text-[10px] leading-4"
              style={{ color: "var(--text-muted)" }}
            >
              <span
                className="mt-1 inline-block h-1 w-1 shrink-0 rounded-full"
                style={{ backgroundColor: toolActivityDotColor(record.success) }}
                aria-hidden
              />
              <span className="min-w-0 flex-1">{record.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ── Empty State ────────────────────────────────────────────────── */
function EmptyState() {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
      <div
        className="grid h-10 w-10 place-items-center rounded-full"
        style={{ backgroundColor: "var(--studio-border)" }}
      >
        <Activity size={18} style={{ color: "var(--text-muted)" }} className="pointer-events-none" />
      </div>
      <div className="text-[11px] font-bold" style={{ color: "var(--text-secondary)" }}>
        No activity yet
      </div>
      <div className="text-[9px] leading-tight" style={{ color: "var(--text-muted)" }}>
        Send a message to LiTT.<br />Real execution events will appear here.
      </div>
    </div>
  );
}

/* ── Approval Card ──────────────────────────────────────────────── */
/**
 * The Activity view of the SAME store gate the chat card renders. It
 * mirrors the chat card's decision state: the subject comes from the
 * frozen inputs (shared derivation with the canonical ApprovalCard),
 * and once a decision is in flight — wherever it was clicked — the
 * buttons lock and the status line shows the resume, so this surface
 * never offers a second, stale decision for a gate already decided.
 * Retry for a failed decision lives on the chat card.
 */
function ApprovalCard({
  approval,
  onResolve,
  phase = "idle",
  error = null,
}: {
  approval: { toolId: string; reason: string; pausedRunId?: string; inputs?: Record<string, unknown> };
  onResolve?: (decision: "approved" | "rejected") => void;
  phase?: "idle" | "submitting" | "executing" | "failed";
  error?: string | null;
}) {
  const details = deriveApprovalDetailsForTool(approval.toolId, approval.inputs);
  const buttonsDisabled = phase === "submitting" || phase === "executing" || phase === "failed";
  return (
    <div
      className="rounded-xl border p-2.5"
      style={{
        borderColor: "#e3b34140",
        backgroundColor: "#e3b34108",
      }}
    >
      <div className="flex items-center gap-2 pb-1.5">
        <AlertTriangle size={14} style={{ color: "#e3b341" }} className="pointer-events-none shrink-0" />
        <span className="text-[10px] font-black uppercase tracking-wider" style={{ color: "#e3b341" }}>
          Approval Required
        </span>
      </div>
      <div className="text-[10px] leading-tight pb-2" style={{ color: "var(--text-secondary)" }}>
        <span className="font-bold">{customerToolLabel(approval.toolId)}</span>
        <div className="pt-0.5" style={{ color: "var(--text-muted)" }}>{approval.reason}</div>
        {details.subject && (
          <div className="pt-0.5" style={{ color: "var(--text-secondary)" }}>
            {details.subject.label}: {details.subject.value}
          </div>
        )}
        {details.destination && (
          <div className="pt-0.5 font-mono" style={{ color: "var(--text-muted)" }}>
            → {details.destination}
          </div>
        )}
      </div>
      {phase === "submitting" && (
        <div className="pb-1.5 text-[10px] font-bold" style={{ color: "var(--text-secondary)" }}>
          Submitting approval…
        </div>
      )}
      {phase === "executing" && (
        <div className="pb-1.5 text-[10px] font-bold" style={{ color: "var(--text-secondary)" }}>
          Approved — running…
        </div>
      )}
      {phase === "failed" && (
        <div className="pb-1.5 text-[10px] font-bold" style={{ color: "#fca5a5" }} role="alert">
          Approval failed{error ? `: ${error}` : ""} — retry from the chat card.
        </div>
      )}
      {onResolve && (
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => onResolve("approved")}
            disabled={buttonsDisabled}
            className="flex-1 rounded-lg border px-2 py-1.5 text-[10px] font-bold transition hover:bg-white/10 disabled:opacity-40"
            style={{
              borderColor: "var(--litt-primary)40",
              backgroundColor: "var(--litt-primary)10",
              color: "var(--litt-primary)",
            }}
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => onResolve("rejected")}
            disabled={buttonsDisabled}
            className="flex-1 rounded-lg border px-2 py-1.5 text-[10px] font-bold transition hover:bg-white/10 disabled:opacity-40"
            style={{
              borderColor: "var(--error)40",
              backgroundColor: "var(--error)10",
              color: "var(--error)",
            }}
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

/* ── Checkpoint Banner ──────────────────────────────────────────── */
function CheckpointBanner({
  checkpoint,
}: {
  checkpoint: { label: string; gitSha: string };
}) {
  return (
    <div
      className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
      style={{
        borderColor: "var(--litt-primary)30",
        backgroundColor: "var(--litt-primary)06",
      }}
    >
      <GitBranch size={12} style={{ color: "var(--litt-primary)" }} className="pointer-events-none shrink-0" />
      <span className="text-[10px] font-bold" style={{ color: "var(--litt-primary)" }}>
        {checkpoint.label}
      </span>
      <span
        className="ml-auto rounded px-1.5 py-0.5 text-[8px] font-mono font-bold"
        style={{ color: "var(--text-muted)", backgroundColor: "var(--studio-border)" }}
      >
        {checkpoint.gitSha.slice(0, 7)}
      </span>
    </div>
  );
}

/* ── Activity Row ───────────────────────────────────────────────── */
function ActivityRow({
  event,
  onToggleCollapse,
  onOpenFile,
  onOpenDiff,
  onOpenCheck,
  onOpenTerminal,
}: {
  event: ExecutionEvent;
  onToggleCollapse: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenDiff?: (diff: string) => void;
  onOpenCheck?: (checkId: string, output?: string) => void;
  onOpenTerminal?: () => void;
}) {
  const cfg = getEventConfig(event);
  const Icon = cfg.icon;
  const timeStr = useMemo(() => {
    const d = new Date(event.ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }, [event.ts]);

  const hasDiagnostics = (event.diagnostics?.length ?? 0) > 0;
  const hasDetails = (event.diff || event.filePath || event.check || hasDiagnostics) && !event.collapsed;
  const isClickable = !!(
    (event.filePath && onOpenFile) ||
    (event.diff && onOpenDiff) ||
    (event.check && onOpenCheck)
  );

  return (
    <div
      className={`group flex items-start gap-2 rounded-md px-1.5 py-1 transition hover:bg-white/5 ${event.collapsed ? "opacity-60" : ""}`}
    >
      <span className="relative mt-0.5 shrink-0">
        <Icon
          size={12}
          strokeWidth={2}
          style={{ color: cfg.color }}
          className={`pointer-events-none ${cfg.spin ? "animate-spin" : ""}`}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => {
              if (event.filePath && onOpenFile) onOpenFile(event.filePath);
              else if (event.diff && onOpenDiff) onOpenDiff(event.diff);
              else if (event.check && onOpenCheck) onOpenCheck(event.check);
              else if (event.type === "tool_start" && event.toolId === "run_project_checks" && onOpenTerminal) onOpenTerminal();
              else onToggleCollapse();
            }}
            disabled={!isClickable && !event.collapsed && !hasDetails}
            className={`min-w-0 flex-1 text-left ${isClickable ? "cursor-pointer hover:underline" : "cursor-default"}`}
            title={isClickable ? `Open ${event.filePath ?? event.check ?? "details"}` : undefined}
          >
            <span
              className="text-[10px] font-bold truncate"
              style={{ color: "var(--text-primary)" }}
            >
              {event.summary}
            </span>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            {event.durationMs !== undefined && (
              <span className="text-[8px] font-medium tabular-nums" style={{ color: "var(--text-muted)" }}>
                {(event.durationMs / 1000).toFixed(1)}s
              </span>
            )}
            <span className="text-[8px] font-medium" style={{ color: "var(--text-muted)" }}>
              {timeStr}
            </span>
          </div>
        </div>
        {hasDetails && (
          <div className="text-[9px] leading-tight pt-0.5" style={{ color: "var(--text-muted)" }}>
            {event.filePath && (
              <span className="font-mono">{event.filePath}</span>
            )}
            {event.check && (
              <span>{event.success === false ? `${event.errorCount ?? 0} error${(event.errorCount ?? 0) !== 1 ? "s" : ""}` : "Passed"}</span>
            )}
            {hasDiagnostics && (
              <div className="mt-1 space-y-0.5" data-testid="execution-diagnostics">
                {event.diagnostics?.slice(0, 5).map((diagnostic, index) => (
                  <div key={`${diagnostic.file ?? "diagnostic"}-${diagnostic.line ?? 0}-${index}`} className="font-mono" style={{ color: diagnostic.severity === "error" ? "#ef4444" : "#e3b341" }}>
                    {diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ""}: ` : ""}{diagnostic.message}
                  </div>
                ))}
                {(event.diagnostics?.length ?? 0) > 5 && <div>+ {(event.diagnostics?.length ?? 0) - 5} more diagnostics</div>}
              </div>
            )}
            {event.diff && (
              <button
                type="button"
                onClick={() => onOpenDiff?.(event.diff!)}
                className="font-bold hover:underline"
                style={{ color: "var(--litt-primary)" }}
              >
                View diff →
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ── Event Config ───────────────────────────────────────────────── */
function getEventConfig(event: ExecutionEvent): {
  icon: typeof Activity;
  color: string;
  spin?: boolean;
} {
  switch (event.type) {
    case "phase":
      return { icon: Activity, color: "var(--spark-primary)", spin: event.phase === "planning" || event.phase === "inspecting" };
    case "tool_start":
      return { icon: Loader2, color: "var(--spark-primary)", spin: true };
    case "tool_result":
      return { icon: CheckCircle2, color: event.success ? "var(--litt-primary)" : "var(--error)" };
    case "tool_error":
      return { icon: XCircle, color: "var(--error)" };
    case "checkpoint":
      return { icon: GitBranch, color: "var(--litt-primary)" };
    case "build_start":
      return { icon: Loader2, color: "#e3b341", spin: true };
    case "build_result":
      return { icon: event.success ? CheckCircle2 : XCircle, color: event.success ? "var(--litt-primary)" : "var(--error)" };
    case "approval_required":
      return { icon: AlertTriangle, color: "#e3b341" };
    case "approval_resolved":
      return { icon: event.success ? CheckCircle2 : XCircle, color: event.success ? "var(--litt-primary)" : "var(--error)" };
    case "finished":
      return { icon: CheckCircle2, color: "var(--litt-primary)" };
    case "cancelled":
      return { icon: XCircle, color: "var(--error)" };
    case "reasoning":
      return { icon: Circle, color: "var(--text-muted)" };
    case "status":
      return { icon: Activity, color: "var(--text-secondary)" };
    case "model_routing":
      return { icon: GitBranch, color: event.fallbackFrom ? "#e3b341" : "var(--text-secondary)" };
    case "model_failed":
      return { icon: XCircle, color: "var(--error)" };
    case "repair_attempt":
      return { icon: RotateCcw, color: "#e3b341", spin: true };
    default:
      return { icon: Circle, color: "var(--text-muted)" };
  }
}

/* ── Tool Button ────────────────────────────────────────────────── */
function ToolButton({
  icon: Icon,
  label,
  title,
  active,
  onClick,
}: {
  icon: typeof Activity;
  label?: string;
  title: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={active}
      className="flex items-center gap-1 rounded-md border px-1.5 py-1 text-[9px] font-bold transition hover:bg-white/8"
      style={{
        borderColor: active ? "rgba(114,242,56,0.35)" : "var(--studio-border)",
        backgroundColor: active ? "rgba(114,242,56,0.08)" : "transparent",
        color: active ? "var(--litt-primary)" : "var(--text-secondary)",
      }}
    >
      <Icon size={11} className="pointer-events-none" />
      {label && <span>{label}</span>}
    </button>
  );
}
