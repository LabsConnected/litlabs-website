"use client";

/**
 * LiTT panel — left side of the Ultra Vision shell, desktop/laptop tier
 * (lg breakpoint and up). One agent, views: Chat | Jobs | Activity |
 * Files | Components (Files/Components tabs added 2026-11-13 per Larry).
 *
 * Chat: conversation transcript + composer
 * Jobs: the run's plan steps, live task steps, checks summary, work
 * log, approvals and changes — the shared ChatJobsView, the same body
 * the Board layout's chat panel shows. Larry's decided chat structure
 * (2026-11-18): the Chat panel carries a two-tab Chat | Jobs header in
 * BOTH layouts, and the run-status runtime strip lives ONLY in Jobs.
 * Activity: real-time execution telemetry (tool calls, diffs, checks, approvals)
 *
 * Both tabs share the same conversation/execution state instances
 * (passed in as content from the parent), so switching never drops
 * SSE connections or unsent drafts.
 *
 * Phase C2.1 — this is now a SINGLE persistent container across
 * collapse/expand. Collapsing does not unmount chatContent/liveContent;
 * it hides them (display:none) while the width shrinks to 64px and the
 * ambient HUD chrome is shown instead. This preserves scroll position,
 * in-flight requests, and any composer-local UI state across toggles.
 *
 * F1 (SLICE B) — overlay mode: `overlay` turns the panel into a floating
 * surface (fixed position, right side, elevated shadow, close button)
 * instead of a layout column. When closed (collapsed) in overlay mode the
 * whole panel hides with display:none — content stays mounted so SSE,
 * scroll, and drafts survive (the proven pattern). The overlay renders NO
 * composer: the persistent bottom CommandComposer is the single command
 * surface, and chatContent/liveContent are parent-provided transcript slots,
 * so there is never a duplicate composer.
 *
 * Active tab is fully controlled by the parent (CommandStudio) — this
 * component owns no tab state of its own, so header actions, collapse/
 * expand, and the panel's own tab buttons always agree on what's active.
 */

import type { ReactNode } from "react";
import { MessageSquare, Activity, Briefcase, FolderOpen, Component, PanelLeftClose, EyeOff, X } from "lucide-react";
import LiTTAmbientHUD from "./litt/LiTTAmbientHUD";
import type { DeviceStatus } from "@/lib/litt/live/types";

export type LiTTTab = "chat" | "jobs" | "live" | "files" | "components";

interface LiTTPanelProps {
  /** Chat tab content — transcript + composer */
  chatContent: ReactNode;
  /**
   * Live tab content — execution activity (LiTTLiveActivity). When
   * omitted, the Activity tab and its pane do not render at all.
   * Mockup port (2026-11-18): in the Regular layout the activity feed
   * lives in the right rail's Activity tab, so the desktop panel is
   * Chat-only and passes no liveContent — the feed exists in exactly
   * one place per layout, never mounted twice.
   */
  liveContent?: ReactNode;
  /**
   * Jobs tab content — the shared ChatJobsView (plan, live run steps,
   * checks summary, work log, approvals, changes). When provided, the
   * tab row gains a Jobs tab directly beside Chat, giving the Regular
   * layout the same Chat | Jobs two-tab header as the Board layout's
   * BoardChatPanel (Larry's decided chat structure, 2026-11-18). The
   * run-status runtime strip mounts ONLY inside this content — never
   * in the Chat pane.
   */
  jobsContent?: ReactNode;
  /**
   * Files / Components tab content — the StudioProjectFiles surface.
   * When provided, the tab row gains Files and Components tabs beside
   * Chat and Activity (Larry's placement decision, 2026-11-13: out of
   * the bottom dock / context drawer, into this top row — desktop and
   * mobile sheet alike). At this base Files and Components are one
   * combined surface (the dock/drawer header literally reads
   * "Files / Components"), so both tabs show this single slot — it is
   * mounted exactly once here, never duplicated per tab.
   */
  filesContent?: ReactNode;
  /** Controlled active tab */
  activeTab: LiTTTab;
  onTabChange: (tab: LiTTTab) => void;
  /** Collapsed (64px ambient HUD) vs expanded (resizable) */
  collapsed: boolean;
  onCollapse: () => void;
  onExpand: () => void;
  /**
   * Fully hidden (Larry's hideable-chat ruling, 2026-11-25): the
   * panel leaves the layout entirely so the workspace takes the
   * full width, but stays MOUNTED (display:none — the Phase C2.1
   * pattern), so chat content, SSE streams, scroll position, and
   * composer drafts survive. The parent renders the slim Chat tab
   * that brings it back. Desktop in-flow mode only; overlay mode
   * already hides via `collapsed`.
   */
  hidden?: boolean;
  /** Hide the panel entirely (renders the Hide button in the header). */
  onHide?: () => void;
  /**
   * F1 overlay mode (SLICE B): render as a floating panel (fixed, right
   * side, elevated shadow, close button) instead of a layout column.
   * Closed overlay panels hide with display:none (content stays mounted).
   * No composer is rendered in overlay mode — the bottom command bar owns it.
   */
  overlay?: boolean;
  /** Truthful voice/mic state for the collapsed HUD */
  voiceConnected?: boolean;
  microphoneStatus?: DeviceStatus;
  /** Expanded width in pixels (controlled by parent via useResizableWidth) */
  expandedWidth?: number;
  /**
   * Max width clamp for the expanded panel (CSS length). Defaults to the
   * legacy "min(640px, 26vw)". The left chat dock passes "500px" so the
   * spec's 300–500px range is reachable at common desktop viewports.
   */
  expandedMaxWidth?: string;
  /** Clean entry (no project): chat takes the full body width — never a half panel beside empty black workspace. */
  fullWidth?: boolean;
}

export default function LiTTPanel({
  chatContent,
  liveContent,
  jobsContent,
  filesContent,
  activeTab,
  onTabChange,
  collapsed,
  onCollapse,
  onExpand,
  hidden = false,
  onHide,
  overlay = false,
  voiceConnected,
  microphoneStatus,
  expandedWidth = 320,
  expandedMaxWidth,
  fullWidth = false,
}: LiTTPanelProps) {
  return (
    <aside
      className={
        overlay
          ? "fixed z-[70] flex flex-col overflow-hidden rounded-2xl border"
          : fullWidth
            ? "flex h-full min-w-0 flex-1 flex-col overflow-hidden"
            : "hidden h-full shrink-0 flex-col overflow-hidden border-r transition-[width] duration-150 ease-out lg:flex"
      }
      style={
        overlay
          ? {
              // Floating panel: pinned right, clears the header above and
              // the persistent bottom command bar below. Clamped so it
              // always fits a 390px viewport.
              display: collapsed ? "none" : "flex",
              top: 64,
              right: 12,
              bottom: 104,
              width: `min(${expandedWidth}px, calc(100vw - 24px))`,
              backgroundColor: "var(--studio-elevated)",
              border: "1px solid var(--studio-border-strong)",
              boxShadow:
                "0 24px 80px rgba(14,60,26,0.18), 0 0 0 1px rgba(23,122,54,0.12), 0 8px 32px rgba(14,60,26,0.12)",
            }
          : {
              // Fully hidden: out of the layout, still mounted (see
              // the `hidden` prop) — inline display wins over the
              // responsive class so the workspace takes the full
              // width while every chat state survives.
              display: hidden ? "none" : undefined,
              width: fullWidth ? "100%" : collapsed ? 64 : `clamp(300px, ${expandedWidth}px, ${expandedMaxWidth ?? "min(640px, 26vw)"})`,
              minWidth: fullWidth ? 0 : collapsed ? 64 : 280,
              maxWidth: fullWidth ? "100%" : collapsed ? 64 : "36vw",
              backgroundColor: "var(--studio-surface)",
              borderRight: "1px solid var(--studio-border)",
              backdropFilter: "blur(12px)",
            }
      }
      data-testid="litt-panel"
      data-collapsed={collapsed}
      data-hidden={hidden}
      data-overlay={overlay}
      data-full-width={fullWidth}
      aria-label="LiTT assistant panel"
    >
      {/* Collapsed chrome — always mounted, shown only while collapsed.
          Kept as a sibling (not a ternary branch) so toggling collapse
          never unmounts the expanded chrome/content below. */}
      <div style={{ display: collapsed ? "flex" : "none" }} className="h-full min-h-0 flex-1 flex-col" data-testid="litt-panel-collapsed-chrome">
        <LiTTAmbientHUD
          onExpand={onExpand}
          voiceConnected={voiceConnected}
          microphoneStatus={microphoneStatus}
        />
      </div>

      {/* Expanded chrome + content — always mounted, hidden (not
          unmounted) while collapsed. This is what preserves scroll
          position, in-flight requests, and composer-local UI state
          across collapse/expand (Phase C2.1). */}
      <div style={{ display: collapsed ? "none" : "flex" }} className="h-full min-h-0 flex-1 flex-col overflow-hidden" data-testid="litt-panel-expanded-chrome">
        {/* Tab header */}
        <div
          className="flex shrink-0 items-center gap-0.5 border-b px-2 py-1.5"
          style={{
            borderColor: "var(--studio-border)",
            backgroundColor: "var(--studio-surface)",
          }}
        >
          {/* No logo next to Chat (Larry, 2026-12-13): old colorful mark removed; chat header stays clean. */}
          <button
            type="button"
            onClick={() => onTabChange("chat")}
            className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-all"
            style={{
              color: activeTab === "chat" ? "var(--color-accent)" : "var(--text-muted)",
              backgroundColor: activeTab === "chat" ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
            }}
            aria-pressed={activeTab === "chat"}
            data-testid="litt-tab-chat"
          >
            <MessageSquare size={12} className="pointer-events-none" />
            Chat
          </button>
          {jobsContent ? (
            <button
              type="button"
              onClick={() => onTabChange("jobs")}
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-all"
              style={{
                color: activeTab === "jobs" ? "var(--color-accent)" : "var(--text-muted)",
                backgroundColor: activeTab === "jobs" ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
              }}
              aria-pressed={activeTab === "jobs"}
              data-testid="litt-tab-jobs"
            >
              <Briefcase size={12} className="pointer-events-none" />
              Jobs
            </button>
          ) : null}
          {liveContent ? (
            <button
              type="button"
              onClick={() => onTabChange("live")}
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-all"
              style={{
                color: activeTab === "live" ? "var(--color-accent)" : "var(--text-muted)",
                backgroundColor: activeTab === "live" ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
              }}
              aria-pressed={activeTab === "live"}
              data-testid="litt-tab-live"
            >
              <Activity size={12} className="pointer-events-none" />
              Activity
            </button>
          ) : null}
          {filesContent ? (
            <>
              <button
                type="button"
                onClick={() => onTabChange("files")}
                className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-all"
                style={{
                  color: activeTab === "files" ? "var(--color-accent)" : "var(--text-muted)",
                  backgroundColor: activeTab === "files" ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
                }}
                aria-pressed={activeTab === "files"}
                data-testid="litt-tab-files"
              >
                <FolderOpen size={12} className="pointer-events-none" />
                Files
              </button>
              <button
                type="button"
                onClick={() => onTabChange("components")}
                className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-all"
                style={{
                  color: activeTab === "components" ? "var(--color-accent)" : "var(--text-muted)",
                  backgroundColor: activeTab === "components" ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
                }}
                aria-pressed={activeTab === "components"}
                data-testid="litt-tab-components"
              >
                <Component size={12} className="pointer-events-none" />
                Components
              </button>
            </>
          ) : null}
          <div className="flex-1" />
          {!overlay && onHide ? (
            <button
              type="button"
              onClick={onHide}
              className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Hide chat"
              data-testid="litt-panel-hide"
              title="Hide chat — the workspace takes the full width"
            >
              <EyeOff size={14} className="pointer-events-none" />
            </button>
          ) : null}
          {overlay ? (
            <button
              type="button"
              onClick={onCollapse}
              className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Close LiTT panel"
              data-testid="litt-panel-close"
              title="Close"
            >
              <X size={14} className="pointer-events-none" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onCollapse}
              className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Collapse LiTT panel"
              data-testid="litt-panel-collapse"
              title="Collapse"
            >
              <PanelLeftClose size={14} className="pointer-events-none" />
            </button>
          )}
        </div>

        {/* Tab panels — grid-stacked for zero layout shift.
            Both panels stay mounted so SSE state, scroll position,
            and unsent composer drafts survive tab switches. */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div
            className="absolute inset-0 flex flex-col overflow-hidden"
            style={{
              visibility: activeTab === "chat" ? "visible" : "hidden",
              pointerEvents: activeTab === "chat" ? "auto" : "none",
            }}
            data-active={activeTab === "chat"}
            data-testid="litt-chat-panel"
          >
            {chatContent}
          </div>
          {jobsContent ? (
            <div
              className="absolute inset-0 flex flex-col overflow-hidden"
              style={{
                visibility: activeTab === "jobs" ? "visible" : "hidden",
                pointerEvents: activeTab === "jobs" ? "auto" : "none",
              }}
              data-active={activeTab === "jobs"}
              data-testid="litt-jobs-panel"
            >
              {jobsContent}
            </div>
          ) : null}
          {liveContent ? (
            <div
              className="absolute inset-0 flex flex-col overflow-hidden"
              style={{
                visibility: activeTab === "live" ? "visible" : "hidden",
                pointerEvents: activeTab === "live" ? "auto" : "none",
              }}
              data-active={activeTab === "live"}
              data-testid="litt-live-panel"
            >
              {liveContent}
            </div>
          ) : null}
          {filesContent ? (
            <div
              className="absolute inset-0 flex flex-col overflow-hidden"
              style={{
                visibility: activeTab === "files" || activeTab === "components" ? "visible" : "hidden",
                pointerEvents: activeTab === "files" || activeTab === "components" ? "auto" : "none",
              }}
              data-active={activeTab === "files" || activeTab === "components"}
              data-testid="litt-files-panel"
            >
              {filesContent}
            </div>
          ) : null}
        </div>
      </div>
    </aside>
  );
}
