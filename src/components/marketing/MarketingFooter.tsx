import Link from "next/link";
import { BrandLogo } from "@/components/branding/BrandLogo";

/**
 * Marketing footer — aligned to the hybrid homepage (Larry's order,
 * 2026-12-05): the header-nav destinations plus Agents (pinned by
 * tests/public-agents.test.tsx) and Contact, then the legal row.
 * © 2026 LiTTree LabStudios.
 */
export default function MarketingFooter() {
  return (
    <footer className="border-t border-white/8 bg-[#03050a] px-5 py-10 pb-[calc(2.5rem+env(safe-area-inset-bottom))] lg:px-8">
      <div className="mx-auto grid max-w-[1500px] gap-8 md:grid-cols-[1.2fr_2fr] md:items-end">
        <div>
          <BrandLogo href="/" size={42} showText={false} variant="full" className="max-w-[190px] rounded-lg bg-white px-2 py-1 shadow-sm ring-1 ring-black/10" />
          <p className="mt-4 max-w-sm text-sm leading-6 text-white/38">From idea to reality. This site built with LiTT.</p>
          <p className="mt-2 text-sm text-white/38">Built by Larry Bol in Spring Lake, Michigan.</p>
          <p className="mt-2 text-sm text-white/38">
            Spring Lake, Michigan ·{" "}
            <a href="mailto:support@litlabs.net" className="litt-footer-link">
              support@litlabs.net
            </a>
          </p>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-3 text-xs font-bold text-white/42 md:justify-end">
          <Link href="/studio" className="litt-footer-link">Studio</Link>
          <Link href="/chat" className="litt-footer-link">AI Chat</Link>
          <Link href="/cli" className="litt-footer-link">CLI</Link>
          <Link href="/#business-services" className="litt-footer-link">Business Services</Link>
          <Link href="/pricing" className="litt-footer-link">Pricing</Link>
          <Link href="/docs" className="litt-footer-link">Docs</Link>
          <Link href="/about" className="litt-footer-link">About</Link>
          <Link href="/agents" className="litt-footer-link">Agents</Link>
          <a href="mailto:support@litlabs.net" className="litt-footer-link">Contact</a>
        </div>
      </div>
      <div className="mx-auto mt-8 flex max-w-[1500px] flex-wrap items-center gap-x-6 gap-y-3 border-t border-white/8 pt-6 text-xs font-bold text-white/42">
        <span>© 2026 LiTTree LabStudios. All rights reserved.</span>
        <Link href="/privacy" className="litt-footer-link">Privacy</Link>
        <Link href="/terms" className="litt-footer-link">Terms</Link>
        <Link href="/cookies" className="litt-footer-link">Cookies</Link>
        <span className="md:ml-auto">Talk. Create. Build. Launch.</span>
      </div>
    </footer>
  );
}
