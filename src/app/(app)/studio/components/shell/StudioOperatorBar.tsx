"use client";

/**
 * StudioOperatorBar — shared bottom execution/status bar.
 *
 * Uses REAL execution state from useExecutionStore.
 * No fake progress, no fake ETA, no fake cost.
 *
 * Actions reuse existing handlers passed from CommandStudio.
 */

import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Circle,
  Eye,
  Edit3,
  Shield,
  XCircle,
  Terminal,
  RotateCcw,
  X,
  MessageSquarePlus,
  MoreVertical,
  History,
  Trash2,
} from "lucide-react";
import type { ComponentType, CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTheme } from "@/context/ThemeContext";
import { useExecutionStore, type ExecutionPhase } from "../../stores/useExecutionStore";
import { useConversationStore } from "../../stores/useConversationStore";
import { formatRunTimestamp } from "../../lib/last-run-outcome";

const PHASE_META: Record<ExecutionPhase, { label: string; icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string; style?: CSSProperties }>; color: string }> = {
  idle: { label: "Idle", icon: Circle, color: "var(--text-muted)" },
  planning: { label: "Planning", icon: Activity, color: "var(--color-accent)" },
  inspecting: { label: "Inspecting", icon: Eye, color: "var(--color-accent)" },
  editing: { label: "Editing", icon: Edit3, color: "var(--color-accent)" },
  testing: { label: "Testing", icon: CheckCircle2, color: "#e3b341" },
  verifying: { label: "Verifying", icon: Shield, color: "var(--color-accent)" },
  done: { label: "Complete", icon: CheckCircle2, color: "var(--color-accent)" },
  failed: { label: "Needs verification", icon: XCircle, color: "#ef4444" },
  cancelled: { label: "Cancelled", icon: XCircle, color: "#ef4444" },
  awaiting_approval: { label: "Waiting for approval", icon: AlertTriangle, color: "#e3b341" },
  awaiting_input: { label: "Awaiting input", icon: AlertTriangle, color: "#e3b341" },
  // Station Control bridge (§9) — additive entries for the new phases.
  researching: { label: "Researching", icon: Eye, color: "var(--color-accent)" },
  reading: { label: "Reading sources", icon: Eye, color: "var(--color-accent)" },
  answering: { label: "Answering", icon: Eye, color: "var(--color-accent)" },
  creating: { label: "Creating", icon: Edit3, color: "var(--color-accent)" },
  browsing: { label: "Browsing", icon: Eye, color: "var(--color-accent)" },
  running: { label: "Running", icon: Terminal, color: "#e3b341" },
  deploying: { label: "Deploying", icon: Activity, color: "var(--color-accent)" },
};

export interface StudioOperatorBarProps {
  onOpenTerminal?: () => void;
  onOpenActivity?: () => void;
  onRollback?: () => void;
  onStop?: () => void;
  onResolveApproval?: (decision: "approved" | "rejected") => void;
  /** Utility-bar New Chat (Larry, 2026-12-18, Option A): starts a
   *  fresh conversation; history is kept. */
  onNewChat?: () => void;
  /** Utility-bar Chat History: open a past conversation by id. */
  onOpenChatHistory?: (conversationId: string) => void;
  /** Utility-bar Clear Chat: DELETES the current conversation after
   *  confirmation (the bar confirms before calling). Project files,
   *  Brain memory, and Board state are untouched. */
  onClearChat?: () => void;
  terminalStatus?: string;
  modelLabel?: string;
  /**
   * True when the conversation's most recent settled run failed. The
   * execution store is live-only — after a reload its phase is "idle"
   * even when the last run failed — so the parent passes the persisted
   * outcome and the bar must not read "Idle" over a failed run.
   */
  lastRunFailed?: boolean;
  /**
   * FR-076 — when the failed run finished (ms epoch), when known. The
   * settled failure is persisted history: the bar dates it so the red
   * label reads as that run's record, not as the bar's current status.
   */
  lastRunFailedAt?: number | null;
}

export default function StudioOperatorBar({
  onOpenTerminal,
  onOpenActivity,
  onRollback,
  onStop,
  onResolveApproval,
  onNewChat,
  onOpenChatHistory,
  onClearChat,
  terminalStatus,
  modelLabel,
  lastRunFailed = false,
  lastRunFailedAt = null,
}: StudioOperatorBarProps) {
  // Utility-bar menu (Option A): three-dot menu with New Chat, Chat
  // History, Clear Chat. Rendered through a portal with fixed
  // positioning — the bar itself scrolls horizontally and would clip
  // an in-flow dropdown. One menu, two views (actions, then history).
  const [menuView, setMenuView] = useState<"closed" | "actions" | "history">("closed");
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const conversations = useConversationStore((s) => s.conversations);
  const selectedConversationId = useConversationStore((s) => s.selectedConversationId);
  useEffect(() => {
    if (menuView === "closed") return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      if (menuButtonRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setMenuView("closed");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuView("closed");
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuView]);
  const recentConversations = [...conversations]
    .filter((c) => !c.archivedAt)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, 12);
  const { tokens } = useTheme();
  const phase = useExecutionStore((s) => s.phase);
  const isRunning = useExecutionStore((s) => s.isRunning);
  const pendingApproval = useExecutionStore((s) => s.pendingApproval);
  const checkpoint = useExecutionStore((s) => s.checkpoint);
  const changesSummary = useExecutionStore((s) => s.changesSummary);
  const previewPreparing = useExecutionStore((s) => s.previewPreparing);

  const meta = PHASE_META[phase] ?? PHASE_META.idle;
  const PhaseIcon = meta.icon;

  // While the preview is being prepared (workspace provisioning + dev server
  // start + health check), show a truthful "Preparing preview" state — but
  // only when no agent run is in progress (agent runs take precedence and
  // already set a non-idle phase).
  const showPreviewPreparing = previewPreparing && phase === "idle" && !isRunning;
  // Settled-failure display: only when the live store has nothing to say
  // (idle, not running). A live phase always wins — it is newer truth.
  const showLastRunFailed =
    lastRunFailed && phase === "idle" && !isRunning && !showPreviewPreparing;
  const displayLabel = showPreviewPreparing
    ? "Preparing preview"
    : showLastRunFailed
      ? "Last run failed"
      : meta.label;
  const displayColor = showPreviewPreparing
    ? "#e3b341"
    : showLastRunFailed
      ? "#ef4444"
      : meta.color;
  const DisplayIcon = showPreviewPreparing
    ? Activity
    : showLastRunFailed
      ? XCircle
      : PhaseIcon;

  const fileCount = changesSummary
    ? changesSummary.added + changesSummary.modified + changesSummary.deleted + changesSummary.renamed
    : 0;
  const changeLabels = changesSummary
    ? [
        changesSummary.added > 0 ? `${changesSummary.added} created` : null,
        changesSummary.modified > 0 ? `${changesSummary.modified} modified` : null,
        changesSummary.deleted > 0 ? `${changesSummary.deleted} deleted` : null,
        changesSummary.renamed > 0 ? `${changesSummary.renamed} renamed` : null,
      ].filter(Boolean).join(" · ")
    : "";

  return (
    <div
      className="flex h-8 shrink-0 items-center gap-2 border-t px-3 text-[11px] overflow-x-auto"
      style={{
        backgroundColor: tokens.surface,
        borderColor: tokens.border,
        color: "var(--text-muted)",
        backdropFilter: "blur(8px)",
      }}
      data-testid="studio-operator-bar"
      role="status"
      aria-label="Operator status"
    >
      {/* Phase indicator */}
      <div className="flex items-center gap-1.5">
        <DisplayIcon
          size={12}
          strokeWidth={2}
          className={`pointer-events-none ${showPreviewPreparing ? "animate-pulse" : ""}`}
          style={{ color: displayColor }}
        />
        <span
          className="font-bold"
          style={{ color: displayColor }}
        >
          Operator
        </span>
        <span style={{ color: "var(--text-muted)" }}>·</span>
        <span style={{ color: displayColor }}>{displayLabel}</span>
        {/* FR-076: date the settled failure — it is the record of a
            finished run, shown next to its label so the bar's landing
            impression is history, not a live red alert. */}
        {showLastRunFailed && lastRunFailedAt ? (
          <span style={{ color: "var(--text-muted)" }}>· {formatRunTimestamp(lastRunFailedAt)}</span>
        ) : null}
      </div>

      {/* File changes (only when real data exists) */}
      {fileCount > 0 && (
        <span className="hidden sm:inline" style={{ color: "var(--text-muted)" }}>
          · Saved · {changeLabels || `${fileCount} file${fileCount === 1 ? "" : "s"}`}
        </span>
      )}

      {/* Terminal status */}
      {terminalStatus && (
        <span className="hidden md:inline" style={{ color: "var(--text-muted)" }}>
          · {terminalStatus}
        </span>
      )}

      {/* Model */}
      {modelLabel && (
        <span className="hidden lg:inline" style={{ color: "var(--text-muted)" }}>
          · {modelLabel}
        </span>
      )}

      {/* Checkpoint indicator */}
      {checkpoint?.gitSha && (
        <span className="hidden lg:inline font-mono" style={{ color: "var(--text-muted)" }}>
          · {checkpoint.gitSha.slice(0, 8)}
        </span>
      )}

      <div className="flex-1" />

      {/* Running pulse — no fake percentage */}
      {isRunning && (
        <span
          className="flex items-center gap-1 text-accent"
          aria-label="Run in progress"
        >
          <span
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
            aria-hidden
          />
          <span className="hidden sm:inline">Running</span>
        </span>
      )}

      {/* Approval actions */}
      {pendingApproval && onResolveApproval && (
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onResolveApproval("approved")}
            className="rounded border border-accent/20 bg-accent/10 px-2 py-0.5 text-[10px] font-bold text-accent transition hover:bg-accent/20"
            aria-label="Approve"
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => onResolveApproval("rejected")}
            className="rounded px-2 py-0.5 text-[10px] font-bold transition hover:bg-white/10"
            style={{
              backgroundColor: "rgba(239,68,68,0.1)",
              color: "#ef4444",
              border: "1px solid rgba(239,68,68,0.2)",
            }}
            aria-label="Reject"
          >
            Reject
          </button>
        </div>
      )}

      {/* Action buttons — only when handlers exist */}
      <div className="flex items-center gap-0.5">
        {isRunning && onStop && (
          <button
            type="button"
            onClick={onStop}
            className="grid h-5 w-5 place-items-center rounded transition hover:bg-white/10"
            style={{ color: "var(--text-muted)" }}
            aria-label="Stop run"
            title="Stop"
          >
            <X size={11} className="pointer-events-none" />
          </button>
        )}
        {onOpenActivity && (
          <button
            type="button"
            onClick={onOpenActivity}
            className="grid h-5 w-5 place-items-center rounded transition hover:bg-white/10"
            style={{ color: "var(--text-muted)" }}
            aria-label="View activity"
            title="Activity"
          >
            <Activity size={11} className="pointer-events-none" />
          </button>
        )}
        {onOpenTerminal && (
          <button
            type="button"
            onClick={onOpenTerminal}
            className="grid h-5 w-5 place-items-center rounded transition hover:bg-white/10"
            style={{ color: "var(--text-muted)" }}
            aria-label="Open terminal"
            title="Terminal"
          >
            <Terminal size={11} className="pointer-events-none" />
          </button>
        )}
        {/* New Chat — immediately after Terminal (Larry, 2026-12-18,
            Option A utility bar): purple chat-plus with its label.
            Starts a fresh conversation; history is kept. This is the
            ONE New Chat in the chat column now — the button that used
            to sit above the conversation is gone. */}
        {onNewChat && (
          <button
            type="button"
            onClick={onNewChat}
            className="flex min-h-6 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-black transition hover:bg-white/10"
            style={{ color: "#A855F7" }}
            aria-label="New Chat"
            title="New Chat — start a fresh conversation (history is kept)"
            data-testid="operator-new-chat"
          >
            <MessageSquarePlus size={12} className="pointer-events-none" />
            New Chat
          </button>
        )}
        {/* Three-dot menu: New Chat · Chat History · Clear Chat. */}
        {(onNewChat || onOpenChatHistory || onClearChat) && (
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => {
              if (menuView === "closed") {
                setMenuRect(menuButtonRef.current?.getBoundingClientRect() ?? null);
                setMenuView("actions");
              } else {
                setMenuView("closed");
              }
            }}
            className="grid min-h-6 min-w-6 place-items-center rounded transition hover:bg-white/10"
            style={{ color: "var(--text-muted)" }}
            aria-label="Chat menu"
            aria-expanded={menuView !== "closed"}
            title="Chat menu"
            data-testid="operator-chat-menu"
          >
            <MoreVertical size={12} className="pointer-events-none" />
          </button>
        )}
        {checkpoint?.gitSha && onRollback && !isRunning && (
          <button
            type="button"
            onClick={onRollback}
            className="grid h-5 w-5 place-items-center rounded transition hover:bg-white/10"
            style={{ color: "var(--text-muted)" }}
            aria-label="Rollback to checkpoint"
            title="Rollback"
          >
            <RotateCcw size={11} className="pointer-events-none" />
          </button>
        )}
      </div>

      {/* Three-dot menu panel — portaled out of the scrolling bar.
          Clear Chat here DELETES the current conversation after a
          confirmation (utility-bar spec wording, kept distinct from
          the header menu's classic clear). Neither action touches
          project files, Brain memory, or Board state. */}
      {menuView !== "closed" && menuRect && typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Chat menu"
            className="fixed z-[210] w-56 overflow-hidden rounded-xl border shadow-2xl"
            style={{
              bottom: window.innerHeight - menuRect.top + 6,
              right: Math.max(8, window.innerWidth - menuRect.right),
              backgroundColor: "var(--box-bg, var(--studio-elevated))",
              borderColor: "var(--border-color, var(--studio-border-strong))",
              color: "var(--text-primary)",
            }}
            data-testid="operator-chat-menu-panel"
          >
            {menuView === "actions" ? (
              <div className="py-1">
                {onNewChat && (
                  <button
                    type="button"
                    onClick={() => { setMenuView("closed"); onNewChat(); }}
                    className="flex min-h-10 w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
                    data-testid="operator-menu-new-chat"
                  >
                    <MessageSquarePlus size={13} className="pointer-events-none" style={{ color: "#A855F7" }} />
                    New Chat
                  </button>
                )}
                {onOpenChatHistory && (
                  <button
                    type="button"
                    onClick={() => setMenuView("history")}
                    className="flex min-h-10 w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
                    data-testid="operator-menu-history"
                  >
                    <History size={13} className="pointer-events-none" style={{ color: "var(--text-muted)" }} />
                    Chat History
                  </button>
                )}
                {onClearChat && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuView("closed");
                      if (window.confirm("Delete this conversation? It will be removed from your chat history. Project files, Brain memory, and the Board stay untouched.")) {
                        onClearChat();
                      }
                    }}
                    className="flex min-h-10 w-full items-center gap-2.5 px-3 py-2 text-left text-[12px] font-bold transition-colors hover:bg-black/5"
                    style={{ color: "#f87171" }}
                    data-testid="operator-menu-clear-chat"
                  >
                    <Trash2 size={13} className="pointer-events-none" />
                    Clear Chat
                  </button>
                )}
              </div>
            ) : (
              <div className="py-1" data-testid="operator-chat-history">
                <div className="px-3 pb-1 pt-2 text-[10px] font-black uppercase tracking-[0.14em]" style={{ color: "var(--text-muted)" }}>
                  Chat History
                </div>
                {recentConversations.length === 0 ? (
                  <p className="px-3 py-2 text-[12px]" style={{ color: "var(--text-muted)" }}>
                    No past chats yet.
                  </p>
                ) : (
                  <div className="max-h-64 overflow-y-auto">
                    {recentConversations.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => { setMenuView("closed"); onOpenChatHistory?.(c.id); }}
                        className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-[12px] font-semibold transition-colors hover:bg-black/5"
                        style={{ color: c.id === selectedConversationId ? "#177a36" : "var(--text-primary)" }}
                        data-testid="operator-history-item"
                      >
                        <span className="min-w-0 flex-1 truncate">{c.title?.trim() || "Untitled chat"}</span>
                        {c.id === selectedConversationId && (
                          <span className="shrink-0 text-[9px] font-black uppercase">Open</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
