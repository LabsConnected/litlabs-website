"use client";

import Image from "next/image";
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
  Eye,
  FileStack,
  Globe,
  LayoutGrid,
  MapPin,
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
   Homepage — hybrid layout (2026-12-05, owner-approved final
   proposal, supersedes the seven-section restructure in the
   first commit of this PR)

   LiTT is an AI creation and development platform with a
   separate Business Services division, so the page carries two
   clear visitor paths: Start Building (the platform) and Get a
   Website Built for You (the services). Sections, in order:
   hero (two paths), platform preview, Business Services,
   AI capabilities, project showcase, LiTT CLI, pricing
   (platform plans and services in separate blocks), FAQ +
   final CTA. Header/footer live in the marketing layout.

   Truth rules (carried from the copy-truth pass and the asset
   manifest, docs/landing/REAL-ASSET-MANIFEST.md):
   - Only verified, currently-live builds appear as proof,
     each labeled accurately (example build / preview build).
   - No fabricated screenshots, no invented metrics, no fake
     testimonials. The showcase captures are real captures of
     the live sites they link to.
   - Unqualified features are not claimed: the CLI section
     ships as "coming soon" until CLI qualification passes.
   - Prices: platform tiers live in src/config/plans.ts and
     /pricing; Business Services prices are Larry's locked
     offers ($50 / $150 / $20-mo / $400).
   ============================================================ */

/**
 * Done-for-you checkout target for the $400 package CTA — the
 * live Stripe payment link for the Done-For-You Website Build
 * offer (created 2026-12-05). Single source for every $400 CTA
 * on the page.
 */
export const DONE_FOR_YOU_CHECKOUT_URL =
  "https://buy.stripe.com/4gM14o3jUev8acn0vHcIE04";

/** Live Stripe payment links for the Business Services packages. */
const SERVICE_CHECKOUT_URLS = {
  starter: "https://buy.stripe.com/6oU14obQqgDg4S31zLcIE01",
  website: "https://buy.stripe.com/7sY14o5s21Imacn2DPcIE02",
  care: "https://buy.stripe.com/bJe00kcUu4Uybgr1zLcIE03",
  doneForYou: DONE_FOR_YOU_CHECKOUT_URL,
} as const;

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
      {copy && <p className="text-base leading-relaxed text-[#B9B9C0] sm:text-lg">{copy}</p>}
    </div>
  );
}

/* ── 1. Hero — the two-path door ─────────────────────────── */

function HeroSection() {
  return (
    <section className="hm-noise hm-grid-bg relative overflow-hidden border-b border-white/10">
      <div className="mx-auto max-w-[1280px] px-4 pb-14 pt-28 sm:px-6 sm:pb-16 lg:py-20 lg:pt-32">
        <div className="max-w-3xl">
          <MpPill>
            <MapPin size={13} /> Spring Lake, Michigan · Serving Grand Haven
          </MpPill>
          <h1 className="mt-5 text-[clamp(2.7rem,8vw,5.2rem)] font-black leading-[0.92] tracking-[-0.04em]">
            Describe it.
            <br />
            <span className="hm-glow-green text-[var(--hm-green)]">LiTT builds it.</span>
          </h1>
          <p className="mt-6 max-w-2xl text-lg leading-relaxed text-[#B9B9C0] sm:text-xl">
            Built in Spring Lake, Michigan, for Grand Haven-area businesses that need websites and apps.
            Tell LiTT what you need, preview it live, edit by talking, and launch it to a real address.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link
              href="/sign-up"
              onClick={() => track("hero_cta_click", { source: "homepage_hero" })}
              className="hm-btn-primary flex items-center gap-2 rounded-full bg-[var(--hm-green)] px-6 py-3.5 font-black text-black"
            >
              Start Building <ArrowRight size={18} />
            </Link>
            <a
              href="#business-services"
              onClick={() => track("hero_cta_click", { source: "homepage_hero_business_services" })}
              className="hm-btn-ghost flex items-center gap-2 rounded-full border border-white/20 px-6 py-3.5 font-bold"
            >
              Get a Website Built for You <ArrowRight size={18} />
            </a>
          </div>
          <p className="mt-7 text-sm font-semibold text-zinc-400">
            Your projects. Your files. Your control.
          </p>
        </div>

      </div>
    </section>
  );
}

/* ── LiTTree connection diagram ──────────────────────────────
   Replaces the lotus artwork (Larry, 2026-12-10: "something
   cool that's like a LiTTree, like a diagram of everything
   getting connected"). The tree is the system: roots are your
   files, the trunk is the Studio workspace, the branches carry
   the creative loop (describe → plan → preview → checks →
   launch), and websites and apps are what grows. Real vector
   and code with crisp text at every width — no generated
   raster, no invented facts. Node positions are percentages of
   the panel so the same diagram holds at phone and desktop
   widths; Larry has more material to fold in after this first
   version. */

const DIAGRAM_NODES = [
  { icon: MessageSquare, title: "Describe it", sub: "talk or type", x: 13, y: 17 },
  { icon: Workflow, title: "Plan", sub: "step by step", x: 32, y: 11 },
  { icon: Eye, title: "Preview", sub: "see it live", x: 50, y: 9 },
  { icon: ShieldCheck, title: "Checks", sub: "quality pass", x: 68, y: 11 },
  { icon: Rocket, title: "Launch", sub: "real web address", x: 87, y: 17 },
  { icon: Globe, title: "Websites", sub: "business sites", x: 23, y: 79 },
  { icon: LayoutGrid, title: "Apps", sub: "web apps", x: 77, y: 79 },
  { icon: FileStack, title: "Files", sub: "your control", x: 50, y: 87 },
] as const;

/** Branch curves from the canopy hub out to each node (percent space). */
const DIAGRAM_BRANCHES = [
  "M50 44 C38 40 24 30 14.5 19.5",
  "M50 43 C44 32 38 20 33 13.5",
  "M50 42 C50 32 50 22 50 12.5",
  "M50 43 C56 32 62 20 67 13.5",
  "M50 44 C62 40 76 30 85.5 19.5",
  "M47 52 C38 62 30 70 24.5 76",
  "M53 52 C62 62 70 70 75.5 76",
] as const;

const DIAGRAM_LEAVES = [
  { x: 21, y: 27 },
  { x: 41, y: 21 },
  { x: 59, y: 21 },
  { x: 79, y: 27 },
  { x: 35, y: 63 },
  { x: 65, y: 63 },
] as const;

function LittTreeDiagram() {
  return (
    <div className="relative mt-10 aspect-[10/9] overflow-hidden rounded-3xl border border-white/10 bg-[#0D0D0E] sm:aspect-[16/8]">
      {/* Soft green heart-glow behind the canopy — one accent family. */}
      <div
        aria-hidden
        className="absolute inset-0"
        style={{
          background:
            "radial-gradient(circle at 50% 46%, rgba(184,255,46,0.08), transparent 55%)",
        }}
      />
      <svg
        aria-hidden
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        fill="none"
      >
        {/* ground */}
        <path
          d="M28 94.5 H72"
          stroke="rgba(255,255,255,0.10)"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
        />
        {/* roots */}
        <path
          d="M50 86 C44 90 38 92 33 94"
          stroke="rgba(184,255,46,0.35)"
          strokeWidth="1.5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M50 87 C50 91 50 93 50 95"
          stroke="rgba(184,255,46,0.35)"
          strokeWidth="1.5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M50 86 C56 90 62 92 67 94"
          stroke="rgba(184,255,46,0.35)"
          strokeWidth="1.5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {/* trunk */}
        <path
          d="M50 52 C50 64 50 74 50 85"
          stroke="rgba(184,255,46,0.55)"
          strokeWidth="5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {/* branches */}
        {DIAGRAM_BRANCHES.map((d) => (
          <path
            key={d}
            d={d}
            stroke="rgba(184,255,46,0.45)"
            strokeWidth="1.5"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {/* the creative loop, flowing describe → launch */}
        <path
          className="hm-diagram-flow"
          d="M13 17 Q22.5 8 32 11 Q41 6 50 9 Q59 6 68 11 Q77.5 8 87 17"
          stroke="rgba(184,255,46,0.75)"
          strokeWidth="1.5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {/* leaves along the branches */}
      {DIAGRAM_LEAVES.map((leaf) => (
        <span
          key={`${leaf.x}-${leaf.y}`}
          aria-hidden
          className="absolute h-[5px] w-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[rgba(184,255,46,0.55)]"
          style={{ left: `${leaf.x}%`, top: `${leaf.y}%` }}
        />
      ))}
      {/* canopy hub — the workspace everything connects through */}
      <div className="absolute left-1/2 top-[46%] -translate-x-1/2 -translate-y-1/2">
        <div
          aria-hidden
          className="hm-diagram-pulse absolute inset-0 rounded-full border border-[rgba(184,255,46,0.35)]"
        />
        <div className="relative flex h-24 w-24 flex-col items-center justify-center rounded-full border border-[rgba(184,255,46,0.45)] bg-[#101410] text-center sm:h-36 sm:w-36">
          <Sparkles className="text-[var(--hm-green)]" size={20} />
          <p className="mt-1 text-sm font-black leading-tight text-white sm:text-lg">
            LiTT Studio
          </p>
          <p className="text-[10px] font-semibold text-zinc-400 sm:text-xs">
            one workspace
          </p>
        </div>
      </div>
      {/* connected nodes */}
      {DIAGRAM_NODES.map((node) => (
        <div
          key={node.title}
          className="absolute -translate-x-1/2 -translate-y-1/2"
          style={{ left: `${node.x}%`, top: `${node.y}%` }}
        >
          <div className="flex flex-col items-center rounded-2xl border border-white/10 bg-[#101012]/95 px-2.5 py-2 text-center shadow-[0_8px_24px_rgba(0,0,0,0.45)] sm:px-4 sm:py-3">
            <node.icon className="text-[var(--hm-green)]" size={16} />
            <p className="mt-1 whitespace-nowrap text-[13px] font-bold leading-tight text-white sm:text-base">
              {node.title}
            </p>
            <p className="hidden whitespace-nowrap text-xs text-zinc-400 sm:block">
              {node.sub}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

/* ── 2. Platform preview ─────────────────────────────────── */

function PlatformPreviewSection() {
  return (
    <section className="border-b border-white/10 bg-[#0A0A0B]">
      <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
        <MpSectionHead
          kicker="LiTT Studio"
          title={
            <>
              One workspace. <span className="text-[var(--hm-green)]">The whole creative loop.</span>
            </>
          }
          copy="Describe the outcome. Watch the plan, preview, checks, files, and launch happen in one connected loop."
        />
        <LittTreeDiagram />
        <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-xl text-sm leading-relaxed text-zinc-400">
            No mockups and no staged screenshots: the workspace itself is live. Open Studio and see the real
            thing — plan, canvas, code, and preview in one place.
          </p>
          <Link
            href="/studio"
            className="hm-btn-ghost inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
          >
            Explore Studio <ArrowRight size={18} />
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ── 3. Business Services ────────────────────────────────── */

const SERVICE_STEPS = [
  {
    icon: <Mic size={18} />,
    t: "Tell us about your business",
    d: "One sentence is enough: “I’m a roofer in Grand Haven and I want more estimate requests.”",
  },
  {
    icon: <Wand2 size={18} />,
    t: "We build it — you review the live preview",
    d: "We build it and show you a live preview. Click around the real site. Change anything by just telling us.",
  },
  {
    icon: <Rocket size={18} />,
    t: "You approve it, we launch it",
    d: "It goes live at its own web address. Your files, your site — take it anywhere.",
  },
];

const SERVICE_PACKAGES = [
  {
    name: "Starter",
    price: "$50",
    suffix: "one-time",
    d: "One-page site that says who you are, what you do, and how to reach you. Copy included.",
    cta: "Get the Starter",
    href: SERVICE_CHECKOUT_URLS.starter,
  },
  {
    name: "Website",
    price: "$150",
    suffix: "$75 to start, $75 at launch",
    d: "Full small-business site with an estimate/contact form. You see a live preview before the second half is due.",
    cta: "Get the Website",
    href: SERVICE_CHECKOUT_URLS.website,
  },
  {
    name: "Care",
    price: "$20",
    suffix: "/month, optional",
    d: "Edits, updates, and hosting handled. Email us what to change at support@litlabs.net — no mandatory subscription, cancel anytime.",
    cta: "Add Website Care",
    href: SERVICE_CHECKOUT_URLS.care,
  },
  {
    name: "Done-For-You",
    price: "$400",
    suffix: "one-time",
    d: "The full build, hands-off, launched for you — design, copy, build, and launch, live in 3 days.",
    cta: "Book my build",
    href: SERVICE_CHECKOUT_URLS.doneForYou,
  },
];

function BusinessServicesSection() {
  return (
    <section id="business-services" className="mx-auto max-w-[1280px] scroll-mt-24 px-4 py-14 sm:px-6 sm:py-20">
      <MpSectionHead
        kicker="Business Services"
        title={
          <>
            Need it built for you? <span className="text-[var(--hm-green)]">We do that too.</span>
          </>
        }
        copy="Real, live websites for small businesses — written, designed, checked, and launched. You approve everything before it goes live."
      />

      <div className="mt-10 grid gap-3 md:grid-cols-3">
        {SERVICE_STEPS.map((s, idx) => (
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

      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {SERVICE_PACKAGES.map((p) => (
          <article
            key={p.name}
            className="hm-card-hover flex flex-col rounded-3xl border border-white/10 bg-[var(--hm-surface)] p-6"
          >
            <p className="hm-mono text-[11px] font-bold uppercase tracking-[0.22em] text-zinc-400">{p.name}</p>
            <p className="mt-3 text-4xl font-black">
              {p.price} <span className="text-sm font-bold text-zinc-400">{p.suffix}</span>
            </p>
            <p className="mt-3 flex-1 text-sm leading-relaxed text-zinc-400">{p.d}</p>
            <a
              href={p.href}
              target="_blank"
              rel="noreferrer"
              onClick={() => track("hero_cta_click", { source: `homepage_services_${p.name}` })}
              className="hm-btn-ghost mt-6 inline-flex items-center justify-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
            >
              {p.cta} <ArrowUpRight size={16} />
            </a>
            <p className="mt-3 text-center text-[11px] leading-5 text-zinc-400">
              By paying, you agree to{" "}
              <Link href="/agreement" className="hm-terms-link">
                these terms
              </Link>
              .
            </p>
          </article>
        ))}
      </div>

      <p className="mt-8 text-center text-sm font-semibold text-zinc-300">
        Full refund any time before you approve your preview. If we can’t deliver what we promised, full
        refund — no fine print.
      </p>
      <div className="mt-6 text-center">
        <Link
          href="/pricing#business-services"
          className="hm-btn-primary inline-flex items-center gap-2 rounded-full bg-[var(--hm-green)] px-6 py-3.5 font-black text-black"
        >
          Get a Website Built for You <ArrowRight size={18} />
        </Link>
        <p className="mt-4 text-xs text-zinc-500">
          Questions first? Email{" "}
          <a href="mailto:support@litlabs.net" className="font-bold text-[var(--hm-green)] underline-offset-2 hover:underline">
            support@litlabs.net
          </a>
          .
        </p>
      </div>
    </section>
  );
}

/* ── 4. AI capabilities ──────────────────────────────────── */

function CapabilitiesSection() {
  const cards = [
    {
      icon: <Braces />,
      t: "LiTT Studio",
      d: "Turn a plain-language brief into working sites, apps, and dashboards — with a live preview while it builds.",
    },
    {
      icon: <MessageSquare />,
      t: "LiTT AI",
      d: "Chat, create, analyze, and solve problems with your project’s full context — files, history, and goals included.",
    },
    {
      icon: <ShieldCheck />,
      t: "Quality + control",
      d: "Every build is checked before it goes live, approvals come before anything ships, and you can export your files and leave anytime.",
    },
  ];
  return (
    <section className="border-y border-white/10 bg-[#0A0A0B]">
      <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
        <MpSectionHead
          kicker="AI capabilities"
          title={
            <>
              The platform behind <span className="text-[var(--hm-green)]">both paths.</span>
            </>
          }
        />
        <div className="mt-10 grid gap-4 md:grid-cols-3">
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

/* ── 5. Project showcase — verified live builds only ─────── */

type ShowcaseBuild = {
  name: string;
  trade: string;
  location: string;
  /** Accurate label: "Example build" or "Preview build" — never blurred. */
  label: "Example build" | "Preview build";
  blurb: string;
  url: string;
  /** Real capture of the live site's hero, taken from the site itself. */
  screenshot: string;
};

/**
 * One featured example per business category (Larry's ruling):
 * no category repeats and no empty sections. To feature a new
 * category, add one entry here when a real demo exists for it
 * (plus its hero capture in public/showcase/). Rule: only
 * verified, currently-live builds appear, each labeled
 * accurately - example builds and preview builds are not
 * customer work and are never labeled as such. Duplicate
 * roofing demos stay live at their own addresses; they are
 * simply not all featured here.
 */
type ShowcaseCategory = {
  category: string;
  build: ShowcaseBuild;
};

const SHOWCASE_CATEGORIES: ShowcaseCategory[] = [
  {
    category: "Roofing",
    build: {
      name: "AAA Roofing LLC",
      trade: "Roofing",
      location: "Spring Lake, Michigan",
      label: "Preview build",
      blurb:
        "A preview build for a Spring Lake roofing company: services, the towns it serves, click-to-call, and a quote form — a simple, professional one-visit read.",
      url: "https://litt-preview-aaa-roofing.netlify.app/",
      screenshot: "/showcase/aaa-roofing.png",
    },
  },
  {
    category: "Plumbing",
    build: {
      name: "Affordable Plumbing & Drain Cleaning",
      trade: "Plumbing & drain cleaning",
      location: "Grand Haven, Michigan",
      label: "Preview build",
      blurb:
        "A preview build for a Grand Haven plumbing and drain-cleaning company: services laid out plainly, service area, and a working quote form.",
      url: "https://litt-preview-affordable-plumbing.netlify.app/",
      screenshot: "/showcase/affordable-plumbing.png",
    },
  },
  {
    category: "Heating & Cooling",
    build: {
      name: "Dyer & Deweerd Heating & Cooling",
      trade: "Heating & cooling (HVAC)",
      location: "Grand Haven, Michigan",
      label: "Preview build",
      blurb:
        "A preview build for a Grand Haven heating and cooling company: a photo-led hero, heating and cooling services, service area, and a working quote form.",
      url: "https://litt-preview-dyer-deweerd.netlify.app/",
      screenshot: "/showcase/dyer-deweerd-hvac.png",
    },
  },
  {
    category: "Construction",
    build: {
      name: "Murphy Construction",
      trade: "Construction",
      location: "Grand Haven, Michigan",
      label: "Preview build",
      blurb:
        "A preview build for a Grand Haven construction company: services up front, service area, and a working quote form.",
      url: "https://litt-preview-murphy-construction.netlify.app/",
      screenshot: "/showcase/murphy-construction.png",
    },
  },
  {
    category: "Cleaning & Maintenance",
    build: {
      name: "Sterling Maintenance",
      trade: "Roof cleaning & exterior services",
      location: "Grand Haven, Michigan",
      label: "Preview build",
      blurb:
        "A preview build for a local roof-cleaning company: a photo-led hero, image-topped service cards, process, service area, and a working quote form.",
      url: "https://litt-preview-sterling-maintenance.netlify.app/",
      screenshot: "/showcase/hero-sterling-maintenance.jpg",
    },
  },
];

function ShowcaseCard({ build, lead = false }: { build: ShowcaseBuild; lead?: boolean }) {
  return (
    <article
      className={`hm-card-hover flex flex-col overflow-hidden rounded-3xl border border-white/10 bg-[var(--hm-surface)] ${
        lead ? "lg:col-span-2" : ""
      }`}
    >
      <div className={`relative w-full overflow-hidden ${lead ? "aspect-[16/7]" : "aspect-[16/9]"}`}>
        <Image
          src={build.screenshot}
          alt={`${build.name} — live site hero`}
          fill
          sizes={lead ? "(max-width: 1024px) 100vw, 840px" : "(max-width: 1024px) 100vw, 420px"}
          className="object-cover object-top"
        />
      </div>
      <div className="flex flex-1 flex-col p-6">
        <div className="flex items-center gap-2">
          <MpPill tone={build.label === "Example build" ? "green" : "purple"}>
            <Building2 size={13} /> {build.label}
          </MpPill>
          <span className="hm-mono text-[10px] uppercase tracking-widest text-zinc-500">{build.location}</span>
        </div>
        <h3 className="mt-3 text-2xl font-black leading-tight">{build.name}</h3>
        <p className="hm-mono mt-1 text-[11px] uppercase tracking-[0.18em] text-zinc-500">{build.trade}</p>
        <p className="mt-3 flex-1 text-sm leading-relaxed text-zinc-400">{build.blurb}</p>
        <a
          href={build.url}
          target="_blank"
          rel="noreferrer"
          className="hm-btn-ghost mt-5 inline-flex items-center gap-2 self-start rounded-full border border-white/20 px-5 py-3 font-bold"
        >
          Visit the live site <ArrowUpRight size={18} />
        </a>
      </div>
    </article>
  );
}

function ShowcaseSection() {
  return (
    <section id="showcase" className="mx-auto max-w-[1280px] scroll-mt-24 px-4 py-14 sm:px-6 sm:py-20">
      <MpSectionHead
        kicker="Project showcase"
        title={
          <>
            Real projects. <span className="text-[var(--hm-green)]">Real possibilities.</span>
          </>
        }
        copy="One featured example per business category. Only verified, currently-live builds appear here, and each one is labeled accurately — an example build or a preview build, never blurred. Every image is a real capture of the live site it links to."
      />
      <div className="mt-10 grid gap-x-4 gap-y-10 md:grid-cols-2">
        {SHOWCASE_CATEGORIES.map(({ category, build }, i) => (
          <div key={category} className={i === 0 ? "md:col-span-2" : ""}>
            <div className="mb-4 flex items-center gap-3">
              <h3 className="hm-mono text-xs font-bold uppercase tracking-[0.22em] text-[var(--hm-green)]">
                {category}
              </h3>
              <span aria-hidden="true" className="h-px flex-1 bg-white/10" />
            </div>
            <ShowcaseCard build={build} lead={i === 0} />
          </div>
        ))}
      </div>
    </section>
  );
}

/* ── 6. LiTT CLI — coming soon until it qualifies ────────── */

function CliSection() {
  return (
    <section className="border-y border-white/10 bg-[#0A0A0B]">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-6 px-4 py-14 sm:px-6 sm:py-16">
        <div className="max-w-2xl">
          <div className="flex flex-wrap items-center gap-2">
            <span className="hm-mono text-[11px] font-bold uppercase tracking-[0.22em] text-[var(--hm-green)]">
              LiTT CLI
            </span>
            <MpPill tone="purple">Coming soon</MpPill>
          </div>
          <h2 className="mt-3 text-[clamp(1.85rem,5vw,3rem)] font-bold leading-[0.98] tracking-tight">
            Take LiTT with you.
          </h2>
          <p className="mt-3 text-base leading-relaxed text-[#B9B9C0]">
            AI-powered development in your terminal. Work local, stay in flow. The CLI is in qualification
            now — it ships when it passes, and until then this section makes no feature claims.
          </p>
        </div>
        <Link
          href="/cli"
          className="hm-btn-ghost inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
        >
          Read the CLI docs <ArrowRight size={18} />
        </Link>
      </div>
    </section>
  );
}

/* ── 7. Pricing — two blocks, never mixed ────────────────── */

const PLATFORM_PLANS = [
  { name: "Starter", price: "Free", suffix: "$0 forever" },
  { name: "Creator Lite", price: "$9.99", suffix: "/month" },
  { name: "Creator", price: "$19.99", suffix: "/month" },
  { name: "Pro Builder", price: "$39.99", suffix: "/month" },
];

function PricingSection() {
  return (
    <section className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
      <div>
        <MpSectionHead
          kicker="Platform plans — for builders"
          title="Build and preview free. Publish from $9.99 a month."
          copy="LiTTBits pay for billable AI actions — chat, builds, media, and runtime. A build that fails costs 0 LiTTBits. Every plan includes a live preview link; Creator Lite and up publish your site to a real address on litlabs.net. Custom domains are coming soon."
        />
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {PLATFORM_PLANS.map((p) => (
            <div key={p.name} className="rounded-3xl border border-white/10 bg-[var(--hm-surface)] p-6">
              <p className="hm-mono text-[11px] font-bold uppercase tracking-[0.22em] text-zinc-400">{p.name}</p>
              <p className="mt-3 text-3xl font-black">
                {p.price} <span className="text-sm font-bold text-zinc-400">{p.suffix}</span>
              </p>
            </div>
          ))}
        </div>
        <Link
          href="/pricing"
          className="hm-btn-ghost mt-6 inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
        >
          See full platform pricing <ArrowRight size={18} />
        </Link>
      </div>

      <div className="mt-16 border-t border-white/10 pt-12">
        <MpSectionHead
          kicker="Business Services — for businesses"
          title="Or have it built for you."
          copy="Separate from the platform plans: these are our team building your site, at flat prices — $50 Starter, $150 Website ($75 to start, $75 at launch), $20/mo optional Care, $400 Done-For-You. No mandatory subscriptions, no hidden fees."
        />
        <Link
          href="/pricing#business-services"
          className="hm-btn-ghost mt-6 inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-bold"
        >
          See Business Services pricing <ArrowRight size={18} />
        </Link>
      </div>
    </section>
  );
}

/* ── 8. FAQ + final CTA ──────────────────────────────────── */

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
    <section className="border-t border-white/10 bg-[#0A0A0B]">
      <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-6 sm:py-20">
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

        <div className="hm-noise relative mt-14 overflow-hidden rounded-[2rem] border border-[var(--hm-green)]/30 bg-[#0c0f06] px-5 py-12 text-center sm:px-8 sm:py-16">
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
              Start Building
            </Link>
            <a
              href="#business-services"
              className="hm-btn-ghost rounded-full border border-white/20 px-7 py-3.5 font-bold"
            >
              Get a Website Built for You
            </a>
          </div>
          <p className="hm-mono mt-5 text-[10px] uppercase tracking-[0.2em] text-zinc-500">
            No credit card required • Starter is free
          </p>
        </div>
      </div>
    </section>
  );
}

function LandingPage() {
  return (
    <main id="main-content" className="litt-home-mockup min-h-dvh overflow-x-clip text-white">
      <HeroSection />
      <PlatformPreviewSection />
      <BusinessServicesSection />
      <CapabilitiesSection />
      <ShowcaseSection />
      <CliSection />
      <PricingSection />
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
