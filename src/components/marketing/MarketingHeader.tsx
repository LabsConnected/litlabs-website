"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Briefcase,
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  LayoutDashboard,
  LogIn,
  Menu,
  MessageSquare,
  Terminal,
  UserPlus,
  X,
  type LucideIcon,
} from "lucide-react";
import { track, type FunnelEvent } from "@/lib/analytics";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { BrandLogo } from "@/components/branding/BrandLogo";
import { NavAuth, UsageBadge } from "@/components/ClerkAuth";

type MarketingNavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
  /** Analytics event fired on click (with the render source), if any. */
  trackEvent?: FunnelEvent;
};

// Homepage nav: AI Chat · CLI · Business Services · Pricing · Docs.
// Studio is deliberately NOT a nav item (Larry, 2026-12-11): the
// header already carries the one Studio door — "Open Studio" when
// signed in, "Start free" when signed out — so a Studio row in the
// menu (and desktop nav) only repeated it. Labels and order are
// pinned by MarketingHeader.test.tsx.
const NAV_ITEMS: MarketingNavItem[] = [
  { label: "AI Chat", href: "/chat", icon: MessageSquare },
  { label: "CLI", href: "/cli", icon: Terminal },
  { label: "Business Services", href: "/#business-services", icon: Briefcase },
  {
    label: "Pricing",
    href: "/pricing",
    icon: CircleDollarSign,
    trackEvent: "pricing_link_click",
  },
  { label: "Docs", href: "/docs", icon: BookOpen },
];

export default function MarketingHeader() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [productsOpen, setProductsOpen] = useState(false);
  const [mobileProductsOpen, setMobileProductsOpen] = useState(false);
  const { isLoaded, isSignedIn } = useClerkAuth();
  // Auth display (Remediation Batch A, 2026-12-05): this header used
  // to render the signed-out CTAs ("Sign in / Start free") until a
  // post-hydration `mounted` flag flipped, so a signed-in user saw a
  // signed-out header on every public page load — while Studio,
  // reading the same Clerk session, already knew they were signed in.
  // The header now reads the SAME session state Studio reads and,
  // until Clerk reports it loaded, renders a neutral placeholder
  // instead of asserting a signed-out state it does not know yet
  // (the same pattern AppShell's IdentityDock uses).
  //
  // Signed-in identity (FR-061, staging acceptance 2026-12-05): the
  // Batch A fix stopped the header from asserting a signed-out state,
  // but its signed-in branch still rendered ONLY the "Open Studio"
  // CTA — no avatar, no name, no balance — so a signed-in user on a
  // public page saw nothing that identified them, while the in-app
  // header showed avatar/name/balance for the same session. The
  // signed-in branch now renders the SAME controls the in-app header
  // uses — NavAuth (avatar + name + account menu) and UsageBadge
  // (LiTTBits balance) from ClerkAuth.tsx — alongside the existing
  // Open Studio CTA. Both marketing and (app) layouts already mount
  // the Profile/Wallet providers those controls read. Signed-out and
  // loading rendering are unchanged.
  const signedIn = isLoaded && isSignedIn;

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setProductsOpen(false);
        setMobileProductsOpen(false);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  return (
    <header className="litt-site-header fixed inset-x-0 top-0 z-50 border-b border-white/8">
      <div className="mx-auto flex h-[68px] max-w-[1500px] items-center justify-between px-5 lg:px-8">
        <BrandLogo
          href="/"
          size={42}
          showText={false}
          variant="full"
          className="shrink-0 px-1 py-1"
        />

        <div className="relative hidden lg:block">
          <button
            type="button"
            aria-expanded={productsOpen}
            aria-controls="products-menu"
            onClick={() => setProductsOpen((open) => !open)}
            className="inline-flex min-h-[44px] items-center gap-1 rounded-full px-3 text-[13px] font-bold text-white/70 transition hover:text-white focus-visible:outline-2 focus-visible:outline-[#B6FF4A]"
          >
            Products <ChevronDown size={14} aria-hidden />
          </button>
          {productsOpen && (
            <div
              id="products-menu"
              className="absolute left-0 top-full z-50 mt-2 grid w-56 gap-1 rounded-2xl border border-white/12 bg-[#0a0a0b] p-2 shadow-2xl"
            >
              {[
                { label: "Studio — build your site", href: "/studio" },
                { label: "AI Chat", href: "/chat" },
                { label: "LiTT CLI", href: "/cli" },
                { label: "Pricing", href: "/pricing" },
              ].map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setProductsOpen(false)}
                  className="flex min-h-[44px] items-center rounded-xl px-3 text-sm font-semibold text-white transition hover:bg-white/[0.06] focus-visible:outline-2 focus-visible:outline-[#B6FF4A]"
                >
                  {item.label}
                </Link>
              ))}
            </div>
          )}
        </div>

        <nav aria-label="Primary navigation" className="hidden items-center gap-7 text-[13px] font-bold text-white/55 lg:flex">
          {NAV_ITEMS.map((item) => {
            const onClick = item.trackEvent
              ? () => track(item.trackEvent as FunnelEvent, { source: "nav" })
              : undefined;
            return item.href.startsWith("#") ? (
              <a key={item.href} href={item.href} className="litt-nav-link" onClick={onClick}>
                {item.label}
              </a>
            ) : (
              <Link key={item.href} href={item.href} className="litt-nav-link" onClick={onClick}>
                {item.label}
              </Link>
            );
          })}
        </nav>

        {/* gap-3 (not 2): on phones the Start free button sat right
            against the menu button (Duet defect #20, 2026-12-17). */}
        <div className="flex items-center gap-3">
          {!isLoaded ? (
            <span
              aria-hidden="true"
              className="inline-block !min-h-10 !px-4 !py-2 text-sm opacity-0"
            >
              Start free
            </span>
          ) : signedIn ? (
            <>
              <UsageBadge accentColor="#B6FF4A" />
              <NavAuth linkColor="#B6FF4A" />
              <Link href="/studio" className="litt-primary-button !min-h-[44px] !px-4 !py-2 text-sm" onClick={() => track("hero_cta_click", { source: "header" })}>
                Open Studio <ArrowRight size={14} />
              </Link>
            </>
          ) : (
            <>
              <Link href="/sign-in" className="hidden px-3 py-2 text-sm font-bold text-white/55 transition hover:text-white sm:block">
                Sign in
              </Link>
              <Link href="/sign-up" className="litt-primary-button !min-h-[44px] !px-4 !py-2 text-sm" onClick={() => track("hero_cta_click", { source: "header" })}>
                Start free <ArrowRight size={14} />
              </Link>
            </>
          )}
          <button
            type="button"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            onClick={() => setMenuOpen((open) => !open)}
            className="grid h-[44px] min-h-[44px] w-[44px] min-w-[44px] shrink-0 place-items-center rounded-xl border border-white/10 bg-white/5 text-white lg:hidden"
          >
            {menuOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <nav
          id="mobile-navigation"
          aria-label="Mobile navigation"
          className="border-t border-white/8 bg-[#0a0a0b]/98 px-4 py-3 backdrop-blur-2xl lg:hidden"
        >
          <div className="mx-auto grid max-w-[1500px] gap-1.5">
            {NAV_ITEMS.map((item) => {
              const onClick = () => {
                setMenuOpen(false);
                if (item.trackEvent) track(item.trackEvent, { source: "mobile_nav" });
              };
              const Icon = item.icon;
              const rowClassName =
                "flex min-h-14 items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.03] px-3.5 py-2.5 text-[15px] font-semibold text-white transition hover:border-[#B6FF4A]/35 hover:bg-white/[0.06] active:bg-white/[0.08]";
              const rowContent = (
                <>
                  <span
                    aria-hidden="true"
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#B6FF4A]/10 text-[#B6FF4A] ring-1 ring-[#B6FF4A]/20"
                  >
                    <Icon size={18} strokeWidth={2} />
                  </span>
                  <span className="flex-1 text-white">{item.label}</span>
                  <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-white/35" />
                </>
              );
              return item.href.startsWith("#") ? (
                <a key={item.href} href={item.href} onClick={onClick} className={rowClassName}>
                  {rowContent}
                </a>
              ) : (
                <Link key={item.href} href={item.href} onClick={onClick} className={rowClassName}>
                  {rowContent}
                </Link>
              );
            })}
            <button
              type="button"
              aria-expanded={mobileProductsOpen}
              aria-controls="mobile-products-menu"
              onClick={() => setMobileProductsOpen((open) => !open)}
              className="flex min-h-14 items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.03] px-3.5 py-2.5 text-left text-[15px] font-semibold text-white"
            >
              <span className="flex-1">Products</span>
              <ChevronDown size={16} aria-hidden className="shrink-0 text-white/35" />
            </button>
            {mobileProductsOpen && (
              <div id="mobile-products-menu" className="grid gap-1.5 pl-4">
                {[
                  { label: "Studio — build your site", href: "/studio" },
                  { label: "AI Chat", href: "/chat" },
                  { label: "LiTT CLI", href: "/cli" },
                  { label: "Pricing", href: "/pricing" },
                ].map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMenuOpen(false)}
                    className="flex min-h-[44px] items-center rounded-2xl border border-white/8 bg-white/[0.03] px-3.5 text-[15px] font-semibold text-white"
                  >
                    {item.label}
                  </Link>
                ))}
              </div>
            )}
            {/* Auth rows (visitor fix, 2026-12-17): the header's
                "Sign in" link is hidden below the sm breakpoint and
                the mobile menu carried no auth rows at all, so a
                signed-out phone visitor had no way to reach sign-in
                from the menu. The auth section mirrors the header's
                own states: signed out gets Sign in + Start free,
                signed in gets the one Studio door, and while Clerk
                has not loaded nothing renders — the menu never
                asserts a signed-out state it does not know yet. */}
            {isLoaded && (
              <div
                data-testid="mobile-auth-section"
                className="mt-1.5 grid gap-1.5 border-t border-white/8 pt-3"
              >
                {(signedIn
                  ? [{ label: "Open Studio", href: "/studio", icon: LayoutDashboard }]
                  : [
                      { label: "Sign in", href: "/sign-in", icon: LogIn },
                      { label: "Start free", href: "/sign-up", icon: UserPlus },
                    ]
                ).map((item) => {
                  const Icon = item.icon;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={() => setMenuOpen(false)}
                      className="flex min-h-14 items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.03] px-3.5 py-2.5 text-[15px] font-semibold text-white transition hover:border-[#B6FF4A]/35 hover:bg-white/[0.06] active:bg-white/[0.08]"
                    >
                      <span
                        aria-hidden="true"
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#B6FF4A]/10 text-[#B6FF4A] ring-1 ring-[#B6FF4A]/20"
                      >
                        <Icon size={18} strokeWidth={2} />
                      </span>
                      <span className="flex-1 text-white">{item.label}</span>
                      <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-white/35" />
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </nav>
      )}
    </header>
  );
}
