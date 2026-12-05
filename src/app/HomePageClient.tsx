"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { track } from "@/lib/analytics";
import {
  ArrowRight,
  ArrowUpRight,
  BrainCircuit,
  Braces,
  Building2,
  Check,
  ChevronDown,
  Cpu,
  Download,
  Eye,
  FileStack,
  MessageSquare,
  Mic,
  Palette,
  Rocket,
  ShieldCheck,
  Sparkles,
  TestTube2,
  Wand2,
  Workflow,
} from "lucide-react";
import "@/app/homepage-tlc.css";
import "@/app/homepage-mockup.css";

/* ============================================================
   Homepage — seven sections (2026-12-05 restructure)

   Owner-ordered restructure: the page is exactly seven
   sections, in this order — hero, proof band, how it works
   (3 steps), what you get (4 cards), done-for-you, pricing
   line, FAQ + final CTA. The repeated blocks from the mockup
   port — the six-step loop, the stats row, the capabilities
   grid, and the three overlapping pitch blocks — are gone.

   Truth rules carried over from the mockup port and the copy
   truth pass: the only build proof on this page is the real,
   live Grand Haven Roofing site, linked — there is no
   simulated mission panel and no invented metrics. Prices:
   the canonical tiers live in
   src/config/plans.ts and /pricing.
   ============================================================ */

/** The live Grand Haven Roofing site — the homepage's one proof link. */
const GRAND_HAVEN_SITE_URL =
  "https://www.litlabs.net/sites/e15fb697-03a1-43c5-a4d4-71f163ef2d79/";

/**
 * Done-for-you checkout target for the "Book my build" CTA.
 * Swap this one constant for the Stripe payment link when it
 * exists; until then it opens a pre-addressed email to support.
 */
export const DONE_FOR_YOU_CHECKOUT_URL =
  "mailto:support@litlabs.net?subject=Done-for-you%20website%20build";

function MpPill({
  children,
  tone = "green",
}: {
  children: React.ReactNode;
  tone?: "green" | "purple" | "white";
}) {
  const c =
    tone === "green"
      ? "border-[var(--hm-green)]/40 bg-[var(--hm-green)]/10 text-[var(--hm-green)]"
      : tone === "purple"
        ? "border-purple-400/40 bg-purple-500/10 text-purple-300"
        : "border-white/20 bg-white/5 text-white";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold uppercase tracking-[0.14em] ${c}`}
    >
      {children}
    </span>
  );
}

function MpSectionHead({
  kicker,
  title,
  copy,
  align = "left",
}: {
  kicker: string;
  title: React.ReactNode;
  copy?: string;
  align?: "left" | "center";
}) {
  return (
    <div className={`${align === "center" ? "mx-auto items-center text-center" : ""} flex max-w-3xl flex-col gap-3`}>
      <span className="hm-mono text-[11px] font-bold uppercase tracking-[0.22em] text-[var(--hm-green)]">{kicker}</span>
      <h2 className="text-[clamp(1.85rem,5vw,3.25rem)] font-bold leading-[0.98] tracking-tight">{title}</h2>
      {copy && <p className="text-base leading-relaxed text-[#b9b9cd] sm:text-lg">{copy}</p>}
    </div>
  );
}

/**
 * A clean visual card for the live Grand Haven Roofing site.
 * It is a labeled link to the real site — not a screenshot and
 * not a recording — and it carries no invented metrics.
 */
function GrandHavenSiteCard({
  blurb = "A roofing company site with services up front and one clear call to action — designed, written, and published by LiTT from a single brief.",
}: {
  blurb?: string;
}) {
  return (
    <a
      href={GRAND_HAVEN_SITE_URL}
      target="_blank"
      rel="noreferrer"
      className="group block overflow-hidden rounded-3xl border border-white/15 bg-[#0b0b17] shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex gap-1.5">
          <i className="h-3 w-3 rounded-full bg-red-400" />
          <i className="h-3 w-3 rounded-full bg-yellow-400" />
          <i className="h-3 w-3 rounded-full bg-[var(--hm-green)]" />
        </div>
        <span className="hm-mono truncate px-3 text-[10px] uppercase tracking-widest text-zinc-400">
          litlabs.net — live site
        </span>
        <span className="rounded-full bg-[var(--hm-green)]/15 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-[var(--hm-green)]">
          Live
        </span>
      </div>
      <div className="p-6 sm:p-8">
        <p className="hm-mono text-[11px] uppercase tracking-[0.22em] text-zinc-500">Grand Haven, Michigan</p>
        <p className="mt-3 text-3xl font-black leading-tight sm:text-4xl">
          Grand Haven Roofing
        </p>
        <p className="mt-2 text-xl font-bold text-[var(--hm-green)]">“Your Roof, Our Priority.”</p>
        <p className="mt-4 max-w-md text-sm leading-relaxed text-zinc-400">{blurb}</p>
        <span className="hm-btn-ghost mt-6 inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold group-hover:border-white/40">
          Visit the live site <ArrowUpRight size={18} />
        </span>
      </div>
    </a>
  );
}

/* ── 1. Hero ─────────────────────────────────────────────── */

function HeroSection() {
  return (
    <section className="hm-noise hm-grid-bg relative overflow-hidden border-b border-white/10">
      <div className="mx-auto grid max-w-[1280px] items-center gap-10 px-4 pb-14 pt-28 sm:px-6 sm:pb-16 lg:grid-cols-[1.2fr_.8fr] lg:py-20 lg:pt-32">
        <div>
          <div className="flex flex-wrap gap-2">
            <MpPill>
              <Sparkles size={13} /> Creative Workspace
            </MpPill>
            <MpPill tone="purple">
              <Cpu size={13} /> Project Operator
            </MpPill>
          </div>
          <h1 className="mt-5 text-[clamp(2.7rem,8vw,5.2rem)] font-black leading-[0.92] tracking-[-0.04em]">
            Describe your website.
            <br />
            <span className="hm-glow-green text-[var(--hm-green)]">LiTT builds it and puts it live.</span>
          </h1>
          <p className="mt-6 max-w-2xl text-lg leading-relaxed text-[#c8c8da] sm:text-xl">
            You describe the website you want in plain words. LiTT designs it, writes it, builds it, checks it,
            and publishes it to a real address — and you shape every step by talking.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link
              href="/sign-up"
              onClick={() => track("hero_cta_click", { source: "homepage_hero" })}
              className="hm-btn-primary flex items-center gap-2 rounded-full bg-[var(--hm-green)] px-6 py-3.5 font-black text-black"
            >
              Start free <ArrowRight size={18} />
            </Link>
            <a
              href={GRAND_HAVEN_SITE_URL}
              target="_blank"
              rel="noreferrer"
              className="hm-btn-ghost flex items-center gap-2 rounded-full border border-white/20 px-6 py-3.5 font-bold"
            >
              See a live example <ArrowUpRight size={18} />
            </a>
          </div>
          <div className="mt-7 flex flex-wrap gap-x-5 gap-y-2 text-xs text-zinc-400">
            <span className="flex items-center gap-1.5">
              <Check size={14} className="text-[var(--hm-green)]" /> No credit card to start
            </span>
            <span className="flex items-center gap-1.5">
              <Check size={14} className="text-[var(--hm-green)]" /> Live preview
            </span>
            <span className="flex items-center gap-1.5">
              <Check size={14} className="text-[var(--hm-green)]" /> 0 LiTTBits on failed builds
            </span>
          </div>
        </div>

        <GrandHavenSiteCard />
      </div>
    </section>
  );
}

/* ── 2. Proof band ───────────────────────────────────────── */

function ProofBandSection() {
  return (
    <section id="case-study" className="border-b border-white/10 bg-[#0a0a14]">
      <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
        <div className="grid items-center gap-8 lg:grid-cols-[1.1fr_.9fr]">
          <div>
            <MpPill>
              <Building2 size={13} /> Example build
            </MpPill>
            <h2 className="mt-4 text-[clamp(2rem,5vw,3.5rem)] font-black leading-none">
              Grand Haven Roofing
            </h2>
            <p className="mt-4 max-w-xl text-lg leading-relaxed text-zinc-300">
              Example build: a roofing site LiTT designed, wrote and published from one brief. Open it, it’s live.
            </p>
            <a
              href={GRAND_HAVEN_SITE_URL}
              target="_blank"
              rel="noreferrer"
              className="hm-btn-ghost mt-6 inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
            >
              Visit the live site <ArrowUpRight size={18} />
            </a>
          </div>
          <GrandHavenSiteCard blurb="The brief was one paragraph: a roofing website that turns visitors into estimate requests. This is the site LiTT shipped from it — published, not screenshotted." />
        </div>
      </div>
    </section>
  );
}

/* ── 3. How it works — 3 steps ───────────────────────────── */

function HowItWorksSection() {
  const steps = [
    {
      icon: <Mic size={18} />,
      t: "Describe it",
      d: "Say what you want in plain words — your business, your pages, your style. No wireframes, no jargon.",
    },
    {
      icon: <Wand2 size={18} />,
      t: "Shape it by talking",
      d: "LiTT drafts the site and shows you a live preview. Ask for changes out loud and watch it update.",
    },
    {
      icon: <Rocket size={18} />,
      t: "Publish it",
      d: "When it looks right, publish to a real address on litlabs.net — and keep editing whenever you like.",
    },
  ];
  return (
    <section className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
      <MpSectionHead
        kicker="How it works"
        title={
          <>
            Three steps. <span className="text-[var(--hm-green)]">Idea to live.</span>
          </>
        }
      />
      <div className="mt-10 grid gap-3 md:grid-cols-3">
        {steps.map((s, idx) => (
          <div key={s.t} className="rounded-2xl border border-white/10 bg-black/30 p-5">
            <span className="hm-mono flex items-center justify-between text-xs text-[var(--hm-green)]">
              STEP 0{idx + 1}
              <span className="text-[var(--hm-green)]">{s.icon}</span>
            </span>
            <h3 className="mt-3 text-xl font-bold">{s.t}</h3>
            <p className="mt-2 text-sm leading-relaxed text-zinc-400">{s.d}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ── 4. What you get — 4 cards ───────────────────────────── */

function WhatYouGetSection() {
  const cards = [
    {
      icon: <Eye />,
      t: "Live preview",
      d: "Watch the real site take shape as LiTT builds — the actual pages, not a mockup.",
    },
    {
      icon: <MessageSquare />,
      t: "Edit by talking",
      d: "Say what to change in plain words. LiTT makes the edit and shows you the result.",
    },
    {
      icon: <ShieldCheck />,
      t: "Checked before it goes live",
      d: "Every build is checked before it can publish. If a build fails, it costs 0 LiTTBits.",
    },
    {
      icon: <Download />,
      t: "Your files to export anytime",
      d: "Download your whole project as a ZIP from the Studio whenever you want. Your work stays yours.",
    },
  ];
  return (
    <section className="border-y border-white/10 bg-[#0a0a14]">
      <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
        <MpSectionHead
          kicker="What you get"
          title={
            <>
              Everything you need. <span className="text-[var(--hm-green)]">Nothing you don’t.</span>
            </>
          }
        />
        <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {cards.map((c) => (
            <article key={c.t} className="hm-card-hover rounded-3xl border border-white/10 bg-[var(--hm-surface)] p-6">
              <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--hm-green)]/10 text-[var(--hm-green)]">
                {c.icon}
              </span>
              <h3 className="mt-4 text-xl font-bold">{c.t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">{c.d}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── 5. Done for you ─────────────────────────────────────── */

function DoneForYouSection() {
  return (
    <section className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
      <div className="grid items-center gap-8 lg:grid-cols-[1.1fr_.9fr]">
        <div>
          <MpPill tone="purple">Done for you</MpPill>
          <h2 className="mt-4 text-[clamp(2rem,5vw,3.5rem)] font-black leading-none">
            Don’t want to build it yourself?
          </h2>
          <p className="mt-4 max-w-xl text-lg leading-relaxed text-zinc-300">
            We’ll build your site for $400, live in 3 days. Tell us about your business — we design it, write
            it, and publish it, and you approve the preview before it goes live.
          </p>
        </div>
        <div className="rounded-3xl border border-[var(--hm-green)]/30 bg-[var(--hm-green)]/5 p-6 sm:p-8">
          <p className="text-4xl font-black">
            $400 <span className="text-base font-bold text-zinc-400">one-time</span>
          </p>
          <p className="mt-2 text-sm leading-relaxed text-zinc-400">
            Design, copy, build, and launch — one flat price, live in 3 days.
          </p>
          <a
            href={DONE_FOR_YOU_CHECKOUT_URL}
            onClick={() => track("done_for_you_cta_click", { source: "homepage_done_for_you" })}
            className="hm-btn-primary mt-6 flex items-center justify-center gap-2 rounded-full bg-[var(--hm-green)] px-6 py-3.5 font-black text-black"
          >
            Book my build <ArrowRight size={18} />
          </a>
          <p className="mt-4 text-center text-xs text-zinc-500">
            Prefer to build it yourself?{" "}
            <Link href="/sign-up" className="font-bold text-[var(--hm-green)] underline-offset-2 hover:underline">
              Start free
            </Link>
            .
          </p>
        </div>
      </div>
    </section>
  );
}

/* ── 6. Pricing line ─────────────────────────────────────── */

function PricingLineSection() {
  return (
    <section className="border-y border-white/10 bg-[#0a0a14]">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4 px-4 py-10 sm:px-6">
        <p className="text-xl font-bold sm:text-2xl">
          Build and preview free. Publish to a live address from $9.99 a month.
        </p>
        <Link
          href="/pricing"
          className="hm-btn-ghost flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
        >
          See pricing <ArrowRight size={18} />
        </Link>
      </div>
    </section>
  );
}

/* ── 7. FAQ + final CTA ──────────────────────────────────── */

const HOME_FAQS = [
  {
    q: "What does a failed build cost?",
    a: "0 LiTTBits. A build that fails is never charged — and you can retry without starting over.",
  },
  {
    q: "Can I export my site?",
    a: "Yes. From the Studio you can download your whole project as a ZIP — every file LiTT created for you. Your files stay yours; there is no lock-in.",
  },
  {
    q: "Which plan lets me publish?",
    a: "Creator Lite and up. Paid plans publish your site to a real address on litlabs.net. The free Starter plan includes a live preview link, so you can build and share a preview first.",
  },
  {
    q: "Can I use my own domain?",
    a: "Custom domains are coming soon. For now, published sites live at their own address on litlabs.net.",
  },
] as const;

function FaqAndCtaSection() {
  const [faq, setFaq] = useState(0);
  return (
    <section className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
      <MpSectionHead
        kicker="Questions"
        title="Before you start"
        align="center"
      />
      <div className="mx-auto mt-10 max-w-3xl">
        <div className="space-y-2">
          {HOME_FAQS.map((f, i) => (
            <button
              key={f.q}
              onClick={() => setFaq(i)}
              aria-expanded={faq === i}
              className={`w-full rounded-xl border px-4 py-3 text-left text-sm font-semibold transition ${
                faq === i
                  ? "border-[var(--hm-green)]/50 bg-[var(--hm-green)]/10"
                  : "border-white/10 bg-black/20 hover:border-white/25"
              }`}
            >
              <span className="flex justify-between gap-3">
                {f.q}
                <ChevronDown size={16} className={faq === i ? "rotate-180" : ""} />
              </span>
            </button>
          ))}
        </div>
        <p className="mt-4 rounded-xl bg-black/30 p-4 text-sm leading-relaxed text-zinc-300">{HOME_FAQS[faq].a}</p>
      </div>

      <div className="hm-noise relative mt-14 overflow-hidden rounded-[2rem] border border-[var(--hm-green)]/30 bg-[#07130f] px-5 py-12 text-center sm:px-8 sm:py-16">
        <MpPill>Ready when you are</MpPill>
        <h2 className="mx-auto mt-5 max-w-3xl text-[clamp(2.1rem,6vw,4rem)] font-black leading-[0.95]">
          Your next project starts with one sentence.
        </h2>
        <p className="mx-auto mt-4 max-w-xl text-zinc-300">
          Describe it. Preview it. Shape it by talking. Launch it to a real address.
        </p>
        <div className="mt-7 flex flex-wrap justify-center gap-3">
          <Link
            href="/sign-up"
            onClick={() => track("hero_cta_click", { source: "homepage_final_cta" })}
            className="hm-btn-primary rounded-full bg-[var(--hm-green)] px-7 py-3.5 font-black text-black"
          >
            Start free
          </Link>
        </div>
        <p className="hm-mono mt-5 text-[10px] uppercase tracking-[0.2em] text-zinc-500">
          No credit card required • Starter is free
        </p>
      </div>
    </section>
  );
}

function LandingPage() {
  return (
    <main id="main-content" className="litt-home-mockup min-h-dvh overflow-x-clip text-white">
      <HeroSection />
      <ProofBandSection />
      <HowItWorksSection />
      <WhatYouGetSection />
      <DoneForYouSection />
      <PricingLineSection />
      <FaqAndCtaSection />
    </main>
  );
}

/* ============================================================
   CapabilityGrid — preserved verbatim from the previous
   homepage. It is imported by src/app/(marketing)/capabilities
   /page.tsx, so it stays exported from this module even though
   the homepage itself now renders the mockup's sections.
   ============================================================ */

const CAPABILITIES = [
  {
    title: "Build digital products",
    copy: "Websites today — live and proven, built from a plain-language brief with organized code and a live preview. Apps, dashboards, automations and internal tools in beta.",
    eyebrow: "Design + engineering",
    icon: Braces,
    accent: "green",
    size: "wide",
    points: ["Product strategy", "UI and code", "Responsive builds", "Git-ready files"],
  },
  {
    title: "Create the full brand world",
    copy: "Give LiTT a creative direction and coordinate visual direction, branding, images, copy, audio concepts, and campaign assets that stay on brand.",
    eyebrow: "Creative production",
    icon: Palette,
    accent: "gold",
    size: "standard",
    points: ["Visual direction", "Branding", "Images and copy", "Audio concepts", "Campaign assets"],
  },
  {
    title: "Run real workflows",
    copy: "LiTT plans the mission, selects tools, edits the project, and keeps the work moving across code, files, terminal, research, and deployment.",
    eyebrow: "Orchestration",
    icon: Workflow,
    accent: "deep",
    size: "standard",
    points: ["Mission planning", "Tool routing", "Multi-step execution"],
  },
  {
    title: "Keep the context",
    copy: "Goals, decisions, files, and project history carry forward. Return tomorrow without rebuilding the entire conversation.",
    eyebrow: "Project memory",
    icon: BrainCircuit,
    accent: "gold",
    size: "standard",
    points: ["Persistent memory", "Project history", "Recoverable checkpoints"],
  },
  {
    title: "Verify before you ship",
    copy: "Tests, previews, diffs, and approval gates make the result visible before sensitive actions happen.",
    eyebrow: "Quality + control",
    icon: TestTube2,
    accent: "green",
    size: "standard",
    points: ["Tests and checks", "Human approvals", "Safe changes"],
  },
  {
    title: "Own the result",
    copy: "Your code, files, images, audio, and documents live in your workspace and remain exportable—ready to launch or take anywhere.",
    eyebrow: "Files + launch",
    icon: FileStack,
    accent: "deep",
    size: "wide",
    points: ["Real project files", "Export anytime", "Deployment workflow", "No lock-in"],
  },
] as const;

function SectionHeading({
  eyebrow,
  title,
  copy,
  align = "center",
}: {
  eyebrow: string;
  title: React.ReactNode;
  copy: string;
  align?: "left" | "center";
}) {
  return (
    <div data-reveal className={align === "center" ? "mx-auto max-w-3xl text-center" : "max-w-2xl"}>
      <div className="litt-eyebrow justify-center data-[align=left]:justify-start" data-align={align}>
        <Sparkles size={13} /> {eyebrow}
      </div>
      <h2 className="mt-5 text-[clamp(2.25rem,5vw,4.75rem)] font-black leading-[0.98] tracking-[-0.055em] text-[#0E1510]">
        {title}
      </h2>
      <p className="mt-5 text-base leading-7 text-[#63745F] sm:text-lg sm:leading-8">{copy}</p>
    </div>
  );
}

export function CapabilityGrid() {
  return (
    <section id="what-we-do" className="litt-section relative overflow-hidden">
      <div className="litt-grid-fade pointer-events-none absolute inset-0 opacity-40" />
      <div className="relative mx-auto max-w-[1500px] px-5 lg:px-8">
        {/* Availability status (folded in from CapabilityStatus): the unique
            "working now" signal + beta tag. The per-capability chips were
            folded into the grid cards below to remove duplicated messaging. */}
        <div data-reveal className="mb-12 flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex shrink-0 items-center gap-3">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-45" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent shadow-accent-glow-strong" />
            </span>
            <div>
              <div className="text-[10px] font-black uppercase tracking-[0.2em] text-accent">Working now</div>
              <div className="mt-0.5 text-xs font-semibold text-[#63745F]">Core capabilities available in Studio</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3 text-[10px] font-black uppercase tracking-[0.14em]">
            <span className="rounded-full border border-[#E8A317]/45 bg-[#E8A317]/10 px-3 py-2 text-[#9A6B0F]">Voice · Terminal · Deploy <span className="text-[#63745F]">Beta</span></span>
            <Link href="/pricing" className="hidden items-center gap-1.5 text-[#63745F] transition hover:text-[#0C5A26] sm:inline-flex">
              Compare plans <ArrowUpRight size={12} />
            </Link>
          </div>
        </div>

        <SectionHeading
          eyebrow="One workspace, the whole creative loop"
          title={<>Everything between <span className="litt-gradient-text">idea and done.</span></>}
          copy="LiTTree combines planning, engineering, creative production, project memory, and launch control—so the work stays connected from the first prompt to the final result."
        />

        <div className="mt-12 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {CAPABILITIES.map((capability, index) => {
            const Icon = capability.icon;
            return (
              <article
                key={capability.title}
                data-reveal
                className={`litt-bento-card litt-accent-${capability.accent} ${capability.size === "wide" ? "xl:col-span-2" : ""}`}
                style={{ "--reveal-index": index } as React.CSSProperties}
              >
                <div className="relative z-10 flex h-full flex-col p-6 sm:p-7">
                  <div className="flex items-center justify-between gap-4">
                    <span className="litt-capability-icon"><Icon size={20} /></span>
                    <span className="text-[10px] font-black uppercase tracking-[0.18em] text-[#63745F]">{capability.eyebrow}</span>
                  </div>
                  <h3 className="mt-8 text-2xl font-black tracking-[-0.035em] text-[#0E1510]">{capability.title}</h3>
                  <p className="mt-3 max-w-xl text-sm leading-6 text-[#63745F]">{capability.copy}</p>
                  <div className="mt-6 flex flex-wrap gap-2">
                    {capability.points.map((point) => (
                      <span key={point} className="litt-capability-tag inline-flex items-center gap-1.5 rounded-full border border-[#CFDEC4] bg-[#EDF3E4] px-2.5 py-1 text-[10px] font-bold text-[#37463A]">
                        <Check size={10} className="text-current" /> {point}
                      </span>
                    ))}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export default function HomePageClient() {
  // Remediation Batch A (2026-12-05): the public home no longer
  // auto-redirects signed-in visitors into Studio. The old effect
  // fired router.replace("/studio") the moment Clerk loaded with a
  // session, so an authenticated user could never stay on a public
  // page (it also interrupted FAQ interaction mid-read). Studio stays
  // one click away via the header's "Open Studio" CTA and SmartLink's
  // per-click signed-in routing — both intentional, user-initiated
  // paths. Nothing here forces navigation anymore.
  useEffect(() => {
    track("homepage_view");
  }, []);

  return <LandingPage />;
}
