"use client";

/**
 * MissionCards — compact operational state at the top of the Activity panel.
 *
 * Folds the "Plan" workspace tab into three collapsible cards:
 *   1. Mission     — live plan summary (agent, mode, model, phase, changes)
 *   2. Checkpoints — latest checkpoint with the rollback action
 *   3. Next actions — contextual hints + quick-action buttons
 *
 * All data comes from the same sources as StudioPlanSurface
 * (useExecutionStore, useStudioAgentStore, describeSourceRows).
 * No fabricated data — empty states where fields are unavailable.
 */

import { useRunCheckpoints } from "../hooks/useRunCheckpoints";
import { terminalHealthOf } from "@/lib/studio/terminal-health";
import { useState } from "react";
import type { ComponentType, CSSProperties, ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  FolderOpen,
  GitCommit,
  Hammer,
  Layout,
  Play,
  RotateCcw,
  Rocket,
  Terminal,
} from "lucide-react";
import type { ConnectionCapabilities } from "../hooks/useConnectionSummary";
import { describeSourceRows } from "../lib/source-rows";
import { useExecutionStore, type ExecutionPhase } from "../stores/useExecutionStore";
import { approvalAwaitingDecision } from "../lib/approval-awaiting";
import { useStudioAgentStore, AGENT_META } from "../stores/useStudioAgentStore";

export interface MissionCardsProps {
  capabilities: ConnectionCapabilities;
  modelLabel: string;
  onOpenCode: () => void;
  onOpenCanvas: () => void;
  onOpenPreview: () => void;
  onOpenTerminal: () => void;
  onOpenActivity: () => void;
  onOpenFiles: () => void;
  onRollback: () => void;
  /**
   * When false, the "Next actions" card is omitted and the contextual hints
   * render above the mission card instead. Used on mobile where the actions
   * live in the Tools sheet. Defaults to true (desktop unchanged).
   */
  showActions?: boolean;
}

type IconType = ComponentType<{ size?: number; strokeWidth?: number; className?: string; style?: CSSProperties }>;

/* ── Design tokens — the platform's standard light studio tokens
      (same conversion MobileBuildStatusBar already shipped with;
      under .studio-shell these resolve light). ── */

const CARD_SURFACE = "var(--studio-surface)";
const CARD_BORDER = "var(--studio-border)";
const ACCENT = "var(--color-accent)";
const AMBER = "#e3b341";

/* ── Phase meta (mirrors StudioPlanSurface) ─────────────────────── */
/* Exported for MobileBuildStatusBar (mobile Build status control). */

export const PHASE_META: Record<ExecutionPhase, { label: string; color: string }> = {
  idle: { label: "Idle", color: "var(--text-muted)" },
  planning: { label: "Planning", color: ACCENT },
  inspecting: { label: "Inspecting", color: ACCENT },
  editing: { label: "Editing", color: "var(--litt-primary)" },
  testing: { label: "Testing", color: AMBER },
  verifying: { label: "Verifying", color: "var(--litt-primary)" },
  done: { label: "Complete", color: "var(--litt-primary)" },
  failed: { label: "Needs verification", color: "var(--error)" },
  cancelled: { label: "Cancelled", color: "var(--error)" },
  awaiting_approval: { label: "Approval needed", color: AMBER },
  awaiting_input: { label: "Awaiting input", color: AMBER },
  // Station Control bridge (§9) — additive entries for the new phases.
  researching: { label: "Researching", color: ACCENT },
  reading: { label: "Reading sources", color: ACCENT },
  answering: { label: "Answering", color: ACCENT },
  creating: { label: "Creating", color: "var(--litt-primary)" },
  browsing: { label: "Browsing", color: ACCENT },
  running: { label: "Running", color: AMBER },
  deploying: { label: "Deploying", color: "var(--litt-primary)" },
};

/* ── Collapsible card shell ─────────────────────────────────────── */

function CardShell({
  id,
  label,
  icon: Icon,
  defaultOpen,
  headerAction,
  children,
}: {
  id: string;
  label: string;
  icon: IconType;
  defaultOpen: boolean;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section
      data-testid={`mission-card-${id}`}
      style={{
        backgroundColor: CARD_SURFACE,
        border: `1px solid ${CARD_BORDER}`,
        borderRadius: 12,
        padding: "10px 12px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Icon size={14} strokeWidth={2} style={{ color: ACCENT }} className="pointer-events-none" />
        <span
          style={{
            fontSize: 11,
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
            color: "var(--text-secondary)",
          }}
        >
          {label}
        </span>
        <div style={{ flex: 1 }} />
        {headerAction}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
          aria-expanded={open}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 22,
            height: 22,
            borderRadius: 6,
            border: `1px solid ${CARD_BORDER}`,
            backgroundColor: "transparent",
            color: "var(--text-muted)",
            cursor: "pointer",
          }}
        >
          <ChevronDown
            size={13}
            className="pointer-events-none"
            style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 150ms" }}
          />
        </button>
      </div>
      {open && (
        <div data-testid={`mission-card-body-${id}`} style={{ marginTop: 8 }}>
          {children}
        </div>
      )}
    </section>
  );
}

/* ── Small helpers ─────────────────────────────────────────────── */

function MetaLine({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "2px 0" }}>
      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{label}</span>
      <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text-main)", textAlign: "right" }}>{value}</span>
    </div>
  );
}

function QuickAction({
  label,
  icon: Icon,
  onClick,
}: {
  label: string;
  icon: IconType;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "6px 10px",
        fontSize: 12,
        fontWeight: 500,
        borderRadius: 8,
        border: `1px solid ${CARD_BORDER}`,
        backgroundColor: "color-mix(in srgb, var(--color-accent) 7%, transparent)",
        color: "var(--text-main)",
        cursor: "pointer",
      }}
    >
      <Icon size={13} strokeWidth={2} className="pointer-events-none" style={{ color: ACCENT }} />
      {label}
    </button>
  );
}

/* ── Main component ────────────────────────────────────────────── */

function HintsList({ hints, style }: { hints: string[]; style?: CSSProperties }) {
  if (hints.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, ...style }}>
      {hints.map((hint) => (
        <div
          key={hint}
          style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--text-secondary)" }}
        >
          <span style={{ color: ACCENT, lineHeight: 1.4 }}>•</span>
          <span>{hint}</span>
        </div>
      ))}
    </div>
  );
}

export default function MissionCards({
  capabilities,
  modelLabel,
  onOpenCode,
  onOpenCanvas,
  onOpenPreview,
  onOpenTerminal,
  onOpenActivity,
  onOpenFiles,
  onRollback,
  showActions = true,
}: MissionCardsProps) {
  const phase = useExecutionStore((s) => s.phase);
  const isRunning = useExecutionStore((s) => s.isRunning);
  const pendingApproval = useExecutionStore((s) => s.pendingApproval);
  const approvalPhase = useExecutionStore((s) => s.approvalPhase);
  // A gate whose decision already landed (submitting/executing) is not
  // "waiting" — pendingApproval stays mounted through the resume by
  // design, and reading its presence alone contradicted the chat card's
  // "Approved — running..." on the same screen (2026-11-11).
  const approvalWaiting = approvalAwaitingDecision(pendingApproval, approvalPhase);
  const checkpoint = useExecutionStore((s) => s.checkpoint);
  const afterCheckpoint = useExecutionStore((s) => s.afterCheckpoint);
  // Persisted run checkpoints survive a refresh: hydrate the store from
  // the server (and re-read when a run finishes).
  useRunCheckpoints(capabilities.projectId, isRunning);
  const changesSummary = useExecutionStore((s) => s.changesSummary);
  const toolCalls = useExecutionStore((s) => s.toolCalls);

  const activeAgentId = useStudioAgentStore((s) => s.activeAgentId);
  const executionMode = useStudioAgentStore((s) => s.executionMode);

  const agentMeta = AGENT_META[activeAgentId];
  const phaseMeta = PHASE_META[phase] ?? PHASE_META.idle;
  const sourceRow = describeSourceRows(capabilities);
  const hasMission = Boolean(capabilities.projectId);
  const hasCheckpoint = Boolean(checkpoint?.gitSha);
  const hasChanges =
    Boolean(changesSummary) &&
    (changesSummary!.added > 0 ||
      changesSummary!.modified > 0 ||
      changesSummary!.deleted > 0 ||
      changesSummary!.renamed > 0);

  /* ── Empty state: one compact card, not a dead end ─────────────── */
  if (!hasMission) {
    return (
      <div data-testid="mission-cards" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <CardShell id="empty" label="Mission" icon={Rocket} defaultOpen>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
            No active mission — describe what you want to build
          </p>
        </CardShell>
      </div>
    );
  }

  /* ── Contextual hints derived from real store state ───────────── */
  const hints: string[] = [];
  if (approvalWaiting) hints.push("Approval waiting — review the request before work continues.");
  if (pendingApproval && !approvalWaiting) hints.push("Approval granted — the run is continuing.");
  if (isRunning) hints.push(`Run in progress — step ${toolCalls.length + 1}.`);
  if (hasCheckpoint && hasChanges && !isRunning) hints.push("Checkpoint recorded — restore if you need to undo changes.");
  const terminalHealth = terminalHealthOf(capabilities);
  if (terminalHealth.level === "red")
    hints.push(`${terminalHealth.label} — ${terminalHealth.detail}`);

  return (
    <div data-testid="mission-cards" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {/* Mobile (showActions=false): hints surface above the mission card —
          the actions themselves live in the Tools sheet. */}
      {!showActions && <HintsList hints={hints} />}
      {/* ── Mission summary ─────────────────────────────────────── */}
      <CardShell id="mission" label="Mission" icon={Rocket} defaultOpen>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-main)" }}>
            {agentMeta?.displayName ?? activeAgentId}
          </span>
          <span
            style={{
              fontSize: 11,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              padding: "2px 8px",
              borderRadius: 999,
              border: `1px solid ${CARD_BORDER}`,
              color: "var(--text-secondary)",
            }}
          >
            {executionMode.toUpperCase()}
          </span>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 11,
              fontWeight: 700,
              color: phaseMeta.color,
            }}
          >
            {phase === "done" ? (
              <CheckCircle2 size={12} style={{ color: phaseMeta.color }} className="pointer-events-none" />
            ) : (
              <Activity size={12} style={{ color: phaseMeta.color }} className="pointer-events-none" />
            )}
            {phaseMeta.label}
          </span>
        </div>
        <MetaLine label="Model" value={modelLabel} />
        <MetaLine
          label="Source"
          value={`${sourceRow.source} · ${sourceRow.branch}`}
        />
        <MetaLine label="Workspace" value={sourceRow.workspace} />
        <MetaLine
          label="Status"
          value={
            <span style={{ color: isRunning || phase === "awaiting_input" ? ACCENT : "var(--text-muted)" }}>
              {isRunning ? `Step ${toolCalls.length + 1} in progress` : phase === "awaiting_input" ? "Awaiting input" : "Idle"}
            </span>
          }
        />
        {approvalWaiting && (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              marginTop: 6,
              padding: "4px 10px",
              fontSize: 11,
              fontWeight: 700,
              borderRadius: 8,
              backgroundColor: "rgba(227,179,65,0.12)",
              color: AMBER,
              border: "1px solid rgba(227,179,65,0.25)",
            }}
          >
            <AlertTriangle size={12} className="pointer-events-none" />
            Approval waiting
          </div>
        )}
        {hasChanges && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 6 }}>
            {changesSummary!.added > 0 && (
              <span style={{ fontSize: 11, color: "var(--litt-primary)" }}>+{changesSummary!.added} created</span>
            )}
            {changesSummary!.modified > 0 && (
              <span style={{ fontSize: 11, color: AMBER }}>~{changesSummary!.modified} modified</span>
            )}
            {changesSummary!.deleted > 0 && (
              <span style={{ fontSize: 11, color: "var(--error)" }}>-{changesSummary!.deleted} deleted</span>
            )}
            {changesSummary!.renamed > 0 && (
              <span style={{ fontSize: 11, color: "#7c3aed" }}>→{changesSummary!.renamed} renamed</span>
            )}
          </div>
        )}
      </CardShell>

      {/* ── Checkpoints ─────────────────────────────────────────── */}
      <CardShell
        id="checkpoints"
        label="Checkpoints"
        icon={GitCommit}
        defaultOpen={hasCheckpoint}
      >
        {hasCheckpoint ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text-main)" }}>
                {afterCheckpoint?.label ?? checkpoint!.label}
              </div>
              <div style={{ fontFamily: "monospace", fontSize: 11, color: "var(--text-muted)" }}>
                {afterCheckpoint
                  ? `${checkpoint!.gitSha.slice(0, 8)} → ${afterCheckpoint.gitSha.slice(0, 8)}`
                  : checkpoint!.gitSha.slice(0, 12)}
              </div>
            </div>
            <button
              type="button"
              onClick={onRollback}
              disabled={isRunning}
              aria-label="Restore checkpoint"
              title="Revert to the checkpoint before this run"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 10px",
                fontSize: 12,
                fontWeight: 700,
                borderRadius: 8,
                border: `1px solid ${CARD_BORDER}`,
                backgroundColor: "color-mix(in srgb, var(--color-accent) 7%, transparent)",
                color: "var(--text-main)",
                cursor: isRunning ? "not-allowed" : "pointer",
                opacity: isRunning ? 0.4 : 1,
              }}
            >
              <RotateCcw size={13} className="pointer-events-none" style={{ color: ACCENT }} />
              Revert
            </button>
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 12, fontStyle: "italic", color: "var(--text-muted)" }}>
            No checkpoint recorded for this session.
          </p>
        )}
      </CardShell>

      {/* ── Next actions ────────────────────────────────────────── */}
      {showActions && (
      <CardShell id="actions" label="Next actions" icon={FolderOpen} defaultOpen>
        <HintsList hints={hints} style={{ marginBottom: 8 }} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          <QuickAction label="Open Code" icon={Hammer} onClick={onOpenCode} />
          <QuickAction label="Open Canvas" icon={Layout} onClick={onOpenCanvas} />
          <QuickAction label="Open Preview" icon={Play} onClick={onOpenPreview} />
          <QuickAction label="Open Files" icon={FolderOpen} onClick={onOpenFiles} />
          <QuickAction label="Open Terminal" icon={Terminal} onClick={onOpenTerminal} />
          <QuickAction label="View Activity" icon={Activity} onClick={onOpenActivity} />
        </div>
      </CardShell>
      )}
    </div>
  );
}
