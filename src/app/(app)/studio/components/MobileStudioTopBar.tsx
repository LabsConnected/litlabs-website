"use client";
import StudioRegionBoundary from "./StudioRegionBoundary";

/**
 * MobileStudioTopBar — the slim phone top bar (mobile layout card,
 * 2026-11-19).
 *
 * Chat is the home surface: project picker on the left, one menu
 * button on the right — no rows of icons, and (Amendment 2, Larry
 * 2026-12-18) no Chat / Jobs row in the chat panel: Chat / Jobs
 * switching lives in the hamburger drop-down.
 * (Walk follow-up, Larry 2026-12-18 23:06–23:07: this row carries
 * NO logo and NO New Chat. The wide logo moved one bar up, into the
 * AppShell top row beside OWNER + avatar; the "+ New Chat" pill
 * that sat here is gone — the utility bar above the composer holds
 * the one phone New Chat. Both rulings supersede Amendment 4 and
 * the 18:03 logo placement below.)
 * When a tool surface is open instead of chat, the bar leads with
 * a prominent Back to chat.
 *
 * Rendered only below the lg breakpoint (the mobile viewport tier is
 * <1024px); the desktop CommandStudioHeader takes over at lg and up.
 */

import { useState } from "react";
import { ChevronLeft, Menu, type LucideIcon } from "lucide-react";
import { BrandLogo } from "@/components/branding/BrandLogo";
import { StudioHeaderCluster } from "@/components/AppShell";
import StudioProjectPicker from "./StudioProjectPicker";
import StudioMenuSheet from "./StudioMenuSheet";

export type MobilePanelTab = "chat" | "jobs";

export interface MobileNavItem {
  label: string;
  href: string;
  /** Tile icon for the menu bottom sheet (Option B, 2026-12-19). */
  icon?: LucideIcon;
}

export interface MobileStudioTopBarProps {
  projectId: string | null;
  projectName: string | null;
  onProjectSelect?: (projectId: string) => void;
  onCreateProject?: () => void;
  onDeleteProject?: (projectId: string) => void;
  onProjectRenamed?: (projectId: string, name: string) => void;
  /** True while the LiTT chat sheet is the visible surface. */
  chatOpen: boolean;
  /** Label of the open tool surface when chat is closed. */
  surfaceLabel?: string;
  onBackToChat?: () => void;
  onOpenMenu?: () => void;
  /** A run is in flight — surfaced as a small working dot by the menu. */
  busy?: boolean;
  /**
   * Chat / Jobs switching state (phone top-bar slimming, Larry
   * 2026-12-18; Amendment 2): when panelTab + onPanelTabChange are
   * provided, the hamburger drop-down carries a Chat entry that
   * drives the chat panel's tab back to Chat. The Jobs entry this
   * menu carried as an interim route is retired (Larry, 2026-12-18):
   * Jobs is its own Board window. The panelTab state itself stays —
   * the chat panel and the Board still drive it. The segmented
   * toggle row is gone entirely — the slim row itself stays
   * picker + hamburger only.
   */
  panelTab?: MobilePanelTab;
  onPanelTabChange?: (tab: MobilePanelTab) => void;
  /**
   * Site destinations for the hamburger menu (phone top-bar
   * slimming, Larry 2026-12-18; presentation became Bottom Sheet B
   * on 2026-12-19): when provided, the menu button opens
   * StudioMenuSheet with these destinations as tiles instead of
   * firing onOpenMenu directly. onOpenMenu, when also provided,
   * stays reachable as the sheet's Open Board button, so the board
   * sheet keeps its menu path up. New Chat is not in this menu and
   * not in the row either (Larry, 2026-12-18 23:07 — it lives in
   * the utility bar above the composer), and neither is Clear.
   */
  navItems?: MobileNavItem[];
  /**
   * Mobile left drawer (prototype, 2026-12-29): when provided, the
   * hamburger sits at the LEFT and opens the drawer (projects,
   * search, recent, Board tools) over a scrim, replacing the bottom
   * menu sheet as the phone's navigation. The merged single header
   * also carries the logo and account cluster in this row.
   */
  onOpenDrawer?: () => void;
}

const BAR_STYLE = {
  backgroundColor: "var(--studio-surface)",
  borderColor: "var(--studio-border)",
} as const;

function MobileStudioTopBarInner({
  projectId,
  projectName,
  onProjectSelect,
  onCreateProject,
  onDeleteProject,
  onProjectRenamed,
  chatOpen,
  surfaceLabel,
  onBackToChat,
  onOpenMenu,
  busy,
  panelTab,
  onPanelTabChange,
  navItems,
  onOpenDrawer,
}: MobileStudioTopBarProps) {
  const [navOpen, setNavOpen] = useState(false);

  return (
    <header
      // One-header architecture (Larry, 2026-12-10): this bar renders
      // only while a tool surface is open. While chat is open the
      // LiTTMobileSheet owns the single phone header (project picker,
      // Back to Studio, one menu). The former FR-062
      // z-[10022] overlay stacked this bar over the sheet, producing
      // duplicated New Chat/menu buttons and clipping the chat card
      // heading behind the project selector — removed at the root.
      className="relative flex h-[var(--studio-header-h)] shrink-0 items-center gap-1 border-b px-2"
      style={BAR_STYLE}
      data-testid="mobile-studio-topbar"
    >
      {/* No logo in this row (Larry, 2026-12-18 23:06): the wide
          Tech-Nature mark the 18:03 fix placed here sat in the
          project-picker row, one bar too low — "logo is on the
          wrong bar one more up." It now renders in the AppShell
          top row (beside OWNER + avatar), which is the top of
          Studio on every route. This row is picker + hamburger. */}
      {onOpenDrawer && (
        <button
          type="button"
          onClick={onOpenDrawer}
          className="relative grid min-h-11 min-w-11 shrink-0 place-items-center rounded-lg transition hover:bg-black/5"
          style={{ color: "var(--text-secondary)" }}
          aria-label="Open navigation"
          aria-haspopup="dialog"
          data-testid="mobile-studio-drawer-open"
        >
          <Menu size={20} className="pointer-events-none" aria-hidden />
          {busy && (
            <span className="absolute right-1.5 top-1.5 h-2 w-2 animate-pulse rounded-full" style={{ backgroundColor: "var(--litt-primary)" }} data-testid="mobile-menu-busy-dot" aria-hidden />
          )}
        </button>
      )}
      {/* The one logo, in the one merged header row. */}
      <div className="shrink-0" data-testid="studio-header-logo">
        <BrandLogo href="/studio" size={19} showText={false} variant="full" />
      </div>
      {chatOpen ? (
        <div className="min-w-0 flex-1">
          <StudioProjectPicker
            projectId={projectId}
            projectName={projectName}
            onSelect={(id) => onProjectSelect?.(id)}
            onCreateProject={onCreateProject}
            onDeleteProject={onDeleteProject}
            onProjectRenamed={onProjectRenamed}
          />
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            onClick={onBackToChat}
            className="flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-[12px] font-bold transition active:scale-95"
            style={{ color: "var(--litt-primary)" }}
            aria-label="Back to chat"
            data-testid="mobile-back-to-chat"
          >
            <ChevronLeft size={18} className="pointer-events-none" aria-hidden />
            <span className="pointer-events-none">Back to chat</span>
          </button>
          {surfaceLabel && (
            <span
              className="min-w-0 truncate text-[11px] font-bold"
              style={{ color: "var(--text-muted)" }}
              data-testid="mobile-surface-label"
            >
              {surfaceLabel}
            </span>
          )}
        </div>
      )}

      {/* No New Chat in this row (Larry, 2026-12-18 23:07: "the
          new chat top needs to go"): the phone carried two — this
          row's "+ New Chat" pill (#1322) and the utility bar's
          purple New Chat (#1324). The pill is removed; the utility
          bar above the composer is the one phone New Chat. This
          supersedes Amendment 4, which had kept the pill here. */}

      <StudioHeaderCluster />
      {!onOpenDrawer && (onOpenMenu || navItems) && (
        <button
          type="button"
          onClick={() => {
            if (navItems) {
              setNavOpen((v) => !v);
            } else {
              onOpenMenu?.();
            }
          }}
          className="relative grid min-h-11 min-w-11 shrink-0 place-items-center rounded-lg transition hover:bg-black/5"
          style={{ color: "var(--text-secondary)" }}
          aria-label="Menu"
          title="Menu"
          aria-haspopup={navItems ? "dialog" : undefined}
          aria-expanded={navItems ? navOpen : undefined}
          data-testid="mobile-studio-menu"
        >
          <Menu size={20} className="pointer-events-none" aria-hidden />
          {busy && (
            <span
              className="absolute right-1.5 top-1.5 h-2 w-2 animate-pulse rounded-full"
              style={{ backgroundColor: "var(--litt-primary)" }}
              data-testid="mobile-menu-busy-dot"
              aria-hidden
            />
          )}
        </button>
      )}

      {/* Menu = Bottom Sheet B, pro finish (Larry, 2026-12-18
          22:05 pick, built 2026-12-19): the hamburger opens
          StudioMenuSheet — account row, nine "Go to" tiles, wide
          Open Board button — over a dimmed Studio. Jobs is NOT a
          tile (Larry, 2026-12-18: Jobs is its own Board window,
          "not in hamburger"); New Chat is NOT here either (the
          utility bar above the composer holds the one phone New
          Chat), and neither is Clear. The Chat tile keeps the old
          panel's one job: return the chat panel to its Chat tab. */}
      {!onOpenDrawer && navItems && (
        <StudioMenuSheet
          open={navOpen}
          onClose={() => setNavOpen(false)}
          navItems={navItems}
          chatCurrent={chatOpen}
          onShowChat={
            panelTab && onPanelTabChange
              ? () => onPanelTabChange("chat")
              : undefined
          }
          onOpenBoard={onOpenMenu}
        />
      )}
    </header>
  );
}

/**
 * Crash isolation: a render crash in this region fails alone with a
 * Retry state instead of taking the whole Studio (chat included) to
 * the route error page. See StudioRegionBoundary.
 */
export default function MobileStudioTopBar(props: Parameters<typeof MobileStudioTopBarInner>[0]) {
  return (
    <StudioRegionBoundary label="Studio header">
      <MobileStudioTopBarInner {...props} />
    </StudioRegionBoundary>
  );
}
