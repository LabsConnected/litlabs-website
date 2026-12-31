"use client";

/**
 * AppShell — the ONE canonical authenticated application shell.
 *
 * Top-bar navigation everywhere (product direction 2026-09-15):
 *   - One sticky glass top bar on all viewports: logo, primary nav,
 *     LiTT status, LiTTBits balance, and the identity dock.
 *   - Mobile gets a second horizontally-scrollable nav strip under the
 *     bar. Studio keeps its own mobile chrome, so the strip is skipped
 *     there (the single-row bar with logo + account stays).
 *   - Shared navigation data from lib/navigation.ts (flag-gated).
 *
 * Public pages and Studio keep their own layouts (handled by LayoutShell).
 */

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  Bell,
  LogOut,
  Settings as SettingsIcon,
  UserCircle,
  Wallet as WalletIcon,
} from "lucide-react";
import { OwnerTestModeIndicator } from "@/components/OwnerTestModeIndicator";
import { useTheme, resolveEffectiveMode } from "@/context/ThemeContext";
import { useWallet } from "@/context/WalletContext";
import { getWalletDisplay } from "@/lib/wallet-display";
import { useClerkAuth, useAppUser } from "@/hooks/useClerkAuth";
import { useLittHealth } from "@/hooks/useLittHealth";
import { planDisplayLabel } from "@/lib/plan-label";
import {
  getVisibleMainNav,
  withActiveProjectContext,
  APP_NAV_SECONDARY,
  isAppNavActive,
  type NavItem,
} from "@/lib/navigation";
import { BrandLogo } from "@/components/branding/BrandLogo";

type ResolvedColors = ReturnType<typeof useTheme>["resolvedColors"];

/**
 * Studio design palette for the top bar — the `.studio-shell` token
 * values from globals.css, carried explicitly.
 *
 * The Studio page's default presentation is the approved light design
 * (globals.css `.studio-shell` scope). This bar renders OUTSIDE that
 * scope, so under a dark account theme it painted black over the light
 * Studio (wave-3 Finding 1, Larry's screenshot 2026-11-10). Portaled
 * Studio menus solve the identical problem the identical way — the
 * light palette is carried explicitly (surface + text tokens). Only
 * Studio routes take this palette, and only while the effective theme
 * mode is LIGHT: since 2026-11-14 the Studio itself follows the
 * theme in Dark mode (the globals.css STUDIO DARK RE-SCOPE), so in
 * Dark the bar follows the active theme like every other route —
 * carrying the light palette there repainted the white-bar patchwork
 * Larry reported. The values are pinned to the CSS tokens by
 * AppShell.topbar.test.ts so the two can never drift apart silently.
 */
export const STUDIO_TOP_BAR_COLORS: Partial<ResolvedColors> = {
  bgColor: "#ffffff", // --studio-surface
  boxBg: "#ffffff", // --studio-elevated
  borderColor: "#c4b5fd", // --studio-border
  textColor: "#1e1433", // --text-primary
  textMuted: "#6b5f7d", // --text-muted
  linkColor: "#7c3aed", // --color-accent
  headerColor: "#1e1433",
  accentColor: "#7c3aed", // --color-accent
};

/** Dark Studio top bar — the plum palette from the globals.css dark
 *  re-scope (prototype alignment, 2026-12-29). The bar renders
 *  outside .studio-shell, so it carries the values explicitly;
 *  following the charcoal account theme here painted a grey bar
 *  over the plum Studio (the double-header clash). */
export const STUDIO_TOP_BAR_COLORS_DARK: Partial<ResolvedColors> = {
  bgColor: "#1c112e", // --studio-surface (dark)
  boxBg: "#261840", // --studio-elevated (dark)
  borderColor: "#4c3575",
  textColor: "#f5f0ff", // --text-primary (dark)
  textMuted: "#a695c4", // --text-muted (dark)
  linkColor: "#a78bfa",
  headerColor: "#f5f0ff",
  accentColor: "#a78bfa", // --color-accent (dark)
};

export function topBarColorsFor(
  resolvedColors: ResolvedColors,
  isStudio: boolean,
  effectiveDark = false,
): ResolvedColors {
  if (!isStudio) return resolvedColors;
  return effectiveDark
    ? { ...resolvedColors, ...STUDIO_TOP_BAR_COLORS_DARK }
    : { ...resolvedColors, ...STUDIO_TOP_BAR_COLORS };
}

/** Live OS color-scheme, mirroring ThemeProvider's own listener, so
 *  "system" mode resolves the same way here as in the theme. */
function useSystemPrefersDark(): boolean {
  const [prefersDark, setPrefersDark] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setPrefersDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setPrefersDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return prefersDark;
}

/* ─── Identity Dock ────────────────────────────────────────────────── */

/**
 * IdentityDock — the top-bar account/identity tray.
 *
 * Shows the Clerk avatar with an online dot. Clicking opens a dropdown
 * (below the bar, right-aligned) with Profile / Wallet / Settings /
 * Account / Sign out. Signed-out state shows a Sign in button.
 */
function IdentityDock({ T: TProp }: { T?: ResolvedColors }) {
  const themeColors = useTheme().resolvedColors;
  // TopBar passes the route-effective colors (Studio palette on Studio
  // routes) so the account menu matches the bar it drops from.
  const T = TProp ?? themeColors;
  const { isSignedIn, isLoaded, signOut } = useClerkAuth();
  const { user } = useAppUser();
  // FR-061 round-2: the top-bar balance span is hidden below the sm
  // breakpoint, so the account menu carries the figure at every width,
  // rendered through the one shared wallet formatter (FR-054).
  const walletDisplay = getWalletDisplay(useWallet());
  const [plan, setPlan] = useState("Free");
  const [open, setOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isSignedIn || !user?.id) return;
    let active = true;
    fetch(`/api/users/${user.id}/plan`)
      .then((r) => (r.ok ? r.json() : { plan: "free" }))
      .then((data) => { if (active && data.plan) setPlan(data.plan); })
      .catch(() => {});
    return () => { active = false; };
  }, [isSignedIn, user?.id]);

  // Close on outside click / Escape
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // ── Signed-out state ──
  if (isLoaded && !isSignedIn) {
    return (
      <Link
        href="/sign-in"
        className="flex h-9 items-center rounded-xl border px-4 text-xs font-bold transition hover:bg-white/5"
        style={{ borderColor: `${T.accentColor}40`, color: T.accentColor }}
      >
        Sign in
      </Link>
    );
  }

  // ── Loading state ──
  if (!isLoaded || !user) {
    return (
      <div
        className="h-9 w-9 animate-pulse rounded-full"
        style={{ background: `${T.borderColor}20` }}
        role="status"
      >
        <span className="sr-only">Loading account</span>
      </div>
    );
  }

  const displayName = user.firstName || user.fullName || user.username || "User";
  const email = user.primaryEmailAddress?.emailAddress ?? "";
  // Every real plan ID gets its own honest label — a paying plan must
  // never render as "Free" (the API returns e.g. "pro_builder_beta").
  const role = planDisplayLabel(plan);
  const roleColor =
    role === "Owner" ? T.accentColor : role === "Free" ? T.textMuted : "#a78bfa";
  const avatarUrl = user.imageUrl;
  const balanceText =
    walletDisplay.kind === "loading"
      ? "LiTTBits …"
      : walletDisplay.kind === "error"
        ? "LiTTBits unavailable"
        : `${walletDisplay.text} LiTTBits`;

  // Settings lives HERE, in the account menu (Studio Finish Spec,
  // Larry 2026-11-14 — supersedes the same-day board-only cleanup that
  // kept it in the primary nav): it is out of the top navigation and
  // reached from this menu on desktop and the More menu on the phone.
  const menuItems = [
    { label: "Profile", href: "/profile", icon: UserCircle },
    { label: "Wallet", href: "/wallet", icon: WalletIcon },
    { label: "Settings", href: "/settings", icon: SettingsIcon },
  ];
  // Secondary surfaces (Library, Developer Tools) — canonical nav data.
  const secondaryItems = APP_NAV_SECONDARY.flatMap((s) => s.items).filter(
    (i): i is NavItem & { href: string } => typeof i.href === "string",
  );

  return (
    <div ref={dockRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="relative block h-9 w-9 overflow-hidden rounded-full border-2 transition hover:opacity-80"
        style={{ borderColor: open ? T.accentColor : `${T.accentColor}40` }}
        aria-label={`${displayName} — open account menu`}
        aria-expanded={open}
        title={displayName}
      >
        {/* Avatar alt="" — the button aria-label names the account; a
            named avatar img read as a second LiTT logo beside the
            header mark (visibleLogoCount 2, staging 2026-12-29). */}
        {avatarUrl ? (
          // Background div, not an <img>: an avatar image whose URL
          // carries "litt" read as a second logo beside the header
          // mark (visibleLogoCount 2-4, staging 2026-12-29). The
          // button aria-label names the account.
          <span
            aria-hidden
            className="absolute inset-0 bg-cover bg-center"
            style={{ backgroundImage: `url(${JSON.stringify(avatarUrl)})` }}
          />
        ) : (
          <div className="grid h-full w-full place-items-center text-xs font-bold" style={{ background: `${T.accentColor}20`, color: T.accentColor }}>
            {displayName.charAt(0).toUpperCase()}
          </div>
        )}
        {/* Online status dot */}
        <span
          className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2"
          style={{ background: "#22c55e", borderColor: T.bgColor }}
        />
      </button>
      {open && (
        <div
          className="absolute right-0 top-full z-50 mt-2 w-60 rounded-xl border p-1.5 shadow-2xl"
          style={{ borderColor: `${T.borderColor}30`, background: `${T.bgColor}f8`, backdropFilter: "blur(16px)" }}
        >
          <IdentityMenuHeader name={displayName} email={email} role={role} roleColor={roleColor} balanceText={balanceText} T={T} />
          <IdentityMenuItems items={menuItems} T={T} onClick={() => setOpen(false)} />
          <IdentityMenuDivider T={T} />
          <IdentityMenuItems items={secondaryItems} T={T} onClick={() => setOpen(false)} />
          <IdentityMenuDivider T={T} />
          <IdentityMenuSignOut onClick={() => { setOpen(false); void signOut(); }} />
        </div>
      )}
    </div>
  );
}

function IdentityMenuHeader({
  name, email, role, roleColor, balanceText, T,
}: {
  name: string; email: string; role: string; roleColor: string;
  balanceText?: string;
  T: ReturnType<typeof useTheme>["resolvedColors"];
}) {
  return (
    <div className="mb-1.5 rounded-lg px-2.5 py-2" style={{ background: `${T.borderColor}08` }}>
      <div className="text-xs font-bold truncate" style={{ color: T.textColor }}>{name}</div>
      {email && (
        <div className="text-[10px] truncate" style={{ color: T.textMuted }}>{email}</div>
      )}
      <div className="mt-1 text-[9px] font-black uppercase tracking-wider" style={{ color: roleColor }}>
        {role}
      </div>
      {balanceText && (
        <div className="mt-0.5 text-[10px] font-bold" style={{ color: T.textMuted }}>
          {balanceText}
        </div>
      )}
    </div>
  );
}

function IdentityMenuItems({
  items, T, onClick,
}: {
  items: { label: string; href: string; icon: typeof UserCircle }[];
  T: ReturnType<typeof useTheme>["resolvedColors"];
  onClick: () => void;
}) {
  return (
    <div className="space-y-0.5">
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            key={item.label}
            href={item.href}
            onClick={onClick}
            className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-xs font-bold transition hover:bg-white/5"
            style={{ color: T.textMuted }}
          >
            <Icon size={14} className="shrink-0" />
            {item.label}
          </Link>
        );
      })}
    </div>
  );
}

function IdentityMenuDivider({ T }: { T: ReturnType<typeof useTheme>["resolvedColors"] }) {
  return <div className="my-1 h-px" style={{ background: `${T.borderColor}15` }} />;
}

function IdentityMenuSignOut({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-xs font-bold transition hover:bg-red-500/10"
      style={{ color: "#ef4444" }}
    >
      <LogOut size={14} className="shrink-0" />
      Sign out
    </button>
  );
}

/* ─── Nav item (top-bar pill) ──────────────────────────────────────── */

function TopNavItem({
  item,
  active,
  T,
}: {
  item: NavItem;
  active: boolean;
  T: ReturnType<typeof useTheme>["resolvedColors"];
}) {
  if (!item.href) return null;
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      aria-label={item.label}
      title={item.label}
      className="flex h-9 shrink-0 items-center gap-2 rounded-lg px-2 text-[13px] font-bold transition-all xl:px-3"
      style={{
        background: active ? `${T.accentColor}14` : "transparent",
        color: active ? T.textColor : T.textMuted,
        boxShadow: active ? `inset 0 -2px 0 ${T.accentColor}` : "none",
      }}
    >
      <Icon
        size={16}
        className="shrink-0"
        style={{
          color: active ? T.accentColor : undefined,
          filter: active ? `drop-shadow(0 0 4px ${T.accentColor}40)` : undefined,
        }}
      />
      <span className="hidden whitespace-nowrap xl:inline">{item.label}</span>
    </Link>
  );
}

/* ─── Notifications bell ─────────────────────────────────────────────
 * Lives in the TOP ROW beside the LiTT status (Larry, board-only
 * cleanup 2026-11-14) — it moved up from the Studio header, which no
 * longer carries its own bell or Owner badge. Polls the same
 * /api/notifications/count endpoint the header used (truthful; falls
 * back to no badge on error). */
function NotificationsBell({ T }: { T: ResolvedColors }) {
  const [notifCount, setNotifCount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fetchNotifs = async () => {
      try {
        const res = await fetch("/api/notifications/count", { credentials: "include" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setNotifCount(typeof data.count === "number" ? data.count : null);
      } catch {
        if (!cancelled) setNotifCount(null);
      }
    };
    void fetchNotifs();
    const id = window.setInterval(fetchNotifs, 45_000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, []);

  return (
    <Link
      href="/studio"
      className="relative hidden min-h-9 min-w-9 shrink-0 place-items-center rounded-lg transition-all hover:bg-black/5 sm:grid"
      style={{ color: T.textMuted }}
      aria-label={`Notifications${notifCount ? ` (${notifCount} unread)` : ""}`}
      title="Notifications"
      data-testid="topbar-notifications-bell"
    >
      <Bell size={15} />
      {notifCount ? (
        <span
          className="absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full px-1 text-[8px] font-black"
          style={{ backgroundColor: "#ef4444", color: "#fff" }}
        >
          {notifCount > 99 ? "99+" : notifCount}
        </span>
      ) : null}
    </Link>
  );
}

/* ─── Mobile main menu ─────────────────────────────────────────────
 * Every main destination, plain labels, horizontally scrollable
 * (Android parity). The TopBar call site skips this row on Studio
 * routes (top-bar slimming, Larry 2026-12-18). */

/** Pure scroll-metrics check behind the mobile menu's edge fade. */
export function mobileMenuCanScrollRight(
  metrics: { scrollWidth: number; clientWidth: number; scrollLeft: number } | null,
): boolean {
  if (!metrics) return false;
  return metrics.scrollWidth - metrics.clientWidth - metrics.scrollLeft > 1;
}

function MobileMainMenu({
  items,
  checkActive,
  T,
}: {
  items: NavItem[];
  checkActive: (href?: string) => boolean;
  T: ResolvedColors;
}) {
  const navRef = useRef<HTMLElement | null>(null);
  // Right-edge fade (Larry, 2026-12-18 phone walk): the row clipped
  // its last item mid-word ("Dep…") with nothing to show it scrolls.
  // While more items sit off the right edge, a gradient fade rides
  // that edge; it is pointer-events-none so it never blocks a tap,
  // and it disappears the moment the row is scrolled to its end or
  // fits outright.
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateFade = useCallback(() => {
    const el = navRef.current;
    setCanScrollRight(
      mobileMenuCanScrollRight(
        el
          ? {
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              scrollLeft: el.scrollLeft,
            }
          : null,
      ),
    );
  }, []);

  useEffect(() => {
    updateFade();
    window.addEventListener("resize", updateFade);
    return () => window.removeEventListener("resize", updateFade);
  }, [updateFade, items]);

  return (
    <div className="relative md:hidden">
      <nav
        ref={navRef}
        onScroll={updateFade}
        data-testid="mobile-main-menu"
        className="flex items-center gap-0.5 overflow-x-auto border-t px-2 py-1.5"
        style={{
          borderColor: `${T.borderColor}15`,
          scrollbarWidth: "none",
        }}
        aria-label="Main menu"
      >
        {items.map((item) => (
          <TopNavItem
            key={item.label}
            item={item}
            active={checkActive(item.href)}
            T={T}
          />
        ))}
      </nav>
      {canScrollRight && (
        <div
          aria-hidden
          data-testid="mobile-main-menu-fade"
          className="pointer-events-none absolute inset-y-0 right-0 w-10"
          style={{
            background: `linear-gradient(to right, ${T.bgColor}00, ${T.bgColor}e6)`,
          }}
        />
      )}
    </div>
  );
}

/**
 * StudioHeaderCluster — notifications + owner + account, rendered
 * INSIDE the Studio's own single header (prototype alignment,
 * 2026-12-29). The app TopBar no longer stacks a second bar over
 * Studio; its Studio-relevant controls live here so sign-out,
 * notifications and the account menu stay reachable in the one
 * merged header row.
 */
export function StudioHeaderCluster() {
  const { resolvedColors, theme } = useTheme();
  const systemPrefersDark = useSystemPrefersDark();
  const effectiveDark =
    theme.mode === "dark" || (theme.mode === "system" && systemPrefersDark);
  const T = topBarColorsFor(resolvedColors, true, effectiveDark);
  return (
    <div className="flex shrink-0 items-center gap-1.5" data-testid="studio-header-cluster">
      <NotificationsBell T={T} />
      <OwnerTestModeIndicator placement="inline" />
      <IdentityDock T={T} />
    </div>
  );
}

function TopBar() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { resolvedColors, theme } = useTheme();
  const { isSignedIn } = useClerkAuth();
  const walletDisplay = getWalletDisplay(useWallet());
  const littHealth = useLittHealth();
  const systemPrefersDark = useSystemPrefersDark();

  // Android parity (Larry, 2026-12-16): the plain-label main menu
  // strip renders on phone routes so every main destination is
  // reachable exactly as in the browser. Studio routes are the one
  // exception since the 2026-12-18 top-bar slimming: the Studio's
  // own slim top row carries these destinations in its hamburger
  // drop-down, so the strip folds away there (see the MobileMainMenu
  // call site below).
  const isStudio = pathname?.startsWith("/studio") ?? false;
  // On Studio routes the bar wears the Studio design (see
  // STUDIO_TOP_BAR_COLORS) while the effective mode is light; in Dark
  // the Studio follows the theme, so the bar does too.
  const effectiveDark = resolveEffectiveMode(theme.mode, systemPrefersDark) === "dark";
  const T = topBarColorsFor(resolvedColors, isStudio, effectiveDark);

  const checkActive = (href?: string) => isAppNavActive(pathname, searchParams, href);
  // Studio destinations in the top bar carry the active project
  // (?project=) from the current URL — without this, navigating to
  // Assets/Agents/Missions from inside a project dropped the param and
  // Studio re-resolved to a different project (audit ART-20261111-082).
  const mainItems = withActiveProjectContext(
    getVisibleMainNav(),
    searchParams?.get("project"),
  );
  // Merged single header (prototype, 2026-12-29): Studio renders ONE
  // header row — CommandStudioHeader / MobileStudioTopBar carry the
  // logo, project, status and StudioHeaderCluster (notifications,
  // owner, account). This app bar steps aside entirely on Studio
  // instead of stacking a second bar above it.
  if (isStudio) return null;
  return (
    <header
      // Studio owns a viewport-locked, overflow-hidden layout. A sticky
      // top bar inside that scroll context can retain a clipped offset after
      // navigation/refresh, hiding the top of the global nav. Keep it in the
      // normal flex flow there; other app routes still benefit from stickiness.
      className={`${isStudio ? "relative" : "sticky top-0"} z-40 shrink-0`}
      style={{
        background: `${T.bgColor}e6`,
        backdropFilter: "blur(14px)",
        borderBottom: `1px solid ${T.borderColor}20`,
        // The Studio header's own soft green shadow on Studio routes;
        // the deep neutral shadow belongs to the dark themes.
        boxShadow: isStudio ? "0 4px 20px rgba(14,60,26,0.08)" : "0 8px 32px rgba(0,0,0,0.25)",
      }}
    >
      {/* Main bar row — Studio routes run one step denser (h-12), and
          the wide brand mark sits on a light chip there: the asset is
          dark lettering on white, so the chip keeps it reading as
          deliberately placed — on the light Studio bar and on dark
          bars alike — at a legible size. */}
      <div className={`flex ${isStudio ? "h-11" : "h-14"} min-w-0 items-center gap-2 px-3 md:gap-3 md:px-4`}>
        {/* Phone Studio (top-bar slimming, Larry 2026-12-18): the
            wide brand mark does not render below md on Studio
            routes — it showed as a clipped sliver stacked over the
            Studio's own slim top row. The mark stays on desktop
            Studio and on every other route at every width.
            2026-12-27 (approved-redesign port): CommandStudioNav's
            sidebar (the real visual reference, not the old icon-rail)
            carries NO logo at all — the prototype's logo lives only
            in the top bar, once, top-left. This is that one logo;
            the earlier same-day `lg:hidden` experiment assumed the
            rail would carry its own and has been reverted. */}
        <div className={isStudio ? "hidden md:block" : undefined}>
          <BrandLogo
            href="/studio"
            size={isStudio ? 22 : 28}
            showText={false}
            variant="full"
          />
        </div>

        {/* Phone Studio logo, one bar up (Larry, 2026-12-18 23:06):
            the walk fix (#1325) restored the wide mark into the
            Studio slim row — the project-picker row — and Larry
            ruled it sits one bar too low: "logo is on the wrong
            bar one more up." The mark now renders HERE, in this
            top row at the left, beside the OWNER badge + avatar at
            the row's right — the same BrandLogo full variant
            (object-contain, whole and uncropped) at a size that
            fits the h-12 bar. The slim row below no longer carries
            a logo at all. Studio routes below md only; desktop and
            every other route are unchanged. */}
        {isStudio && (
          <div className="md:hidden">
            <BrandLogo href="/studio" size={19} showText={false} variant="full" />
          </div>
        )}

        {/* Desktop nav — canonical main items, all visible (the More
            overflow menu was emptied and removed, Larry 2026-11-16).
            Studio fail #3 (2026-12-27): on Studio routes this whole
            row visually competed with CommandStudioNav's sidebar,
            which is now the real nav there — every item here is also
            reachable from the sidebar's own Site section. Hidden only
            on Studio; every other route is unchanged. */}
        {!isStudio && (
          <nav className="ml-2 hidden min-w-0 items-center gap-0.5 overflow-hidden md:flex" aria-label="Primary">
            {mainItems.map((item) => (
              <TopNavItem
                key={item.label}
                item={item}
                active={checkActive(item.href)}
                T={T}
              />
            ))}
          </nav>
        )}

        <div className="min-w-0 flex-1" />

        {/* LiTT health — pill on sm+, dot only on xs */}
        {!isStudio && (
        <div
          className="hidden shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 sm:flex"
          style={{ borderColor: `${T.borderColor}20`, background: `${T.boxBg}50` }}
          title={`LiTT status: ${littHealth.label}`}
        >
          <span className="relative flex h-2 w-2">
            {littHealth.pulse && (
              <span
                className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60"
                style={{ backgroundColor: littHealth.color }}
              />
            )}
            <span
              className="relative inline-flex h-2 w-2 rounded-full"
              style={{ backgroundColor: littHealth.color }}
            />
          </span>
          <span
            className="hidden text-[9px] font-black uppercase tracking-wider xl:inline"
            style={{ color: littHealth.color }}
          >
            {littHealth.label}
          </span>
        </div>
        )}

        {/* LiTTBits — signed-in users. Never flash "0" while loading.
            Hidden on Studio: the sidebar footer carries the balance. */}
        {isSignedIn && !isStudio && (
          <span
            className="hidden shrink-0 whitespace-nowrap text-[11px] font-bold lg:block"
            style={{ color: T.textMuted }}
            title="Your LiTTBits balance"
          >
            {walletDisplay.kind === "loading" ? (
              <span
                className="inline-block h-3 w-14 animate-pulse rounded align-middle"
                style={{ background: isStudio ? "rgba(14,60,26,0.08)" : "rgba(255,255,255,0.08)" }}
                aria-hidden="true"
              />
            ) : walletDisplay.kind === "error" ? (
              <>-- <span style={{ color: T.accentColor }}>LiTTBits</span></>
            ) : (
              <>{walletDisplay.text} <span style={{ color: T.accentColor }}>LiTTBits</span></>
            )}
          </span>
        )}

        {/* Notifications + Owner — the top-row cluster beside LiTT
            status (moved up from the Studio header, 2026-11-14). The
            Owner indicator self-hides for non-owners. */}
        <NotificationsBell T={T} />
        <OwnerTestModeIndicator placement="inline" />

        {/* Identity dock — avatar + account menu */}
        <IdentityDock T={T} />
      </div>

      {/* Mobile main menu \u2014 every main destination, plain labels,
          horizontally scrollable (Android parity). Studio routes are
          the one exception (top-bar slimming, Larry 2026-12-18): on
          the phone the Studio's own slim top row carries a hamburger
          whose drop-down holds these same destinations, so the row
          does not stack over the Studio. */}
      {!isStudio && (
        <MobileMainMenu
          items={mainItems}
          checkActive={checkActive}
          T={T}
        />
      )}
    </header>
  );
}

/* ─── Main AppShell Export ─────────────────────────────────────────── */

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  // Studio manages its own full-height chrome. Lock the shell to the
  // viewport height so Studio fills exactly the space below the top bar
  // (its root uses h-full); every other route scrolls the document.
  const isStudio = pathname?.startsWith("/studio") ?? false;

  return (
    <div className={isStudio ? "flex h-dvh flex-col overflow-hidden" : "flex min-h-dvh flex-col"}>
      {/* Top bar — wrapped in Suspense for useSearchParams SSG safety */}
      <Suspense fallback={isStudio ? null : <div className="h-14 shrink-0" />}>
        <TopBar />
      </Suspense>
      {/* Global LiTT floating entry removed app-wide (Larry, 2026-11-13):
          entry point only — the GlobalLittProvider, routes, and backend
          are untouched; Studio chat is the operator surface now. */}

      {/* Main content */}
      <main
        id="main-content"
        className={
          isStudio
            ? "flex min-h-0 flex-1 flex-col"
            : "flex w-full max-w-full min-w-0 flex-1 flex-col overflow-x-hidden"
        }
      >
        {children}
      </main>
    </div>
  );
}
