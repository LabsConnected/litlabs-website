"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  LayoutGrid,
  Shapes,
  FolderOpen,
  Bot,
  MoreHorizontal,
  MessageSquare,
  Eye,
  Puzzle,
  Network,
  Terminal,
  X,
  Settings as SettingsIcon,
  Plug,
  Inbox,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { useWallet } from "@/context/WalletContext";
import { getWalletDisplay } from "@/lib/wallet-display";
import { BrandLogo } from "@/components/branding/BrandLogo";
import type {
  StudioDestination,
  MoreMode,
} from "../lib/studio-destinations";

interface NavItem {
  id: StudioDestination;
  label: string;
  icon: typeof LayoutGrid;
}

const NAV_ITEMS: NavItem[] = [
  { id: "studio", label: "Studio", icon: LayoutGrid },
  { id: "create", label: "Create", icon: Shapes },
  { id: "assets", label: "Assets", icon: FolderOpen },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "missions", label: "Missions", icon: Network },
  { id: "more", label: "More", icon: MoreHorizontal },
];

const MORE_MODES: { id: MoreMode; label: string; icon: typeof Puzzle; group: string }[] = [
  { id: "leads", label: "Leads", icon: Inbox, group: "Business" },
  { id: "plugins", label: "Plugins", icon: Puzzle, group: "Extensions" },
  { id: "clibridge", label: "CLI Bridge", icon: Terminal, group: "Developer" },
];

/**
 * CommandStudioNav — clean icon rail (56px wide), labels only when expanded.
 *
 * Compact vertical icon rail with calm purple active coloring (no
 * indicator bar), soft purple hover treatment, and a plan/usage footer
 * pill. The "More" destination opens a drawer of secondary tools.
 */
export default function CommandStudioNav({
  active,
  onSelect,
  onSelectMoreMode,
}: {
  active: StudioDestination;
  onSelect: (dest: StudioDestination) => void;
  onSelectMoreMode?: (mode: MoreMode) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // Rail state persists after reload (prototype port slice 1).
  // Desktop only: hidden below 1024px (Tailwind `lg`), where the
  // mobile top bar's drawer closes/reopens instead of collapsing to
  // a rail — matching the `boardNarrow`/`viewportTier` cutoff used
  // throughout CommandStudio.tsx, so the rail and the mobile chrome
  // never both show at the same width.
  useEffect(() => {
    try { setExpanded(window.localStorage.getItem("litt-studio-nav-expanded") === "1"); } catch {}
  }, []);
  useEffect(() => {
    try { window.localStorage.setItem("litt-studio-nav-expanded", expanded ? "1" : "0"); } catch {}
  }, [expanded]);
  // FR-054: render through the one shared wallet formatter — the raw
  // numeric balance alone flashed "0" before /api/wallet resolved and
  // never showed the billing-exempt "DEV ∞" the other surfaces show.
  const walletDisplay = getWalletDisplay(useWallet());

  return (
    <>
      <nav
        aria-label="Studio navigation"
        data-expanded={expanded || undefined}
        className={`hidden lg:flex h-full min-h-0 shrink-0 flex-col gap-1 border-r py-2 transition-[width] duration-200 ${expanded ? "items-stretch px-2" : "items-center"}`}
        style={{
          width: expanded ? "var(--studio-nav-w-expanded)" : "var(--studio-nav-w)",
          backgroundColor: "var(--studio-surface)",
          borderRight: "1px solid var(--studio-border)",
        }}
      >
        {/* Brand mark — once, top-left, above the divider. Clerk's
            UserButton was removed from here; account access lives in
            the unified AppShell sidebar (Wallet, Settings, Profile). */}
        <BrandLogo href="/studio" size={28} showText={false} className="mb-1 shrink-0" />

        {/* Divider between logo and nav items */}
        <div
          className="mb-1 h-px w-7 shrink-0"
          style={{ backgroundColor: "var(--studio-border-strong)" }}
          aria-hidden
        />

        {/* Scroll region: on a short viewport the fixed-height items
            below can exceed the rail's box height. Everything stays
            reachable by scrolling this region alone — the collapse
            button and wallet footer stay pinned outside it — with the
            scrollbar itself hidden cross-browser.
            overflow-x-visible is required, not cosmetic: per the CSS
            overflow spec, setting only overflow-y to a non-visible
            value makes the browser compute overflow-x as "auto" too
            (confirmed live on a real deploy — jsdom doesn't model this
            at all), which silently clips every item's hover tooltip
            (position: absolute; left-full) the instant it's added. */}
        <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto overflow-x-visible [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isMore = item.id === "more";
            const isActive = isMore ? (active === "more" || moreOpen) : active === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (isMore) {
                    setMoreOpen((v) => !v);
                    // Don't change destination until a sub-mode is picked
                    return;
                  }
                  onSelect(item.id);
                }}
                className={`group relative flex h-10 shrink-0 items-center rounded-xl text-[14px] font-bold transition-all hover:bg-black/5 ${expanded ? "w-full justify-start gap-3 px-3" : "w-10 justify-center"}`}
                style={{
                  color: isActive ? "var(--litt-primary)" : "var(--text-muted)",
                  backgroundColor: isActive ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
                  boxShadow: isActive ? "var(--studio-glow-purple)" : "none",
                }}
                title={item.label}
                aria-label={item.label}
                aria-current={isActive ? "page" : undefined}
              >
                {/* No left-edge active indicator bar (Larry, 2026-11-13:
                    no highlighted bar over anything — the page opens
                    clean). Active state is carried by the accent color,
                    background tint, and aria-current, same as the mobile
                    bottom nav. */}
                <Icon
                  size={17}
                  strokeWidth={isActive ? 2.2 : 1.7}
                  className="pointer-events-none transition-all duration-200 group-hover:scale-110"
                />
                {expanded && <span className="pointer-events-none">{item.label}</span>}
                {!expanded && (<span
                  className="pointer-events-none absolute left-full ml-2 whitespace-nowrap rounded-lg border px-2 py-1 text-[12px] font-bold opacity-0 transition-opacity duration-200 group-hover:opacity-100 z-50"
                  style={{
                    backgroundColor: "var(--studio-elevated)",
                    borderColor: "var(--studio-border-strong)",
                    color: "var(--text-primary)",
                  }}
                >
                  {item.label}
                </span>)}
              </button>
            );
          })}
        </div>

        <button type="button" data-testid="studio-nav-collapse" aria-label={expanded ? "Collapse navigation" : "Expand navigation"} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className={`flex h-10 shrink-0 items-center rounded-xl text-[14px] font-bold transition-all hover:bg-black/5 ${expanded ? "w-full justify-start gap-3 px-3" : "w-10 justify-center"}`} style={{ color: "var(--text-muted)" }}>
          {expanded ? <PanelLeftClose size={17} aria-hidden /> : <PanelLeftOpen size={17} aria-hidden />}
          {expanded && <span>Collapse</span>}
        </button>

        {/* LiTTBits balance footer — shows AI credits count */}
        <Link
          href="/wallet"
          className="group relative flex h-9 w-9 items-center justify-center rounded-xl transition-all hover:bg-black/5 lg:h-8 lg:w-8"
          style={{ color: "var(--text-muted)" }}
          title={
            walletDisplay.kind === "value"
              ? `LiTTBits: ${walletDisplay.text}`
              : walletDisplay.kind === "error"
                ? "LiTTBits: unavailable"
                : "LiTTBits"
          }
          aria-label="View wallet"
        >
          <div className="flex flex-col items-center pointer-events-none">
            <span
              className="text-[11px] font-black leading-none"
              style={{ color: "var(--litt-primary)" }}
            >
              {walletDisplay.kind === "value"
                ? walletDisplay.compact
                : walletDisplay.kind === "error"
                  ? "--"
                  : "…"}
            </span>
            <span
              className="text-[7px] font-bold leading-none mt-0.5 uppercase tracking-wider"
              style={{ color: "var(--text-muted)" }}
            >
              LiTTBits
            </span>
          </div>
          <span
            className="pointer-events-none absolute left-full ml-2 whitespace-nowrap rounded-lg border px-2 py-1 text-[12px] font-bold opacity-0 transition-opacity duration-200 group-hover:opacity-100 z-50"
            style={{
              backgroundColor: "var(--studio-elevated)",
              borderColor: "var(--studio-border-strong)",
              color: "var(--text-primary)",
            }}
          >
            {walletDisplay.kind === "value"
              ? `${walletDisplay.text} LiTTBits`
              : walletDisplay.kind === "error"
                ? "Credit balance unavailable"
                : "Loading…"}
          </span>
        </Link>
      </nav>

      {/* More drawer — slides out from nav */}
      {moreOpen && (
        <div
          className="fixed z-50 hidden h-full w-56 flex-col border-r md:flex"
          style={{
            left: expanded ? "var(--studio-nav-w-expanded)" : "var(--studio-nav-w)",
            top: "var(--studio-header-h)",
            height: "calc(100dvh - var(--studio-header-h))",
            backgroundColor: "var(--studio-elevated)",
            borderRight: "1px solid var(--studio-border-strong)",
            boxShadow: "8px 0 32px rgba(14,60,26,0.18)",
            backdropFilter: "blur(12px)",
          }}
        >
          <div
            className="flex h-10 items-center justify-between px-3"
            style={{ borderBottom: "1px solid var(--studio-border)" }}
          >
            <span className="text-[11px] font-black tracking-[0.1em]" style={{ color: "var(--text-secondary)" }}>
              More tools
            </span>
            <button
              type="button"
              onClick={() => setMoreOpen(false)}
              className="grid h-7 w-7 place-items-center rounded-lg transition hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Close more tools"
            >
              <X size={14} className="pointer-events-none" />
            </button>
          </div>
          <div className="flex flex-col gap-0.5 p-2">
            {MORE_MODES.map((m) => {
              const Icon = m.icon;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    onSelectMoreMode?.(m.id);
                    setMoreOpen(false);
                  }}
                  className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-all hover:bg-black/5"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <Icon size={16} strokeWidth={1.7} className="pointer-events-none shrink-0" />
                  <span className="text-xs font-bold">{m.label}</span>
                </button>
              );
            })}

            {/* System links */}
            <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border)" }} />
            <a href="/settings" className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-all hover:bg-black/5" style={{ color: "var(--text-secondary)" }}>
              <SettingsIcon size={16} strokeWidth={1.7} className="pointer-events-none shrink-0" />
              <span className="text-xs font-bold">Settings</span>
            </a>
            <a href="/settings/connections" className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-all hover:bg-black/5" style={{ color: "var(--text-secondary)" }}>
              <Plug size={16} strokeWidth={1.7} className="pointer-events-none shrink-0" />
              <span className="text-xs font-bold">Connections</span>
            </a>
          </div>
        </div>
      )}
    </>
  );
}

export type MobileStudioSurface = "chat" | "preview" | "files" | "activity" | "more";

/* ── Mobile bottom tab bar — work surfaces, not app destinations ── */
export function MobileCommandNav({
  active,
  onSelect,
  surface,
  onSelectSurface,
}: {
  active: StudioDestination;
  onSelect: (dest: StudioDestination) => void;
  /** When provided, mobile is the shared work surface dock. */
  surface?: MobileStudioSurface | null;
  onSelectSurface?: (surface: MobileStudioSurface) => void;
}) {
  // Phone bottom navigation (Studio Finish Spec, Larry 2026-11-14 —
  // supersedes the 2026-11-13 removal): exactly Chat · Static View ·
  // Files · More. (The surface id stays "preview"; its name is
  // "Static View" — Larry, 2026-11-18.) Activity lives inside More
  // (the Tools sheet) and in its own board panel; Settings lives
  // inside More too. Every target is at least 44×44 CSS px.
  const surfaceItems: { id: MobileStudioSurface; label: string; icon: typeof MessageSquare }[] = [
    { id: "chat", label: "Chat", icon: MessageSquare },
    { id: "preview", label: "Static View", icon: Eye },
    { id: "files", label: "Files", icon: FolderOpen },
    { id: "more", label: "More", icon: MoreHorizontal },
  ];

  return (
    <nav
      aria-label="Studio navigation"
      className="flex md:hidden shrink-0 items-stretch border-t"
      style={{
        height: "calc(var(--studio-mobile-bottom-h) + env(safe-area-inset-bottom))",
        paddingBottom: "env(safe-area-inset-bottom)",
        // Theme-bound surface (charcoal in dark, light in light) — a
        // hard-coded white bar stayed white over the dark Studio.
        backgroundColor: "color-mix(in srgb, var(--studio-surface) 92%, transparent)",
        borderTop: "1px solid var(--studio-border)",
        backdropFilter: "blur(20px)",
        WebkitBackdropFilter: "blur(20px)",
      }}
    >
      {onSelectSurface ? surfaceItems.map((item) => {
        const Icon = item.icon;
        const isActive = surface === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectSurface(item.id)}
            className="relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-1 transition-colors"
            style={{ color: isActive ? "var(--color-accent)" : "var(--text-muted)" }}
            aria-label={item.label}
            aria-current={isActive ? "page" : undefined}
          >
            {/* No active-tab highlight bar (Larry, 2026-11-13: the page must open clean — no bar over any nav button). Active state is carried by the accent color + aria-current. */}
            <Icon size={20} strokeWidth={isActive ? 2.3 : 1.8} className="pointer-events-none" />
            <span className="text-[11px] font-bold">{item.label}</span>
          </button>
        );
      }) : (
        <>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = active === item.id;
            return (
              <button key={item.id} type="button" onClick={() => onSelect(item.id)} className="relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-1 transition-colors" style={{ color: isActive ? "var(--color-accent)" : "var(--text-muted)" }} aria-label={item.label} aria-current={isActive ? "page" : undefined}>
                {/* No active-tab highlight bar (Larry, 2026-11-13: the page must open clean — no bar over any nav button). Active state is carried by the accent color + aria-current. */}
                <Icon size={20} strokeWidth={isActive ? 2.3 : 1.8} className="pointer-events-none" />
                <span className="text-[11px] font-bold">{item.label}</span>
              </button>
            );
          })}
        </>
      )}
    </nav>
  );
}
