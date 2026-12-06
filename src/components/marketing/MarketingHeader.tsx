"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, ChevronRight, Menu, X } from "lucide-react";
import { track, type FunnelEvent } from "@/lib/analytics";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { BrandLogo } from "@/components/branding/BrandLogo";
import { NavAuth, UsageBadge } from "@/components/ClerkAuth";

type MarketingNavItem = {
  label: string;
  href: string;
  /** Analytics event fired on click (with the render source), if any. */
  trackEvent?: FunnelEvent;
};

// Hybrid homepage nav (Larry's order, 2026-12-05): Studio · AI Chat ·
// CLI · Business Services · Pricing · Docs — the platform's doors plus
// the services door, replacing the audit-era four-item nav. Labels and
// order are pinned by MarketingHeader.test.tsx.
const NAV_ITEMS: MarketingNavItem[] = [
  { label: "Studio", href: "/studio" },
  { label: "AI Chat", href: "/chat" },
  { label: "CLI", href: "/cli" },
  { label: "Business Services", href: "/#business-services" },
  { label: "Pricing", href: "/pricing", trackEvent: "pricing_link_click" },
  { label: "Docs", href: "/docs" },
];

export default function MarketingHeader() {
  const [menuOpen, setMenuOpen] = useState(false);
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
      if (event.key === "Escape") setMenuOpen(false);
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
          className="max-w-[190px] rounded-lg bg-white px-2 py-1 shadow-sm ring-1 ring-black/10"
        />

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

        <div className="flex items-center gap-2">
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
              <Link href="/studio" className="litt-primary-button !min-h-10 !px-4 !py-2 text-sm" onClick={() => track("hero_cta_click", { source: "header" })}>
                Open Studio <ArrowRight size={14} />
              </Link>
            </>
          ) : (
            <>
              <Link href="/sign-in" className="hidden px-3 py-2 text-sm font-bold text-white/55 transition hover:text-white sm:block">
                Sign in
              </Link>
              <Link href="/sign-up" className="litt-primary-button !min-h-10 !px-4 !py-2 text-sm" onClick={() => track("hero_cta_click", { source: "header" })}>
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
            className="grid h-10 w-10 place-items-center rounded-xl border border-white/10 bg-white/5 text-white lg:hidden"
          >
            {menuOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <nav
          id="mobile-navigation"
          aria-label="Mobile navigation"
          className="border-t border-white/8 bg-[#05070d]/96 px-5 py-4 backdrop-blur-2xl lg:hidden"
        >
          <div className="mx-auto grid max-w-[1500px] gap-1">
            {NAV_ITEMS.map((item) => {
              const onClick = () => {
                setMenuOpen(false);
                if (item.trackEvent) track(item.trackEvent, { source: "mobile_nav" });
              };
              return item.href.startsWith("#") ? (
                <a
                  key={item.href}
                  href={item.href}
                  onClick={onClick}
                  className="flex items-center justify-between rounded-xl px-3 py-3 text-sm font-bold text-white/72 hover:bg-white/5 hover:text-white"
                >
                  {item.label} <ChevronRight size={15} />
                </a>
              ) : (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onClick}
                  className="flex items-center justify-between rounded-xl px-3 py-3 text-sm font-bold text-white/72 hover:bg-white/5 hover:text-white"
                >
                  {item.label} <ChevronRight size={15} />
                </Link>
              );
            })}
          </div>
        </nav>
      )}
    </header>
  );
}
