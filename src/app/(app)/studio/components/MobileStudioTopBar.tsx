"use client";

/**
 * MobileStudioTopBar — the slim phone top bar (mobile layout card,
 * 2026-11-19).
 *
 * Chat is the home surface: project name on the left, New Chat + one
 * menu button on the right — no rows of icons. When a tool surface is
 * open instead of chat, the bar leads with a prominent Back to chat.
 *
 * Rendered only below the lg breakpoint (the mobile viewport tier is
 * <1024px); the desktop CommandStudioHeader takes over at lg and up.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronLeft, Menu, Plus } from "lucide-react";
import StudioProjectPicker from "./StudioProjectPicker";
import { BOARD_ACCENT_VIOLET } from "./board/board-types";

export type MobilePanelTab = "chat" | "jobs";

export interface MobileNavItem {
  label: string;
  href: string;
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
  onNewChat?: () => void;
  onOpenMenu?: () => void;
  /** A run is in flight — surfaced as a small working dot by the menu. */
  busy?: boolean;
  /**
   * Slim-row Chat / Jobs segmented toggle (phone top-bar slimming,
   * Larry 2026-12-18): when panelTab + onPanelTabChange are provided,
   * the toggle renders inside this one row and the chat panel's own
   * tab row steps aside, so the two never stack as separate rows.
   */
  panelTab?: MobilePanelTab;
  onPanelTabChange?: (tab: MobilePanelTab) => void;
  /**
   * Site destinations for the hamburger drop-down (phone top-bar
   * slimming, Larry 2026-12-18): when provided, the menu button opens
   * a real drop-down panel listing these links instead of firing
   * onOpenMenu directly. onOpenMenu, when also provided, stays
   * reachable as the panel's "Board" entry, so the board sheet keeps
   * its menu path up.
   */
  navItems?: MobileNavItem[];
}

const BAR_STYLE = {
  backgroundColor: "var(--studio-surface)",
  borderColor: "var(--studio-border)",
} as const;

export default function MobileStudioTopBar({
  projectId,
  projectName,
  onProjectSelect,
  onCreateProject,
  onDeleteProject,
  onProjectRenamed,
  chatOpen,
  surfaceLabel,
  onBackToChat,
  onNewChat,
  onOpenMenu,
  busy,
  panelTab,
  onPanelTabChange,
  navItems,
}: MobileStudioTopBarProps) {
  const [navOpen, setNavOpen] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);

  // The hamburger panel is a real drop-down: it closes on an outside
  // pointer-down and on Escape, like the header's other popovers.
  useEffect(() => {
    if (!navOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setNavOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [navOpen]);

  return (
    <header
      ref={headerRef}
      // One-header architecture (Larry, 2026-12-10): this bar renders
      // only while a tool surface is open. While chat is open the
      // LiTTMobileSheet owns the single phone header (project picker,
      // Back to Studio, New Chat, one menu). The former FR-062
      // z-[10022] overlay stacked this bar over the sheet, producing
      // duplicated New Chat/menu buttons and clipping the chat card
      // heading behind the project selector — removed at the root.
      className="relative flex h-[var(--studio-header-h)] shrink-0 items-center gap-1 border-b px-2"
      style={BAR_STYLE}
      data-testid="mobile-studio-topbar"
    >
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

      {/* Chat / Jobs segmented toggle, inside the one slim row
          (phone top-bar slimming, Larry 2026-12-18): same control
          the chat panel's own bar carried, moved up so the phone
          stops stacking it as a second full row. Renders only in
          the slim-row arrangement (panelTab provided). */}
      {chatOpen && panelTab && onPanelTabChange && (
        <div
          className="flex shrink-0 items-center gap-0.5 rounded-full border p-0.5"
          style={{ borderColor: "var(--studio-border)" }}
          role="tablist"
          aria-label="Chat panel tabs"
        >
          {(["chat", "jobs"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={panelTab === t}
              data-testid={`mobile-panel-tab-${t}`}
              className="rounded-full px-2.5 py-1 text-[11px] font-semibold"
              style={
                panelTab === t
                  ? { backgroundColor: BOARD_ACCENT_VIOLET, color: "#FFFFFF" }
                  : { color: "var(--text-muted)" }
              }
              onClick={() => onPanelTabChange(t)}
            >
              {t === "chat" ? "Chat" : "Jobs"}
            </button>
          ))}
        </div>
      )}

      {chatOpen && onNewChat && (
        <button
          type="button"
          onClick={onNewChat}
          disabled={busy}
          className="flex min-h-11 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-bold transition active:scale-95 disabled:opacity-40"
          style={{
            borderColor: "color-mix(in srgb, var(--litt-primary) 40%, transparent)",
            color: "var(--litt-primary)",
            backgroundColor: "color-mix(in srgb, var(--litt-primary) 8%, transparent)",
          }}
          aria-label="New chat"
          title="Start a new chat"
          data-testid="mobile-new-chat"
        >
          <Plus size={14} className="pointer-events-none" aria-hidden />
          <span className="pointer-events-none">New Chat</span>
        </button>
      )}

      {(onOpenMenu || navItems) && (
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
          aria-haspopup={navItems ? "menu" : undefined}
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

      {/* Hamburger drop-down (phone top-bar slimming, Larry
          2026-12-18): the site destinations that used to stack as
          the app bar's own scrollable row live here now, as a real
          panel — the Board contract's drop-down requirement. The
          Board entry keeps the menu's previous job (pull the board
          sheet up) reachable from the same button. */}
      {navItems && navOpen && (
        <div
          role="menu"
          aria-label="Site menu"
          data-testid="mobile-studio-nav-menu"
          className="absolute inset-x-2 top-full z-50 mt-1 overflow-hidden rounded-xl border shadow-2xl"
          style={{
            backgroundColor: "var(--studio-surface)",
            borderColor: "var(--studio-border)",
          }}
        >
          {navItems.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              role="menuitem"
              data-testid={`mobile-studio-nav-item-${item.label.toLowerCase()}`}
              className="flex min-h-11 items-center px-3 text-[13px] font-bold transition hover:bg-black/5"
              style={{ color: "var(--text-primary)" }}
              onClick={() => setNavOpen(false)}
            >
              {item.label}
            </Link>
          ))}
          {onOpenMenu && (
            <>
              <div
                className="h-px"
                style={{ backgroundColor: "var(--studio-border)" }}
                aria-hidden
              />
              <button
                type="button"
                role="menuitem"
                data-testid="mobile-studio-nav-board"
                className="flex min-h-11 w-full items-center px-3 text-left text-[13px] font-bold transition hover:bg-black/5"
                style={{ color: "var(--litt-primary)" }}
                onClick={() => {
                  setNavOpen(false);
                  onOpenMenu();
                }}
              >
                Board
              </button>
            </>
          )}
        </div>
      )}
    </header>
  );
}
