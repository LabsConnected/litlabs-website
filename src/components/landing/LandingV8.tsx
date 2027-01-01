"use client";

/**
 * Landing V8 (settled direction, 2026-12-31 / 2027-01-01).
 *
 * Section order: Hero/draft builder -> Pricing -> Website services ->
 * Before/after -> See the real platform -> Contact -> FAQ -> Final CTA.
 * (Header and footer come from the marketing layout, which keeps the
 * signed-in "Open Studio" routing and Privacy/Terms/support links.)
 *
 * Truth rules:
 * - Platform prices come from src/config/plans.ts, the same config
 *   /pricing renders, so the two surfaces cannot drift.
 * - Website-service prices below are PROPOSED PILOT prices, labeled
 *   as not live offers yet, with quote-only calls to action. There is
 *   no checkout link for them on this page.
 * - The hero draft is an illustrative demo made in the browser. It is
 *   saved in this browser (localStorage) and can be downloaded. It is
 *   not a live AI build and says so.
 * - No invented testimonials, logos, or numbers.
 * - The LiTT avatar appears exactly once, small, beside the hero prompt.
 */

import Image from "next/image";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Download, RotateCcw, Sparkles } from "lucide-react";
import { track } from "@/lib/analytics";
import { PLANS, formatPrice, type PlanId } from "@/config/plans";
import SmartLink from "@/components/marketing/SmartLink";

const DRAFT_STORAGE_KEY = "litt-landing-v8-draft";

/** Every anchored section clears the fixed 68px header. */
const sectionStyle = { scrollMarginTop: 104 } as const;

type DraftStyleId = "warm" | "bold" | "clean";

const DRAFT_STYLES: Record<
  DraftStyleId,
  { label: string; bg: string; panel: string; ink: string; muted: string; accent: string; align: string }
> = {
  warm: {
    label: "Warm",
    bg: "#2a1608",
    panel: "#fff7ed",
    ink: "#431407",
    muted: "#9a3412",
    accent: "#ea580c",
    align: "text-left items-start",
  },
  bold: {
    label: "Bold",
    bg: "#160a2e",
    panel: "#1e103f",
    ink: "#ffffff",
    muted: "#c4b5fd",
    accent: "#b6ff4a",
    align: "text-center items-center",
  },
  clean: {
    label: "Clean",
    bg: "#0b1f1a",
    panel: "#ffffff",
    ink: "#0f172a",
    muted: "#475569",
    accent: "#0c5a26",
    align: "text-left items-start",
  },
};

const EXAMPLE_CHIPS = [
  "A bakery with a menu and hours",
  "A roofing company in Michigan",
  "A hair salon with booking",
  "A lawn care service",
] as const;

function draftHeadline(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, " ");
  if (!clean) return "Your business, online.";
  const short = clean.length > 64 ? `${clean.slice(0, 64).trim()}…` : clean;
  return short.charAt(0).toUpperCase() + short.slice(1);
}

function draftServices(prompt: string): string[] {
  const p = prompt.toLowerCase();
  if (p.includes("bakery") || p.includes("bread") || p.includes("cake")) {
    return ["Fresh bread", "Cakes to order", "Coffee and treats"];
  }
  if (p.includes("roof")) return ["Roof repair", "New roofs", "Free checks"];
  if (p.includes("salon") || p.includes("hair")) return ["Hair cuts", "Color", "Book a visit"];
  if (p.includes("lawn") || p.includes("yard")) return ["Mowing", "Clean-ups", "Snow help"];
  return ["What we do", "Prices", "How to reach us"];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

type SavedDraft = { prompt: string; style: DraftStyleId };

export default function LandingV8() {
  const [prompt, setPrompt] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [styleId, setStyleId] = useState<DraftStyleId>("bold");
  const [draftMade, setDraftMade] = useState(false);
  const [quotePackage, setQuotePackage] = useState("Starter — $100 one page");
  const [compare, setCompare] = useState(55);
  const previewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    track("homepage_view");
    try {
      const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as SavedDraft;
        if (saved && typeof saved.prompt === "string" && saved.prompt) {
          setPrompt(saved.prompt);
          setDraftPrompt(saved.prompt);
          if (saved.style in DRAFT_STYLES) setStyleId(saved.style);
          setDraftMade(true);
        }
      }
    } catch {
      // A blocked or full storage must never break the page.
    }
  }, []);

  const saveDraft = (nextPrompt: string, nextStyle: DraftStyleId) => {
    try {
      window.localStorage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({ prompt: nextPrompt, style: nextStyle } satisfies SavedDraft),
      );
    } catch {
      // See above.
    }
  };

  const makeDraft = () => {
    const value = prompt.trim() || EXAMPLE_CHIPS[1];
    setPrompt(value);
    setDraftPrompt(value);
    setDraftMade(true);
    saveDraft(value, styleId);
    track("hero_cta_click", { source: "landing_v8_draft" });
  };

  const pickStyle = (next: DraftStyleId) => {
    setStyleId(next);
    if (draftMade) saveDraft(draftPrompt, next);
  };

  const resetDraft = () => {
    setPrompt("");
    setDraftPrompt("");
    setDraftMade(false);
    try {
      window.localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // See above.
    }
  };

  const downloadDraft = () => {
    const chosen = DRAFT_STYLES[styleId];
    const headline = escapeHtml(draftHeadline(draftPrompt));
    const items = draftServices(draftPrompt)
      .map((item) => `      <li>${escapeHtml(item)}</li>`)
      .join("\n");
    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${headline} — LiTT draft</title>
<style>
  body { background: ${chosen.bg}; color: ${chosen.ink}; font-family: system-ui, sans-serif; margin: 0; padding: 24px; }
  main { background: ${chosen.panel}; border-radius: ${styleId === "bold" ? "32px" : "16px"}; padding: 24px; text-align: ${styleId === "bold" ? "center" : "left"}; }
  a { color: ${chosen.accent}; font-weight: 700; }
  p { color: ${chosen.muted}; }
  h1, h2 { color: ${chosen.ink}; }
</style></head>
<body>
<main>
  <p><em>Illustrative demo draft made on litlabs.net (${chosen.label} style). Sample words only — not a live site.</em></p>
  <nav>
    <a href="#draft-home">Home</a> · <a href="#draft-services">Services</a> ·
    <a href="#draft-contact">Contact</a>
  </nav>
  <section id="draft-home"><h1>${headline}</h1>
  <p>Tell people what you do, in plain words.</p></section>
  <section id="draft-services"><h2>What we do</h2><ul>
${items}
  </ul></section>
  <section id="draft-contact"><h2>Talk to us</h2>
  <p>Add your phone and email here.</p></section>
</main>
</body>
</html>
`;
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "litt-draft.html";
    link.click();
    URL.revokeObjectURL(url);
  };

  /** In-draft links stay inside the draft. They never leave this page. */
  const jumpInDraft = (event: React.MouseEvent<HTMLAnchorElement>, id: string) => {
    event.preventDefault();
    const container = previewRef.current;
    const target = container?.querySelector<HTMLElement>(`#${id}`);
    if (!container || !target) return;
    // Scroll only the preview box. scrollIntoView would also scroll
    // every scrollable ancestor, moving the whole landing page.
    const top =
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    container.scrollTo({ top, behavior: "smooth" });
  };

  const style = DRAFT_STYLES[styleId];
  const headline = useMemo(() => draftHeadline(draftPrompt), [draftPrompt]);
  const services = useMemo(() => draftServices(draftPrompt), [draftPrompt]);

  const planCards: {
    id: PlanId;
    plain: string;
    points: string[];
    cta: string;
    href: string;
    highlight?: boolean;
  }[] = [
    {
      id: "starter",
      plain: "Try LiTT. See a preview of your site.",
      points: ["Free to start", "1 project", "Preview only — not live yet"],
      cta: "Start free",
      href: "/register",
    },
    {
      id: "creator_lite",
      plain: "The first paid plan. Put your site live.",
      points: ["Publish your site live", "3 projects", "Keep projects private"],
      cta: "Choose Creator Lite",
      href: "/pricing?plan=creator_lite",
      highlight: true,
    },
    {
      id: "creator_beta",
      plain: "More room, plus voice and research help.",
      points: ["Publish your site live", "5 projects", "Voice mode"],
      cta: "Choose Creator Beta",
      href: "/pricing?plan=creator_beta",
    },
    {
      id: "pro_builder_beta",
      plain: "The most room and the strongest tools.",
      points: ["Publish your site live", "25 projects", "Best build tools"],
      cta: "Choose Pro Builder",
      href: "/pricing?plan=pro_builder_beta",
    },
  ];

  const serviceCards = [
    {
      name: "Starter",
      price: "$100",
      unit: "one page",
      points: ["One page about your business", "Words and pictures set up", "Two rounds of changes"],
      quote: "Starter — $100 one page",
    },
    {
      name: "Business",
      price: "$200",
      unit: "up to 3 pages",
      points: ["Up to three pages", "Words and pictures set up", "Two rounds of changes"],
      quote: "Business — $200 up to 3 pages",
    },
    {
      name: "Care",
      price: "$29",
      unit: "per month",
      points: ["Hosting handled", "30 minutes of updates a month", "Cancel any time"],
      quote: "Care — $29 per month",
    },
  ];

  const faqs = [
    ["Do I need code?", "No. Tell LiTT what you want."],
    ["Is it free?", "Yes to start. Publish from $9.99/month."],
    [
      "What happens to my draft?",
      "It is saved in this browser. You can download it. After you sign up, you can keep going in Studio.",
    ],
    ["Can I cancel or download my work?", "Yes. Cancel anytime. Download your work."],
    ["Can you build it for me?", "Yes. Ask for a quote first."],
    ["Need help?", "Email support@litlabs.net."],
  ] as const;

  const btnPrimary =
    "inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full bg-[#b6ff4a] px-6 py-3 font-black text-black transition motion-safe:hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b6ff4a]";
  const btnGhost =
    "inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full border border-white/25 px-6 py-3 font-bold text-white transition motion-safe:hover:border-white/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white";
  const wrap = "mx-auto w-full max-w-[1200px] px-4 sm:px-6";
  const kicker = "text-xs font-black uppercase tracking-[0.22em] text-[#b6ff4a]";
  const h2 = "mt-3 text-[clamp(1.9rem,5vw,3rem)] font-black leading-[1.02] tracking-tight text-white";
  const lead = "mt-4 max-w-2xl text-base leading-relaxed text-zinc-300 sm:text-lg";

  return (
    <main id="main-content" className="min-h-dvh overflow-x-clip bg-[#12081f] text-white">
      {/* ── Hero / draft builder ─────────────────────────────── */}
      <section id="draft-builder" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} pb-14 pt-28 sm:pt-32 lg:pb-20`}>
          <p className={kicker}>LiTT by LiTTree LabStudios</p>
          <h1 className="mt-4 max-w-3xl text-[clamp(2.6rem,8vw,5rem)] font-black leading-[0.95] tracking-tight">
            Tell LiTT what you want. <span className="text-[#b6ff4a]">Get a website.</span>
          </h1>
          <p className={lead}>
            Say it in plain words. LiTT makes a draft you can see, change, and publish. No code
            needed.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/register" className={btnPrimary} onClick={() => track("hero_cta_click", { source: "landing_v8_hero" })}>
              Start free <ArrowRight size={18} aria-hidden />
            </Link>
            <a href="#pricing" className={btnGhost}>
              Publish from $9.99/mo
            </a>
          </div>

          <div className="mt-10 grid gap-6 lg:grid-cols-2 lg:items-start">
            <div className="min-w-0 rounded-3xl border border-white/12 bg-white/[0.04] p-5 sm:p-6">
              <div className="flex items-start gap-4">
                <Image
                  src="/brand/litt-robot-avatar-96.png"
                  alt="LiTT avatar"
                  width={56}
                  height={56}
                  className="h-14 w-14 shrink-0 rounded-full border border-[#b6ff4a]/40 object-cover"
                />
                <div className="min-w-0 flex-1">
                  <label htmlFor="landing-v8-prompt" className="text-base font-black">
                    What should your site be?
                  </label>
                  <textarea
                    id="landing-v8-prompt"
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    rows={3}
                    placeholder="A bakery with a menu and hours"
                    className="mt-2 w-full min-w-0 rounded-2xl border border-white/20 bg-black/40 px-4 py-3 text-base text-white placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
                  />
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2" aria-label="Example ideas">
                {EXAMPLE_CHIPS.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => setPrompt(chip)}
                    className="min-h-[44px] rounded-full border border-white/20 px-4 py-2 text-sm font-semibold text-zinc-200 transition motion-safe:hover:border-[#b6ff4a]/60 focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
                  >
                    {chip}
                  </button>
                ))}
              </div>
              <div className="mt-5 flex flex-wrap gap-3">
                <button type="button" onClick={makeDraft} className={btnPrimary}>
                  <Sparkles size={18} aria-hidden /> Create free draft
                </button>
                {draftMade ? (
                  <button type="button" onClick={resetDraft} className={btnGhost}>
                    <RotateCcw size={16} aria-hidden /> Start over
                  </button>
                ) : null}
              </div>
              <p className="mt-4 text-sm leading-relaxed text-zinc-400">
                This draft is an illustrative demo made right here in your browser. It is saved in
                this browser, and you can download it. Sign up free to build the real site in
                Studio.
              </p>
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2" aria-label="Draft style">
                {(Object.keys(DRAFT_STYLES) as DraftStyleId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={styleId === id}
                    onClick={() => pickStyle(id)}
                    className={`min-h-[44px] rounded-full px-5 py-2 text-sm font-black focus-visible:outline-2 focus-visible:outline-[#b6ff4a] ${
                      styleId === id
                        ? "bg-[#b6ff4a] text-black"
                        : "border border-white/25 text-white"
                    }`}
                  >
                    {DRAFT_STYLES[id].label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={downloadDraft}
                  disabled={!draftMade}
                  className="ml-auto inline-flex min-h-[44px] items-center gap-2 rounded-full border border-white/25 px-5 py-2 text-sm font-bold text-white disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
                >
                  <Download size={16} aria-hidden /> Download draft
                </button>
              </div>

              <div
                id="draft-preview"
                ref={previewRef}
                style={sectionStyle}
                className="mt-4 max-h-[560px] overflow-y-auto rounded-3xl border border-white/15"
                aria-label="Illustrative demo draft preview"
              >
                <div style={{ backgroundColor: style.bg }} className="p-3 sm:p-4">
                  <p className="pb-3 text-center text-xs font-black uppercase tracking-[0.18em] text-white/80">
                    Illustrative demo — sample words and photo
                  </p>
                  <div
                    style={{ backgroundColor: style.panel, color: style.ink }}
                    className={`overflow-hidden ${styleId === "bold" ? "rounded-[2rem]" : "rounded-xl"}`}
                  >
                    {/* Group, not a nav element: this is a mock site inside the
                        illustrative draft, so it must not add a second
                        navigation landmark beside the header's primary
                        navigation (broke Playwright nav strict mode). */}
                    <div
                      role="group"
                      className="flex flex-wrap gap-1 border-b border-black/10 px-4 py-2 text-sm font-bold"
                      aria-label="Draft site links"
                    >
                      {[
                        ["Home", "draft-home"],
                        ["Services", "draft-services"],
                        ["Contact", "draft-contact"],
                      ].map(([label, id]) => (
                        <a
                          key={id}
                          href={`#${id}`}
                          onClick={(event) => jumpInDraft(event, id)}
                          className="inline-flex min-h-[44px] items-center rounded-full px-3 underline-offset-4 hover:underline focus-visible:outline-2"
                          style={{ color: style.accent }}
                        >
                          {label}
                        </a>
                      ))}
                    </div>
                    <section id="draft-home" style={sectionStyle} className={`flex flex-col px-5 py-6 ${style.align}`}>
                      <div className="relative aspect-[16/8] w-full overflow-hidden rounded-2xl">
                        <Image
                          src="/showcase/hero-grand-haven-roofing.jpg"
                          alt="Sample photo in the illustrative demo draft"
                          fill
                          sizes="(max-width: 1024px) 100vw, 560px"
                          className="object-cover"
                        />
                      </div>
                      <h3 className="mt-5 break-words text-3xl font-black leading-tight">
                        {draftMade ? headline : "Your business, online."}
                      </h3>
                      <p className="mt-2 max-w-md break-words" style={{ color: style.muted }}>
                        {draftMade
                          ? "Tell people what you do, in plain words. Add your hours, your prices, and how to reach you."
                          : "Type your idea, then tap Create free draft to see it here."}
                      </p>
                    </section>
                    <section id="draft-services" style={sectionStyle} className="px-5 py-6">
                      <h4 className="text-xl font-black">What we do</h4>
                      <ul className="mt-3 grid gap-3 sm:grid-cols-3">
                        {services.map((item) => (
                          <li
                            key={item}
                            className="rounded-2xl border border-black/10 p-4 font-bold"
                            style={{ borderTop: `4px solid ${style.accent}` }}
                          >
                            {item}
                          </li>
                        ))}
                      </ul>
                    </section>
                    <section id="draft-contact" style={sectionStyle} className="px-5 pb-8 pt-2">
                      <h4 className="text-xl font-black">Talk to us</h4>
                      <p className="mt-2" style={{ color: style.muted }}>
                        Add your phone and email here. Sample words only — nothing here is a real
                        business.
                      </p>
                    </section>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── Pricing (platform plans first) ───────────────────── */}
      <section id="pricing" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>Pricing</p>
          <h2 className={h2}>Start free. Publish from $9.99 a month.</h2>
          <p className={lead}>Free shows you a preview. A paid plan puts your site live.</p>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {planCards.map((card) => {
              const plan = PLANS[card.id];
              return (
                <article
                  key={card.id}
                  className={`flex min-w-0 flex-col rounded-3xl border p-6 ${
                    card.highlight
                      ? "border-[#b6ff4a] bg-[#b6ff4a]/[0.07] shadow-[0_0_0_1px_#b6ff4a]"
                      : "border-white/12 bg-white/[0.03]"
                  }`}
                >
                  {card.highlight ? (
                    <p className="mb-3 self-start rounded-full bg-[#b6ff4a] px-3 py-1 text-xs font-black text-black">
                      First paid plan — publish live
                    </p>
                  ) : null}
                  <h3 className="text-xl font-black">{plan.name}</h3>
                  <p className="mt-3 text-4xl font-black">
                    {formatPrice(plan.default_price)}
                    {plan.default_price ? (
                      <span className="text-base font-bold text-zinc-400">/month</span>
                    ) : null}
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-zinc-300">{card.plain}</p>
                  <ul className="mt-4 grid gap-2 text-sm text-zinc-200">
                    {card.points.map((point) => (
                      <li key={point} className="flex gap-2">
                        <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-[#b6ff4a]" />
                        <span>{point}</span>
                      </li>
                    ))}
                  </ul>
                  <Link
                    href={card.href}
                    className={`${card.highlight ? btnPrimary : btnGhost} mt-6 w-full`}
                  >
                    {card.cta}
                  </Link>
                </article>
              );
            })}
          </div>
          <p className="mt-6 text-sm text-zinc-400">
            Cancel anytime. Your work stays yours — download it whenever you want.{" "}
            <Link href="/pricing" className="font-bold text-white underline underline-offset-4">
              See full pricing
            </Link>
          </p>
        </div>
      </section>

      {/* ── Website services (proposed pilot, quote only) ────── */}
      <section id="business-services" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>Website services</p>
          <h2 className={h2}>Want us to build it for you?</h2>
          <p className={lead}>
            <strong className="text-white">
              Proposed pilot prices — not live offers yet.
            </strong>{" "}
            Ask for a quote first. There is no checkout for these yet, and no price is final until
            we agree it with you in writing.
          </p>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {serviceCards.map((card) => (
              <article
                key={card.name}
                className="flex min-w-0 flex-col rounded-3xl border border-white/12 bg-white/[0.03] p-6"
              >
                <p className="self-start rounded-full border border-amber-300/50 px-3 py-1 text-xs font-black uppercase tracking-wide text-amber-200">
                  Proposed pilot
                </p>
                <h3 className="mt-4 text-xl font-black">{card.name}</h3>
                <p className="mt-3 text-4xl font-black">
                  {card.price}
                  <span className="ml-2 text-base font-bold text-zinc-400">{card.unit}</span>
                </p>
                <ul className="mt-4 grid gap-2 text-sm text-zinc-200">
                  {card.points.map((point) => (
                    <li key={point} className="flex gap-2">
                      <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-[#b6ff4a]" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
                <a
                  href="#contact"
                  onClick={() => setQuotePackage(card.quote)}
                  className={`${btnGhost} mt-6 w-full`}
                >
                  Ask for a quote
                </a>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ── Before / after ───────────────────────────────────── */}
      <section id="before-after" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>Before and after</p>
          <h2 className={h2}>From plain words to a real page.</h2>
          <p className={lead}>Move the slider. This is an illustrative demo, not a customer site.</p>
          <div className="mt-10 grid overflow-hidden rounded-3xl border border-white/15">
            <div className="col-start-1 row-start-1 bg-zinc-100 p-6 text-zinc-700 sm:p-10">
              <p className="text-xs font-black uppercase tracking-[0.18em]">Before</p>
              <p className="mt-3 max-w-md text-lg">
                “We fix roofs. Call us sometime. We are in Michigan.”
              </p>
            </div>
            <div
              className="col-start-1 row-start-1 bg-[#1e103f] p-6 sm:p-10"
              style={{ clipPath: `inset(0 ${100 - compare}% 0 0)` }}
            >
              <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b6ff4a]">After</p>
              <p className="mt-3 max-w-md text-2xl font-black leading-tight sm:text-3xl">
                Roof repair in Michigan. <span className="text-[#b6ff4a]">Free checks.</span>
              </p>
              <p className="mt-2 max-w-md text-zinc-300">
                Clear words. Clear next step. Easy to read on a phone.
              </p>
            </div>
          </div>
          <label className="mt-5 block text-sm font-bold" htmlFor="landing-v8-compare">
            Compare before and after
          </label>
          <input
            id="landing-v8-compare"
            type="range"
            min={0}
            max={100}
            value={compare}
            onChange={(event) => setCompare(Number(event.target.value))}
            aria-valuetext={`${compare}% of the after example shown`}
            className="mt-2 min-h-[44px] w-full accent-[#b6ff4a]"
          />
        </div>
      </section>

      {/* ── See the real platform ────────────────────────────── */}
      <section id="real-platform" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>See the real platform</p>
          <h2 className={h2}>One place to talk, build, and publish.</h2>
          <p className={lead}>
            This site is built with LiTT. Open Studio to build yours, chat with LiTT, or take LiTT
            to your computer with the CLI.
          </p>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {[
              {
                title: "Studio",
                copy: "Describe your site. See it. Change it by talking. Publish it.",
                cta: "Open Studio",
                href: "/studio",
                smart: true,
              },
              {
                title: "AI Chat",
                copy: "Ask questions and plan your site in plain words.",
                cta: "Open AI Chat",
                href: "/chat",
                smart: false,
              },
              {
                title: "LiTT CLI",
                copy: "Use LiTT in your terminal. Published on npm today.",
                cta: "Get the CLI",
                href: "/cli",
                smart: false,
              },
            ].map((card) => (
              <article
                key={card.title}
                className="flex min-w-0 flex-col rounded-3xl border border-white/12 bg-white/[0.03] p-6"
              >
                <h3 className="text-xl font-black">{card.title}</h3>
                <p className="mt-3 flex-1 text-sm leading-relaxed text-zinc-300">{card.copy}</p>
                {card.smart ? (
                  <SmartLink href={card.href} signedOutHref="/register" className={`${btnGhost} mt-6 self-start`}>
                    {card.cta} <ArrowRight size={16} aria-hidden />
                  </SmartLink>
                ) : (
                  <Link href={card.href} className={`${btnGhost} mt-6 self-start`}>
                    {card.cta} <ArrowRight size={16} aria-hidden />
                  </Link>
                )}
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ── Contact / quote ──────────────────────────────────── */}
      <section id="contact" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>Contact</p>
          <h2 className={h2}>Ask for a quote.</h2>
          <p className={lead}>
            Pick what you want, write a few words, and send. This opens your email app, addressed
            to support@litlabs.net. Nothing is sent until you tap send in your email app.
          </p>
          <form
            action="mailto:support@litlabs.net"
            method="post"
            encType="text/plain"
            className="mt-8 grid max-w-2xl gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const subject = encodeURIComponent(`Quote request: ${quotePackage}`);
              const body = encodeURIComponent(
                `Package: ${quotePackage} (proposed pilot price — not a live offer yet)\n` +
                  `Name: ${String(data.get("name") ?? "")}\n` +
                  `About my site: ${String(data.get("about") ?? "")}`,
              );
              window.location.href = `mailto:support@litlabs.net?subject=${subject}&body=${body}`;
            }}
          >
            <div>
              <label htmlFor="landing-v8-package" className="text-sm font-black">
                What do you want?
              </label>
              <select
                id="landing-v8-package"
                name="package"
                value={quotePackage}
                onChange={(event) => setQuotePackage(event.target.value)}
                className="mt-2 min-h-[44px] w-full rounded-2xl border border-white/20 bg-black/40 px-4 py-3 text-base text-white focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
              >
                {serviceCards.map((card) => (
                  <option key={card.quote} value={card.quote}>
                    {card.quote} (proposed pilot)
                  </option>
                ))}
                <option value="Not sure yet">Not sure yet</option>
              </select>
            </div>
            <div>
              <label htmlFor="landing-v8-name" className="text-sm font-black">
                Your name
              </label>
              <input
                id="landing-v8-name"
                name="name"
                autoComplete="name"
                className="mt-2 min-h-[44px] w-full rounded-2xl border border-white/20 bg-black/40 px-4 py-3 text-base text-white focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
              />
            </div>
            <div>
              <label htmlFor="landing-v8-about" className="text-sm font-black">
                About your site
              </label>
              <textarea
                id="landing-v8-about"
                name="about"
                rows={4}
                placeholder="I run a bakery. I need a menu, hours, and a way to order."
                className="mt-2 w-full rounded-2xl border border-white/20 bg-black/40 px-4 py-3 text-base text-white placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-[#b6ff4a]"
              />
            </div>
            <button type="submit" className={`${btnPrimary} self-start`}>
              Email us for a quote <ArrowRight size={18} aria-hidden />
            </button>
            <p className="text-sm text-zinc-400">
              Prefer plain email? Write to{" "}
              <a
                href="mailto:support@litlabs.net"
                className="font-bold text-white underline underline-offset-4"
              >
                support@litlabs.net
              </a>
              . We only use what you send to answer you.
            </p>
          </form>
        </div>
      </section>

      {/* ── FAQ ──────────────────────────────────────────────── */}
      <section id="faq" style={sectionStyle} className="border-b border-white/10">
        <div className={`${wrap} py-14 sm:py-20`}>
          <p className={kicker}>Questions</p>
          <h2 className={h2}>Plain answers.</h2>
          <div className="mt-8 grid max-w-3xl gap-3">
            {faqs.map(([question, answer]) => (
              <details
                key={question}
                className="rounded-2xl border border-white/12 bg-white/[0.03] px-5 py-2"
              >
                <summary className="flex min-h-[44px] cursor-pointer items-center font-black focus-visible:outline-2 focus-visible:outline-[#b6ff4a]">
                  {question}
                </summary>
                <p className="pb-4 leading-relaxed text-zinc-300">
                  {question === "Need help?" ? (
                    <>
                      Email{" "}
                      <a
                        href="mailto:support@litlabs.net"
                        className="font-bold text-white underline underline-offset-4"
                      >
                        support@litlabs.net
                      </a>
                      .
                    </>
                  ) : (
                    answer
                  )}
                </p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ── Final CTA ────────────────────────────────────────── */}
      <section id="final-cta" style={sectionStyle}>
        <div className={`${wrap} py-14 text-center sm:py-20`}>
          <h2 className="mx-auto max-w-2xl text-[clamp(2rem,6vw,3.5rem)] font-black leading-[1.02] tracking-tight">
            Your idea. <span className="text-[#b6ff4a]">Your website.</span>
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-zinc-300 sm:text-lg">
            Start free. See your draft. Publish when you are ready, from $9.99 a month.
          </p>
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <Link href="/register" className={btnPrimary}>
              Start free <ArrowRight size={18} aria-hidden />
            </Link>
            <SmartLink href="/studio" signedOutHref="/register" className={btnGhost}>
              Open Studio
            </SmartLink>
          </div>
        </div>
      </section>
    </main>
  );
}
