"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { OWNER_NAV } from "./owner-nav";

export function OwnerShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "";
  const [mobileOpen, setMobileOpen] = useState(false);

  const isActive = (href: string) =>
    href === "/owner" ? pathname === "/owner" : pathname.startsWith(href);

  const navList = (
    <nav aria-label="Owner Command Center sections" className="w-full">
      <ul className="space-y-0.5">
        {OWNER_NAV.map((item) => {
          const active = isActive(item.href);
          return (
            <li key={item.slug}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                onClick={() => setMobileOpen(false)}
                className="flex items-center justify-between rounded-lg px-3 py-2 text-sm transition-colors"
                style={{
                  color: "var(--dash-text-primary)",
                  backgroundColor: active ? "var(--dash-surface-hover)" : "transparent",
                  fontWeight: active ? 700 : 400,
                  opacity: item.built ? 1 : 0.55,
                }}
              >
                {item.label}
                {!item.built && (
                  <span className="text-[9px] uppercase tracking-wider" style={{ color: "var(--dash-text-dim)" }}>
                    soon
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );

  return (
    <div
      className="min-h-screen px-4 pb-16 pt-24 sm:pt-28"
      style={{ backgroundColor: "var(--dash-surface-solid)", color: "var(--dash-text-primary)" }}
    >
      <div className="mx-auto max-w-7xl">
        <div className="mb-6 lg:hidden">
          <button
            type="button"
            data-testid="owner-mobile-nav-toggle"
            aria-expanded={mobileOpen}
            aria-controls="owner-mobile-nav"
            onClick={() => setMobileOpen((o) => !o)}
            className="flex w-full items-center justify-between rounded-xl border px-4 py-3 text-sm font-bold"
            style={{ backgroundColor: "var(--dash-surface)", borderColor: "var(--dash-border)" }}
          >
            Owner Command Center
            <ChevronDown size={16} className={mobileOpen ? "rotate-180 transition-transform" : "transition-transform"} />
          </button>
          {mobileOpen && (
            <div id="owner-mobile-nav" className="mt-2 rounded-xl border p-4" style={{ borderColor: "var(--dash-border)" }}>
              {navList}
            </div>
          )}
        </div>

        <div className="lg:grid lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-8">
          <aside className="hidden lg:block">
            <div className="sticky top-24 rounded-2xl border p-3" style={{ borderColor: "var(--dash-border)", backgroundColor: "var(--dash-surface)" }}>
              {navList}
            </div>
          </aside>
          <main className="min-w-0">{children}</main>
        </div>
      </div>
    </div>
  );
}
