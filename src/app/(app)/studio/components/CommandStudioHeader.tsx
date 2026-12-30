"use client";
import StudioRegionBoundary from "./StudioRegionBoundary";

import { HEALTH_LEVEL_COLOR, terminalHealthOf } from "@/lib/studio/terminal-health";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useWallet } from "@/context/WalletContext";
import { getWalletDisplay, type WalletDisplay } from "@/lib/wallet-display";
import StudioProjectPicker from "./StudioProjectPicker";
import { BrandLogo } from "@/components/branding/BrandLogo";
import { StudioHeaderCluster } from "@/components/AppShell";
import {
  useStudioModelStore,
  type ProviderHealth,
} from "../stores/useStudioModelStore";
import {
  resolveSelectedModelHealth,
  summarizeProviderHealth,
  type ProviderHealthSummary,
} from "../lib/model-health";
import {
  Eye,
  Rocket,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Globe,
  PanelBottom,
  MoreHorizontal,
  Plus,
  Share2,
  Terminal,
  Trash2,
  Edit2,
  Download,
  Eraser,
  Volume2,
} from "lucide-react";
import { copyToClipboard } from "@/lib/studio/message-copy";
import { formatRunTimestamp } from "../lib/last-run-outcome";
import {
  runtimePhaseLabel,
  HOST_EXECUTION_UNAVAILABLE_LABEL,
  HOST_EXECUTION_UNAVAILABLE_SHORT,
  type ProjectRuntimeState,
} from "@/lib/projects/runtime-state";
import { HOST_EXECUTION_DISABLED_CODE } from "@/lib/host-execution-guard";

const HEALTH_DOT: Record<ProviderHealth, { color: string; label: string }> = {
  available: { color: "#177a36", label: "Available" },
  degraded: { color: "#e3b341", label: "Degraded" },
  unavailable: { color: "#ef4444", label: "Unavailable" },
  locked: { color: "#52684f", label: "Not configured" },
  unknown: { color: "#8a8f98", label: "Checking" },
};

export type StudioTopBarMode = "plan" | "act" | "auto";
// No "files": the dock's Files tab is retired (Larry, 2026-11-13) —
// files open in the LiTT panel's top-row Files tab, not the dock.
// "browser" joins the set with the rail consolidation (2026-11-25):
// the Browser had NO header entry point in Regular at all, which is
// why it could not be found there. CommandStudio routes it to the
// board Browser panel (shell) or the Browser side dock (Regular).
export type StudioTopBarDockTab = "activity" | "terminal" | "inspector" | "media" | "browser";

const MODE_META: { id: StudioTopBarMode; label: string; desc: string; color: string; tint: string; border: string }[] = [
  { id: "plan", label: "PLAN", desc: "Inspect and explain; do not change files", color: "#52684f", tint: "#e4f2d6", border: "#6e9a57" },
  { id: "act", label: "ACT", desc: "Make changes; approvals may be required", color: "#177a36", tint: "rgba(23,122,54,0.10)", border: "rgba(23,122,54,0.35)" },
  { id: "auto", label: "AUTO", desc: "LiTT chooses when to plan and when to act", color: "var(--color-accent)", tint: "color-mix(in srgb, var(--color-accent) 10%, transparent)", border: "color-mix(in srgb, var(--color-accent) 32%, transparent)" },
];

/**
 * CommandStudioHeader — the single top command bar (height = --studio-header-h).
 *
 * One bar owns: brand + project switcher · segmented PLAN/ACT/AUTO ·
 * truthful agent-status pill (idle / working / approval needed) · preview
 * quick action · dock toggle · overflow. The old 15-control header, the
 * permanent mode-description strip, and the separate Activity/Tools/
 * Terminal/Inspector buttons are gone — secondary surfaces live in the
 * dock. Visual redesign only: every behavior is preserved.
 *
 * No fake readiness or health is ever displayed.
 */
function CommandStudioHeaderInner({
  onPreviewAction,
  onToggleDockAction,
  onOpenDockTabAction,
  dockOpen = false,
  onProjectSelectAction,
  onCreateProjectAction,
  onDeleteProjectAction,
  onProjectRenamedAction,
  onDeployAction,
  onClearChatAction,
  onNewChatAction,
  onDeleteChatAction,
  onRenameChatAction,
  onExportChatAction,
  onOpenSelectorAction,
  onExportProjectAction,
  exportBusy = false,
  hasConversation,
  runtime,
  runtimeLoading,
  mutationActionsAllowed = false,
  capabilities,
  busy = false,
  approvalPending = false,
  lastRunFailed = false,
  lastRunFailedAt = null,
  executionMode = "auto",
  onExecutionModeChange,
  onReconnectWorkspaceAction,
}: {
  onPreviewAction?: () => void;
  /** Toggles the bottom dock (Activity/Terminal/Inspector/Media). */
  onToggleDockAction?: () => void;
  /** Opens the dock on a specific tab (used by the status popover + overflow menu). */
  onOpenDockTabAction?: (tab: StudioTopBarDockTab) => void;
  dockOpen?: boolean;
  onProjectSelectAction?: (projectId: string) => void;
  /** Creates a new blank project (picker "+ New project" entry). */
  onCreateProjectAction?: () => void;
  /**
   * Fired after the project switcher confirms a server-side project
   * deletion. The parent clears the active project when it matches.
   */
  onDeleteProjectAction?: (projectId: string) => void;
  onProjectRenamedAction?: (projectId: string, name: string) => void;
  /** Prefills the chat composer with a deploy request (real deploy runs through LiTT). */
  onDeployAction?: () => void;
  onClearChatAction?: () => void;
  onNewChatAction?: () => void;
  onDeleteChatAction?: () => void;
  onRenameChatAction?: () => void;
  onExportChatAction?: () => void;
  /** Downloads the project's publishable source as a server-built ZIP. */
  onExportProjectAction?: () => void;
  exportBusy?: boolean;
  hasConversation?: boolean;
  runtime: ProjectRuntimeState;
  runtimeLoading: boolean;
  mutationActionsAllowed?: boolean;
  capabilities: import("../hooks/useConnectionSummary").ConnectionCapabilities;
  /** True while an agent/conversation turn is in flight. */
  busy?: boolean;
  /** True while an approval gate is waiting on the user. */
  approvalPending?: boolean;
  /**
   * True when the conversation's most recent settled run failed. The
   * ambient runtime label stays available in the status popover, but the
   * pill must not read green "Ready" over a failed run.
   */
  lastRunFailed?: boolean;
  /**
   * FR-076 — when the failed run finished (ms epoch), when known. The
   * failed outcome is persisted history, not live status: the pill
   * dates it so a past failure on open reads as that run's record
   * instead of a bare red "Failed" about the present.
   */
  lastRunFailedAt?: number | null;
  /** Execution mode — shown as a segmented PLAN/ACT/AUTO control. */
  executionMode?: StudioTopBarMode;
  onExecutionModeChange?: (mode: StudioTopBarMode) => void;
  /**
   * Opens the unified assistant + model selector (chat-bar cleanup,
   * 2026-11-20: its trigger left the composer row; the selector opens
   * on demand from this Conversation menu, CommandStudio owns it).
   */
  onOpenSelectorAction?: () => void;
  /**
   * Workspace chip click (Kimi wiring item 6): runs the real guarded
   * workspace prepare (CommandStudio's handlePrepareWorkspace). The
   * chip is deliberately SEPARATE from the agent-status pill — the
   * pill blends agent/runtime state; this chip reports the workspace
   * alone and reconnects it.
   */
  onReconnectWorkspaceAction?: () => void | Promise<void>;
}) {
  // FR-054: one shared wallet formatter — the raw numeric balance alone
  // never showed the billing-exempt "DEV ∞" and read a real balance of 0
  // as a failed wallet in the status popover.
  const walletDisplay = getWalletDisplay(useWallet());
  const selectedModel = useStudioModelStore((s) => s.selectedModel);
  const fallbackNotice = useStudioModelStore((s) => s.fallbackNotice);
  const providerHealth = useStudioModelStore((s) => s.providerHealth);

  const [statusOpen, setStatusOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [workspaceReconnecting, setWorkspaceReconnecting] = useState(false);
  // Share (Kimi wiring item 16): transient "Link copied" confirmation.
  const [shareCopied, setShareCopied] = useState(false);
  const statusTriggerRef = useRef<HTMLButtonElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const [statusRect, setStatusRect] = useState<DOMRect | null>(null);
  const [overflowRect, setOverflowRect] = useState<DOMRect | null>(null);

  const updateRect = useCallback(() => {
    if (statusTriggerRef.current) {
      setStatusRect(statusTriggerRef.current.getBoundingClientRect());
    }
    if (overflowTriggerRef.current) {
      setOverflowRect(overflowTriggerRef.current.getBoundingClientRect());
    }
  }, []);

  useEffect(() => {
    if (!statusOpen && !overflowOpen) return;
    updateRect();
    window.addEventListener("scroll", updateRect, true);
    window.addEventListener("resize", updateRect);
    return () => {
      window.removeEventListener("scroll", updateRect, true);
      window.removeEventListener("resize", updateRect);
    };
  }, [statusOpen, overflowOpen, updateRect]);

  const writesAllowed = capabilities.writeAccess;
  const modelHealth = resolveSelectedModelHealth(selectedModel, providerHealth);
  const hasAi = modelHealth === "available" || modelHealth === "degraded";
  // The popover's AI Providers row reports the actual per-provider health
  // map — which providers are usable right now. (hasAi above is a
  // different, narrower truth: the SELECTED model's route health, used
  // for the status pill. It must never be dressed up as a provider count.)
  const providerSummary = summarizeProviderHealth(providerHealth);

  // "ready" already implies executionAvailable (workspace mounted AND
  // terminal server reachable) — the canonical hook derives them together,
  // so no second condition can disagree.
  const runtimeReady = runtime.phase === "ready";
  const statusLabel = runtimeLoading || runtime.phase === "resolving"
    ? "Runtime status checking"
    : runtime.phase === "idle" || !runtime.projectId
      ? "No project selected"
      : runtime.phase === "terminal_unreachable" || runtime.phase === "terminal_unavailable"
        // Canonical terminal wording — same label the operator bar and
        // Mission hints render (lib/studio/terminal-health.ts).
        ? terminalHealthOf(capabilities).label
      : runtime.error?.code === HOST_EXECUTION_DISABLED_CODE
        // Wave-4 truth: a repo-backed workspace refused by the hosted
        // service's fail-closed execution policy is not a transient
        // "not ready" — name the actual state.
        ? HOST_EXECUTION_UNAVAILABLE_LABEL
      : runtime.phase !== "ready"
        ? runtimePhaseLabel(runtime.phase)
        : modelHealth === undefined
          ? "Runtime status checking"
          : !hasAi
            ? "AI provider unavailable"
            : modelHealth === "available"
              ? "Runtime verified"
              : "Runtime verified · provider degraded";
  const statusColor = statusLabel === "Runtime verified"
    ? "var(--color-accent)"
    : runtimeLoading || modelHealth === undefined
      ? "#e3b341"
      : runtime.phase === "error" || runtime.phase === "unauthenticated" || modelHealth === "unavailable"
        ? "#ef4444"
        : runtime.phase === "terminal_unreachable" || runtime.phase === "terminal_unavailable"
          ? HEALTH_LEVEL_COLOR[terminalHealthOf(capabilities).level]
          : "#e3b341";

  // Status pill: approval gates and agent work take precedence over the
  // ambient runtime label — both are truthful, derived from live state.
  // A settled failed run outranks the ambient label too: "Runtime
  // verified / Ready" describes the runtime, not the last run, and
  // showing it green over a failed run reads as a contradiction.
  // FR-076: the failed-run pill is the persisted record of a finished
  // run. When its finish time is known and the pill is actually the
  // one being shown (approval / busy states outrank it and are live),
  // the pill carries the date so it cannot be mistaken for a live
  // availability statement.
  const failedPillTime =
    !approvalPending && !busy && lastRunFailed && lastRunFailedAt
      ? formatRunTimestamp(lastRunFailedAt)
      : null;
  const pill = approvalPending
    ? { label: "Approval needed", short: "Approval", color: "#e3b341", pulse: true }
    : busy
      ? { label: "Agent working", short: "Working", color: "var(--color-accent)", pulse: true }
      : lastRunFailed
        ? { label: "Last run failed", short: "Failed", color: "#ef4444", pulse: false }
        : {
          label: statusLabel,
          short: statusLabel === "Runtime verified" ? "Verified"
            : statusLabel === "Runtime verified · provider degraded" ? "Degraded"
            : statusLabel === "Runtime status checking" ? "Checking"
            : statusLabel === "No project selected" ? "No project"
            : statusLabel === "AI provider unavailable" ? "No AI"
            : statusLabel === HOST_EXECUTION_UNAVAILABLE_LABEL ? HOST_EXECUTION_UNAVAILABLE_SHORT
            : statusLabel,
          color: statusColor,
          pulse: false,
        };

  return (
    <header
      className="no-scrollbar flex h-[var(--studio-header-h)] shrink-0 items-center gap-2 overflow-x-auto overflow-y-hidden whitespace-nowrap border-b px-3 sm:px-4 sm:overflow-hidden"
      style={{
        backgroundColor: "var(--studio-surface)",
        borderColor: "var(--studio-border)",
        boxShadow: "0 4px 20px rgba(14,60,26,0.08)",
      }}
      data-testid="studio-header"
    >
      {/* Brand — merged single header (prototype, 2026-12-29): the
          app top bar no longer stacks above Studio, so the one logo
          lives here, top-left, exactly once. */}
      <div className="shrink-0" data-testid="studio-header-logo">
        <BrandLogo href="/studio" size={22} showText={false} variant="full" />
      </div>
      <StudioProjectPicker
        projectId={capabilities.projectId}
        projectName={capabilities.projectName}
        onSelect={(projectId) => onProjectSelectAction?.(projectId)}
        onCreateProject={() => onCreateProjectAction?.()}
        onDeleteProject={(projectId) => onDeleteProjectAction?.(projectId)}
        onProjectRenamed={(projectId, name) => onProjectRenamedAction?.(projectId, name)}
      />

      {/* Share (Kimi wiring item 16): copies the current Studio URL —
          the active project rides in ?project= (CommandStudio keeps
          the param durable), so the link lands on this project. */}
      {capabilities.projectId && (
        <button
          type="button"
          data-testid="studio-share-button"
          className="flex min-h-8 shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold transition-all hover:bg-black/5 active:scale-95 lg:min-h-6"
          style={{
            borderColor: "var(--studio-border)",
            color: shareCopied ? "#177a36" : "var(--text-secondary)",
            backgroundColor: "var(--studio-surface)",
          }}
          aria-label={shareCopied ? "Studio link copied" : "Copy link to this Studio project"}
          title={shareCopied ? "Link copied" : "Copy link to this Studio project"}
          onClick={() => {
            if (typeof window === "undefined") return;
            void copyToClipboard(window.location.href).then((ok) => {
              if (!ok) return;
              setShareCopied(true);
              window.setTimeout(() => setShareCopied(false), 1600);
            });
          }}
        >
          {shareCopied ? <CircleCheck size={11} aria-hidden /> : <Share2 size={11} aria-hidden />}
          <span className="hidden md:inline">{shareCopied ? "Copied" : "Share"}</span>
        </button>
      )}

      {/* Workspace chip (Kimi wiring item 6) — the workspace's OWN
          status, separate from the blended agent-status pill beside
          it. Clicking while not ready runs the real reconnect
          (guarded workspace prepare); while ready it is a plain
          indicator. Renders only when a project is selected. */}
      {capabilities.projectId && runtime.workspaceStatus !== "ready" && (() => {
        const ws = runtime.workspaceStatus;
        const chip = workspaceReconnecting
          ? { color: "#e3b341", label: "Workspace reconnecting…", short: "Reconnecting", pulse: true }
          : runtime.error?.code === HOST_EXECUTION_DISABLED_CODE
            // The stored status can read "ready" for a repo-gated
            // project — the gate code outranks it, so the chip never
            // claims "Workspace ready" for a project that cannot
            // execute on the hosted service (Larry, 2026-12-19).
            ? { color: "#e3b341", label: HOST_EXECUTION_UNAVAILABLE_SHORT, short: "Unavailable", pulse: false }
          : ws === "ready"
            ? { color: "#48EE38", label: "Workspace ready", short: "Workspace ready", pulse: false }
            : ws === "provisioning" || ws === "preparing"
              ? { color: "#e3b341", label: "Workspace provisioning", short: "Provisioning", pulse: true }
              : ws === "error" || ws === "failed"
                ? { color: "#EF4444", label: "Workspace error — click to reconnect", short: "Workspace error", pulse: false }
                : ws === "unavailable"
                  ? { color: "#e3b341", label: HOST_EXECUTION_UNAVAILABLE_SHORT, short: "Unavailable", pulse: false }
                  : runtimeLoading || ws === null
                    ? { color: "#8a8f98", label: "Workspace status checking", short: "Checking", pulse: true }
                    : { color: "#e3b341", label: "Workspace not connected — click to reconnect", short: "Not connected", pulse: false };
        const clickable = ws !== "ready" && Boolean(onReconnectWorkspaceAction) && !workspaceReconnecting;
        const chipClass =
          "flex min-h-8 shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold lg:min-h-6";
        const chipStyle = {
          borderColor: `${chip.color}32`,
          backgroundColor: `${chip.color}08`,
          color: chip.color,
        } as const;
        const chipInner = (
          <>
            <span
              className={`h-1.5 w-1.5 rounded-full ${chip.pulse ? "animate-pulse" : ""}`}
              aria-hidden
              style={{ backgroundColor: chip.color, boxShadow: `0 0 4px ${chip.color}` }}
            />
            <span className="hidden md:inline">{chip.short}</span>
          </>
        );
        return clickable ? (
          <button
            type="button"
            onClick={() => {
              setWorkspaceReconnecting(true);
              void Promise.resolve(onReconnectWorkspaceAction?.()).finally(() => setWorkspaceReconnecting(false));
            }}
            className={`${chipClass} transition-all hover:bg-black/5 active:scale-95`}
            style={chipStyle}
            aria-label={chip.label}
            title={chip.label}
            data-testid="workspace-status-chip"
          >
            {chipInner}
          </button>
        ) : (
          <span
            className={chipClass}
            style={chipStyle}
            aria-label={chip.label}
            title={chip.label}
            data-testid="workspace-status-chip"
          >
            {chipInner}
          </span>
        );
      })()}

      {/* Agent-status pill — truthful: working / approval needed / ambient runtime.
          Clicking opens the full workspace-status popover. */}
      <button
        ref={statusTriggerRef}
        type="button"
        onClick={() => setStatusOpen((v) => !v)}
        className="flex min-h-8 shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold transition-all hover:bg-black/5 active:scale-95 lg:min-h-6"
        style={{
          borderColor: `${pill.color}32`,
          backgroundColor: `${pill.color}08`,
          color: pill.color,
        }}
        aria-label={pill.label}
        aria-expanded={statusOpen}
        title={pill.label}
        data-testid="agent-status-pill"
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${pill.pulse ? "animate-pulse" : ""}`}
          aria-hidden
          style={{ backgroundColor: pill.color, boxShadow: `0 0 4px ${pill.color}` }}
        />
        <span className="hidden sm:inline">{pill.short}</span>
        {failedPillTime && (
          <span className="hidden font-normal normal-case opacity-75 sm:inline">· {failedPillTime}</span>
        )}
      </button>
      {statusOpen && statusRect &&
        createPortal(
          <WorkspaceStatusPopover
            rect={statusRect}
            triggerRef={statusTriggerRef}
            onClose={() => setStatusOpen(false)}
            onOpenTerminalAction={() => onOpenDockTabAction?.("terminal")}
            providerSummary={providerSummary}
            repoConnected={capabilities.repository === "connected"}
            repoName={capabilities.repositoryName}
            ptyState={capabilities.terminalStatus}
            writesAllowed={writesAllowed}
            executionMode={executionMode}
            modelLabel={selectedModel.label}
            modelHealth={modelHealth}
            fallbackNotice={fallbackNotice}
            walletDisplay={walletDisplay}
          />,
          document.body,
        )}

      <div className="flex-1" />

      {/* No layout switch lives here anymore (Larry, 2026-12-18):
          the Regular/Board toggle is gone — the hybrid Board is
          the only Studio layout, so there is no choice to offer. */}

      {/* Static View quick action — only when the runtime is actually verified. */}
      {mutationActionsAllowed && runtimeReady && (
        <button
          type="button"
          onClick={onPreviewAction}
          className="hidden min-h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-2 py-1 text-[11px] font-bold text-on-accent shadow-accent-glow transition-all hover:bg-accent-strong active:scale-95 sm:flex lg:min-h-7"
          title="Open the live preview"
          aria-label="Static View"
          data-testid="preview-quick-action"
        >
          <Eye size={12} className="pointer-events-none" />
          <span className="pointer-events-none">Static View</span>
        </button>
      )}

      {/* New chat — only where a chat panel does not own it. In the
          board-only Studio, New Chat lives inside the board's chat
          panel and CommandStudio passes no onNewChatAction, so this
          button (and the overflow menu's item) simply do not render. */}
      {onNewChatAction && (
        <button
          type="button"
          onClick={onNewChatAction}
          disabled={busy}
          className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border border-accent/30 bg-accent/10 px-2 py-1 text-[11px] font-bold text-accent transition-all hover:bg-accent/20 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 lg:min-h-8"
          aria-label="New chat"
          title="Start a new chat"
        >
          <Plus size={13} aria-hidden />
          <span className="hidden lg:inline">New Chat</span>
        </button>
      )}

      {/* Notifications bell + Owner badge moved UP to the app top bar
          (beside the LiTT status) in the board-only cleanup — they are
          no longer duplicated in this header. */}

      {/* Dock toggle — classic layouts only; the board has no dock, so
          CommandStudio passes no onToggleDockAction there. */}
      {onToggleDockAction && (
      <button
        type="button"
        onClick={onToggleDockAction}
        className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-[11px] font-bold transition-all hover:bg-black/5 active:scale-95 lg:min-h-8"
        style={{
          borderColor: dockOpen ? "color-mix(in srgb, var(--color-accent) 45%, transparent)" : "var(--studio-border)",
          color: dockOpen ? "var(--color-accent)" : "var(--text-secondary)",
          backgroundColor: dockOpen ? "color-mix(in srgb, var(--color-accent) 8%, transparent)" : "transparent",
        }}
        title="Toggle the dock — activity, terminal, inspector, media, browser"
        aria-label={dockOpen ? "Close dock" : "Open dock"}
        aria-pressed={dockOpen}
        data-testid="studio-dock-toggle"
      >
        <PanelBottom size={14} className="pointer-events-none" />
        <span className="hidden lg:inline">Dock</span>
      </button>
      )}

      {/* Overflow — conversation actions, deploy, terminal, run mode */}
      <button
        ref={overflowTriggerRef}
        type="button"
        onClick={() => setOverflowOpen((v) => !v)}
        className="grid min-h-9 min-w-9 shrink-0 place-items-center rounded-lg transition-all hover:bg-black/5"
        style={{ color: "var(--text-muted)" }}
        aria-label="More actions"
        aria-expanded={Boolean(overflowOpen)}
        title="More"
      >
        <MoreHorizontal size={15} />
      </button>
      {/* Notifications + owner + account — merged in from the retired
          second app bar so nothing was lost in the merge. */}
      <StudioHeaderCluster />
      {overflowOpen && overflowRect &&
        createPortal(
          <OverflowMenu
            rect={overflowRect}
            triggerRef={overflowTriggerRef}
            onClose={() => setOverflowOpen(false)}
            onPreviewAction={onPreviewAction}
            onDeployAction={onDeployAction}
            onNewChatAction={onNewChatAction}
            onClearChatAction={onClearChatAction}
            onDeleteChatAction={onDeleteChatAction}
            onRenameChatAction={onRenameChatAction}
            onExportChatAction={onExportChatAction}
            onOpenSelectorAction={onOpenSelectorAction}
            onExportProjectAction={onExportProjectAction}
            exportBusy={exportBusy}
            onOpenDockTabAction={onOpenDockTabAction}
            executionMode={executionMode}
            onExecutionModeChange={onExecutionModeChange}
            hasConversation={Boolean(hasConversation)}
            previewDisabled={!runtimeReady}
            busy={busy}
          />,
          document.body,
        )}
    </header>
  );
}

/* ── Workspace Status popover ─────────────────────────────────── */
function StatusRow({
  label,
  value,
  ok,
  warn,
  detail,
}: {
  label: string;
  value: string;
  ok?: boolean;
  warn?: boolean;
  detail?: string;
}) {
  const Icon = ok ? CircleCheck : warn ? CircleAlert : CircleDot;
  const color = ok ? "var(--color-accent)" : warn ? "#e3b341" : "var(--text-muted)";
  return (
    <div className="flex items-start gap-2.5 px-3 py-2">
      <Icon size={13} className="mt-0.5 shrink-0" style={{ color }} />
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
          {label}
        </div>
        <div className="text-[12px] font-bold" style={{ color: "var(--text-primary)" }}>
          {value}
        </div>
        {detail && (
          <div className="text-[11px] leading-tight" style={{ color: "var(--text-secondary)" }}>
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}

function WorkspaceStatusPopover({
  rect,
  onClose,
  onOpenTerminalAction,
  providerSummary,
  repoConnected,
  repoName,
  ptyState,
  writesAllowed,
  executionMode,
  modelLabel,
  modelHealth,
  fallbackNotice,
  walletDisplay,
  triggerRef,
}: {
  rect: DOMRect;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onOpenTerminalAction?: () => void;
  providerSummary: ProviderHealthSummary;
  repoConnected: boolean;
  repoName: string | null;
  ptyState: string;
  writesAllowed: boolean;
  executionMode: StudioTopBarMode;
  modelLabel: string;
  /** Undefined while provider health is unverified — renders "Checking". */
  modelHealth: ProviderHealth | undefined;
  fallbackNotice: string | null;
  walletDisplay: WalletDisplay;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      // The trigger owns toggling: closing here on its mousedown made
      // its click reopen the menu — it could never be closed by its
      // own button (Larry, 2026-12-25).
      if (triggerRef?.current?.contains(e.target as Node)) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Clicking into the Preview iframe never reaches this window as
    // mousedown — it blurs it. Blur closes, no overlay trap.
    const onBlur = () => onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose, triggerRef]);

  const ptyLabel =
    ptyState === "available" ? "Connected" :
    ptyState === "connecting" ? "Connecting…" :
    ptyState === "idle" ? "Ready · no session" :
    ptyState === "error" ? "Error" : "Disconnected";

  // Write permission must state BOTH truths: whether a writable surface
  // exists (writesAllowed = "a write surface exists", not "writes bypass
  // approval") and what the active execution mode does with it. ACT gates
  // every mutation; AUTO applies the routine-write safe set but still
  // gates sensitive actions; PLAN writes nothing.
  const writePermission = !writesAllowed
    ? { value: "No write surface", ok: false, warn: true, detail: "No writable workspace is available yet" }
    : executionMode === "plan"
      ? { value: "Read-only", ok: false, warn: true, detail: "PLAN mode runs no file writes" }
      : executionMode === "act"
        ? { value: "Writes require approval", ok: false, warn: true, detail: "Every file write asks first in ACT mode" }
        : { value: "Writes allowed", ok: true, warn: false, detail: "Routine file writes apply without approval — sensitive actions still ask" };

  const left = Math.min(rect.left, window.innerWidth - 320);
  const top = rect.bottom + 6;

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Workspace status"
      className="fixed z-[200] w-80 overflow-hidden rounded-xl border shadow-2xl"
      style={{
        left,
        top,
        // Portaled to <body> — outside .studio-shell, so the palette
        // is carried explicitly from the theme's published root
        // variables (ThemeProvider sets them from the resolved skin),
        // which follow the effective mode: the light Signature whites
        // in Light, Larry's charcoal in Dark.
        backgroundColor: "var(--box-bg)",
        borderColor: "var(--border-color)",
        color: "var(--text-color)",
        ["--text-primary" as string]: "var(--text-color)",
        ["--text-secondary" as string]: "color-mix(in srgb, var(--text-color) 76%, var(--bg-color))",
        ["--text-muted" as string]: "color-mix(in srgb, var(--text-color) 58%, var(--bg-color))",
      }}
    >
      <div
        className="flex items-center justify-between border-b px-3 py-2"
        style={{ borderColor: "var(--border-color)" }}
      >
        <span className="text-[11px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--text-secondary)" }}>
          Workspace status
        </span>
        <span
          className="h-1.5 w-1.5 rounded-full"
          style={{
            backgroundColor: providerSummary.availableCount ? "var(--color-accent)" : "var(--text-muted)",
            boxShadow: providerSummary.availableCount ? "0 0 4px var(--color-accent)" : "none",
          }}
          aria-hidden
        />
      </div>
      <div className="max-h-[60dvh] overflow-y-auto divide-y" style={{ borderColor: "var(--border-color)" }}>
        <StatusRow
          label="AI Providers"
          value={
            !providerSummary.known
              ? "Checking…"
              : providerSummary.availableCount > 0
                ? `${providerSummary.availableCount} of ${providerSummary.totalCount} available`
                : "None available"
          }
          ok={providerSummary.availableCount > 0}
          warn={providerSummary.known && providerSummary.availableCount === 0}
          detail={
            providerSummary.known
              ? providerSummary.detail
              : "Provider health has not been verified yet"
          }
        />
        <StatusRow
          label="Selected Model"
          value={modelLabel}
          ok={modelHealth === "available"}
          warn={modelHealth === "degraded" || modelHealth === "locked"}
          detail={fallbackNotice ?? (modelHealth ? HEALTH_DOT[modelHealth].label : "Checking")}
        />
        <StatusRow
          label="Repository"
          value={repoConnected ? (repoName ?? "Connected") : "Not connected"}
          ok={repoConnected}
          warn={!repoConnected}
          detail={repoConnected ? "GitHub repository linked" : "Connect GitHub to enable files, code, and preview"}
        />
        <StatusRow
          label="Terminal (PTY)"
          value={ptyLabel}
          ok={ptyState === "available" || ptyState === "idle"}
          warn={ptyState === "connecting"}
          detail={ptyState === "available" ? "Ready for command execution" : ptyState === "idle" ? "Server online — open the terminal in the dock to connect" : "Open the terminal in the dock to connect"}
        />
        {ptyState !== "available" && onOpenTerminalAction && (
          <div className="px-3 py-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenTerminalAction();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1.5 text-[11px] font-bold text-accent transition hover:bg-accent/20"
            >
              <Terminal size={12} aria-hidden />
              Open Terminal & Connect
            </button>
          </div>
        )}
        <StatusRow
          label="Write Permission"
          value={writePermission.value}
          ok={writePermission.ok}
          warn={writePermission.warn}
          detail={writePermission.detail}
        />
        <StatusRow
          label="Wallet"
          value={
            walletDisplay.kind === "loading"
              ? "—"
              : walletDisplay.kind === "error"
                ? "Unavailable"
                : walletDisplay.exempt
                  ? walletDisplay.text
                  : `${walletDisplay.text} LBC`
          }
          ok={
            walletDisplay.kind === "value" &&
            (walletDisplay.exempt || walletDisplay.balance > 0)
          }
          detail="AI credits balance"
        />
        <StatusRow
          label="Environment"
          value={typeof window !== "undefined" ? (window.location.hostname) : "local"}
          detail="Current deployment environment"
        />
      </div>
    </div>
  );
}

/* ── Overflow menu — Conversation actions + Preview + Deploy + Dock ──── */
function OverflowMenu({
  rect,
  triggerRef,
  onClose,
  onPreviewAction,
  onDeployAction,
  onNewChatAction,
  onClearChatAction,
  onDeleteChatAction,
  onRenameChatAction,
  onExportChatAction,
  onOpenSelectorAction,
  onExportProjectAction,
  exportBusy = false,
  onOpenDockTabAction,
  executionMode,
  onExecutionModeChange,
  hasConversation,
  previewDisabled,
  busy,
}: {
  rect: DOMRect;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onPreviewAction?: () => void;
  onDeployAction?: () => void;
  onNewChatAction?: () => void;
  onClearChatAction?: () => void;
  onDeleteChatAction?: () => void;
  onRenameChatAction?: () => void;
  onExportChatAction?: () => void;
  onOpenSelectorAction?: () => void;
  onExportProjectAction?: () => void;
  exportBusy?: boolean;
  onOpenDockTabAction?: (tab: StudioTopBarDockTab) => void;
  executionMode: StudioTopBarMode;
  onExecutionModeChange?: (mode: StudioTopBarMode) => void;
  hasConversation: boolean;
  previewDisabled: boolean;
  busy: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      // The trigger owns toggling: closing here on its mousedown made
      // its click reopen the menu — it could never be closed by its
      // own button (Larry, 2026-12-25).
      if (triggerRef?.current?.contains(e.target as Node)) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Clicking into the Preview iframe never reaches this window as
    // mousedown — it blurs it. Blur closes, no overlay trap.
    const onBlur = () => onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose, triggerRef]);

  const top = rect.bottom + 6;
  const right = window.innerWidth - rect.right;
  const disabled = !hasConversation || busy;

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Conversation menu"
      className="fixed z-[200] w-52 overflow-hidden rounded-xl border shadow-2xl"
      style={{
        top,
        right,
        // Portaled to <body> — outside .studio-shell, so the palette
        // is carried explicitly from the theme's published root
        // variables (ThemeProvider sets them from the resolved skin),
        // which follow the effective mode: the light Signature whites
        // in Light, Larry's charcoal in Dark.
        backgroundColor: "var(--box-bg)",
        borderColor: "var(--border-color)",
        color: "var(--text-color)",
        ["--text-primary" as string]: "var(--text-color)",
        ["--text-secondary" as string]: "color-mix(in srgb, var(--text-color) 76%, var(--bg-color))",
        ["--text-muted" as string]: "color-mix(in srgb, var(--text-color) 58%, var(--bg-color))",
      }}
    >
      {/* Section: Conversation */}
      <div className="px-3 pt-2 pb-1 text-[11px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--text-muted)" }}>
        Conversation
      </div>
      {/* New Chat renders only where the chat panel does not own it
          (board-only Studio: it lives in the board chat panel). */}
      {onNewChatAction && (
        <button
          type="button"
          onClick={() => { onClose(); onNewChatAction(); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
        >
          <Plus size={13} className="pointer-events-none text-accent" />
          New Chat
        </button>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => { onClose(); onRenameChatAction?.(); }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-30"
        style={{ color: "var(--text-primary)" }}
      >
        <Edit2 size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
        Rename
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => { onClose(); onExportChatAction?.(); }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-30"
        style={{ color: "var(--text-primary)" }}
      >
        <Download size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
        Export
      </button>
      {onOpenSelectorAction && (
        <button
          type="button"
          onClick={() => { onClose(); onOpenSelectorAction(); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
          data-testid="header-open-selector"
        >
          <Bot size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
          Assistant &amp; model
        </button>
      )}
      {/* Voice Settings (Larry, 2026-12-18): opens the SAME panel the
          composer's speaker door opens — Settings → Voice is the one
          source of truth, this is only a door to it. The composer
          listens for the event; there is no second panel here. */}
      <button
        type="button"
        onClick={() => {
          onClose();
          window.dispatchEvent(new CustomEvent("studio:open-voice-settings"));
        }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
        style={{ color: "var(--text-primary)" }}
        data-testid="header-voice-settings"
      >
        <Volume2 size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
        Voice Settings
      </button>
      <div className="h-px mx-3" style={{ backgroundColor: "var(--border-color)" }} />
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!window.confirm("Clear all messages from this conversation? The conversation will remain, but its visible message history will be removed.")) return;
          onClose();
          onClearChatAction?.();
        }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-30"
        style={{ color: "var(--text-primary)" }}
      >
        <Eraser size={13} className="pointer-events-none" style={{ color: "#e3b341" }} />
        Clear Messages
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!window.confirm("Delete this conversation? This removes it from your chat list. Project files, Missions, and audit history will remain.")) return;
          onClose();
          onDeleteChatAction?.();
        }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-30"
        style={{ color: "#f87171" }}
      >
        <Trash2 size={13} className="pointer-events-none" />
        Delete Conversation
      </button>

      {/* Section: Workspace */}
      <div className="h-px" style={{ backgroundColor: "var(--border-color)" }} />
      <div className="px-3 pt-2 pb-1 text-[11px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--text-muted)" }}>
        Workspace
      </div>
      <button
        type="button"
        disabled={previewDisabled}
        onClick={() => { onClose(); onPreviewAction?.(); }}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40"
        style={{ color: "var(--text-primary)" }}
      >
        <Eye size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
        Preview
      </button>
      {onExportProjectAction && (
        <button
          type="button"
          disabled={exportBusy}
          onClick={() => { onClose(); onExportProjectAction(); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40"
          style={{ color: "var(--text-primary)" }}
          title="Download the project's source files as a ZIP"
          data-testid="header-export-project"
        >
          <Download size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
          {exportBusy ? "Exporting…" : "Export project (.zip)"}
        </button>
      )}
      {onDeployAction && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => { onClose(); onDeployAction(); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40"
          style={{ color: "var(--text-primary)" }}
          title="Ask LiTT to deploy this project to a live public URL"
        >
          <Rocket size={13} className="pointer-events-none text-accent" />
          Deploy…
        </button>
      )}
      {onOpenDockTabAction && (
        <button
          type="button"
          onClick={() => { onClose(); onOpenDockTabAction("terminal"); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
          aria-label="Terminal"
        >
          <Terminal size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
          Terminal
        </button>
      )}
      {onOpenDockTabAction && (
        <button
          type="button"
          onClick={() => { onClose(); onOpenDockTabAction("browser"); }}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
          style={{ color: "var(--text-primary)" }}
          aria-label="Browser"
          data-testid="header-open-browser"
        >
          <Globe size={13} className="pointer-events-none" style={{ color: "var(--text-secondary)" }} />
          Browser
        </button>
      )}
      {onExecutionModeChange && (
        <>
          <div className="h-px" style={{ backgroundColor: "var(--border-color)" }} />
          <div className="px-3 pt-2 pb-1 text-[11px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--text-muted)" }}>
            Run mode
          </div>
          <div className="flex gap-1 px-3 pb-2" role="group" aria-label="Execution mode" data-testid="execution-mode-segmented">
            {MODE_META.map((m) => {
              const isActive = m.id === executionMode;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => { onClose(); onExecutionModeChange(m.id); }}
                  className="flex-1 rounded-md px-1.5 py-1.5 text-[10px] font-bold transition-all"
                  style={{
                    color: isActive ? m.color : "var(--text-muted)",
                    backgroundColor: isActive ? m.tint : "transparent",
                    boxShadow: isActive ? `inset 0 0 0 1px ${m.border}` : "none",
                  }}
                  aria-pressed={isActive}
                  title={`${m.label} — ${m.desc}`}
                  data-testid={`execution-mode-${m.id}`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </>
      )}
      {/* No Settings item here (Larry, board-only cleanup 2026-11-14):
          Settings is a primary-nav destination, not a menu duplicate. */}
    </div>
  );
}

/**
 * Crash isolation: a render crash in this region fails alone with a
 * Retry state instead of taking the whole Studio (chat included) to
 * the route error page. See StudioRegionBoundary.
 */
export default function CommandStudioHeader(props: Parameters<typeof CommandStudioHeaderInner>[0]) {
  return (
    <StudioRegionBoundary label="Studio header">
      <CommandStudioHeaderInner {...props} />
    </StudioRegionBoundary>
  );
}
