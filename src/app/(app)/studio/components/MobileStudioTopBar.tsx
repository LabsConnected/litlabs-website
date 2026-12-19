"use client";

/**
 * MobileStudioTopBar — the slim phone top bar (mobile layout card,
 * 2026-11-19).
 *
 * Chat is the home surface: project picker on the left, the one
 * New Chat and one menu button on the right — no rows of icons, and
 * (Amendment 2, Larry 2026-12-18) no Chat / Jobs row in the chat
 * panel: Chat / Jobs switching lives in the hamburger drop-down.
 * (Amendment 4: New Chat stays in this row for now; its move to the
 * utility bar above the composer is a separate queued package.)
 * When a tool surface is open instead of chat, the bar leads with
 * a prominent Back to chat.
 *
 * Rendered only below the lg breakpoint (the mobile viewport tier is
 * <1024px); the desktop CommandStudioHeader takes over at lg and up.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronLeft, Menu, Plus } from "lucide-react";
import { BrandLogo } from "@/components/branding/BrandLogo";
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
   * Site destinations for the hamburger drop-down (phone top-bar
   * slimming, Larry 2026-12-18): when provided, the menu button opens
   * a real drop-down panel listing these links instead of firing
   * onOpenMenu directly. onOpenMenu, when also provided, stays
   * reachable as the panel's "Board" entry, so the board sheet keeps
   * its menu path up. The drop-down leads with the Chat entry above
   * these links; New Chat stays in the row and Clear is not in this
   * menu (Amendment 4).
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
      {/* Compact full logo (Larry, 2026-12-18 18:03): the top-bar
          slimming hid the AppShell brand mark below md on Studio
          routes — it had rendered as a clipped sliver stacked over
          this row — and the slim row itself carried no logo, so
          phone Studio lost the mark entirely. Larry's standing
          ruling is the logo lives at the top of Studio, so the row
          now carries it: the wide Tech-Nature artwork via BrandLogo's
          full variant, scaled to the row height (size 20 → a ~72×24
          image on its white chip, object-contain — the whole logo,
          never cropped or clipped), at the row's left like the
          desktop header. One slim row still: the picker flexes and
          truncates, New Chat and the hamburger keep their places. */}
      <BrandLogo variant="full" size={20} href="/studio" />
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

      {/* The one New Chat, in the row (original #1314 shape, kept
          by Amendment 4, Larry 2026-12-18): what came OUT of the
          phone layout is the Chat / Jobs / New Chat row the chat
          panel used to carry — the toggle half of it moved into
          the hamburger drop-down below as Chat / Jobs entries
          (Amendment 2). This row is picker + New Chat + hamburger. */}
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
          sheet up) reachable from the same button. Amendment 2
          (Larry, 2026-12-18) led the panel with Chat / Jobs
          entries; the Jobs entry was the interim route to the Jobs
          view, and Larry's later 2026-12-18 ruling retired it —
          Jobs is its own Board window now, not a hamburger entry —
          so the panel leads with Chat alone. Amendment 4: New Chat
          is NOT in this menu — it stays in the row — and neither
          is Clear. */}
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
          {chatOpen && panelTab && onPanelTabChange && (
            <>
              {/* Chat only (Larry, 2026-12-18): the Jobs entry that
                  Amendment 2 put in this menu was the interim route
                  to the Jobs view — Jobs is now its own Board
                  window, summoned from the Board, "not in
                  hamburger". The Chat entry stays: it returns the
                  chat panel to its Chat tab. The panelTab state
                  itself is untouched (the Board and the desktop
                  chat column still drive it). */}
              {(["chat"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="menuitem"
                  aria-selected={panelTab === t}
                  data-testid={`mobile-studio-nav-tab-${t}`}
                  className="flex min-h-11 w-full items-center px-3 text-left text-[13px] font-bold transition hover:bg-black/5"
                  style={{
                    color: panelTab === t ? BOARD_ACCENT_VIOLET : "var(--text-primary)",
                  }}
                  onClick={() => {
                    setNavOpen(false);
                    onPanelTabChange(t);
                  }}
                >
                  Chat
                </button>
              ))}
            </>
          )}
          {chatOpen && panelTab && onPanelTabChange && (
            <div
              className="h-px"
              style={{ backgroundColor: "var(--studio-border)" }}
              aria-hidden
            />
          )}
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
