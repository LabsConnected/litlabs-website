import type { Metadata } from "next";
import Link from "next/link";
import "@/app/homepage-tlc.css";
import { buildMetadata } from "@/lib/seo";
import { PLANS, formatPrice } from "@/config/plans";
import OfferCta from "./OfferCta";

const creatorBetaPlan = PLANS.creator_beta;

export const metadata: Metadata = buildMetadata({
  title: "Website in a Week — for local businesses",
  description:
    `A real website for your local business, built with LiTT and live in a week. Creator Beta is ${formatPrice(creatorBetaPlan.default_price)}/month, beta pricing, cancel anytime. Serving Grand Haven, Spring Lake, Holland, and Muskegon, Michigan.`,
  path: "/website-in-a-week",
  index: true,
});

/**
 * Website in a Week — the local-business offer page.
 *
 * Named parts (project standard): Header and Footer are the shared
 * MarketingHeader/MarketingFooter from the (marketing) layout. This page's
 * own parts are Hero, Offer, Towns, Founding, Proof, FAQ, and Contact —
 * each marked with data-part so the parts can be pointed at by name.
 *
 * Plan facts (price, description, features, LiTTBits) are imported from
 * src/config/plans.ts — the same source the pricing page renders — so this
 * page can never drift from product truth. Do not hardcode plan details.
 */

const creatorBeta = creatorBetaPlan;
const price = formatPrice(creatorBeta.default_price);
const bitsPerCycle = creatorBeta.monthlyCredits.toLocaleString();

const LIVE_ROOFING_SITE =
  "https://www.litlabs.net/sites/e15fb697-03a1-43c5-a4d4-71f163ef2d79/";

const towns: Array<{ name: string; line: string }> = [
  {
    name: "Grand Haven",
    line: "From the boardwalk to Beacon Boulevard, people search before they drive. Your site should be the one that answers — services up front, hours clear, and your phone number impossible to miss.",
  },
  {
    name: "Spring Lake",
    line: "In the village, word of mouth still runs the show. A clean, real website gives that word of mouth somewhere to land — whether your customers find you on Savidge Street or from across the bridge.",
  },
  {
    name: "Holland",
    line: "Tulip Time fills downtown once a year. A good site works the other fifty-one weeks too — ready for 8th Street foot traffic, US-31 drive-bys, and everyone searching from their phone in a parking lot.",
  },
  {
    name: "Muskegon",
    line: "From the lakeshore to the Heights, Muskegon is building back. The businesses with real websites are the ones getting found first — yours should be one of them.",
  },
];

const faqs: Array<{ q: string; a: string }> = [
  {
    q: "How much does it cost?",
    a: `${price}/month for the Creator Beta plan. That is beta pricing, and you can cancel anytime. There is no separate design bill and no per-page charge — the plan is the price.`,
  },
  {
    q: "How long until my website is live?",
    a: "A week. Once you send us your business details, most sites are built and published within seven days — that is the offer, and it is in the name.",
  },
  {
    q: "What do I need to provide?",
    a: "Your business name, what you do, your phone number and email, your hours, and photos if you have them. Logos and pictures help, but we can start with what you have got and improve from there.",
  },
  {
    q: "What happens after my site is live?",
    a: `Your site stays up at its own address, and your plan keeps working: ask LiTT to update a page, add photos, or change your hours whenever you need it. Your plan includes ${bitsPerCycle} LiTTBits per billing cycle for the work you ask LiTT to do.`,
  },
  {
    q: "Can I cancel?",
    a: "Yes. Cancel anytime — no phone call required, no cancellation fee, no hard feelings. That is the same promise the pricing page makes, because it is the same plan.",
  },
];

const ctaButtonClass =
  "inline-flex min-h-12 items-center justify-center rounded-full bg-[#2FBF5A] px-7 py-3 text-base font-black text-black shadow-[0_14px_32px_rgba(47,191,90,0.35)] transition hover:brightness-105 disabled:opacity-60";

const secondaryLinkClass =
  "inline-flex min-h-12 items-center justify-center rounded-full border-2 border-black px-7 py-3 text-base font-black text-black transition hover:bg-black hover:text-white";

export default function WebsiteInAWeekPage() {
  return (
    <main
      id="main-content"
      className="litt-landing litt-home min-h-dvh overflow-hidden bg-white pt-[68px] text-[#0E1510]"
    >
      {/* ── Hero ─────────────────────────────────────────────────────── */}
      <section data-part="Hero" aria-label="Hero">
        <div className="mx-auto max-w-[1500px] px-5 pt-16 lg:px-8 lg:pt-20">
          <div className="max-w-3xl">
            <div className="litt-eyebrow">For local businesses · West Michigan</div>
            <h1 className="mt-5 text-[clamp(2.75rem,7vw,6rem)] font-black leading-[0.92] tracking-[-0.065em]">
              A real website for your business.{" "}
              <span className="litt-gradient-text">Live in a week.</span>
            </h1>
            <p className="mt-6 max-w-2xl text-base leading-7 text-[#37463A] sm:text-lg sm:leading-8">
              LiTT builds your site with you in Studio — your services, your photos, your phone
              number up front — and publishes it at its own address. No template-by-mail, no
              waiting months on a web designer, no site that looks like everyone else&apos;s.
            </p>
            <p className="mt-5 text-lg font-black sm:text-xl">
              {price}/month · Creator Beta · beta pricing · cancel anytime
            </p>
            <div className="mt-8 flex flex-wrap items-start gap-3">
              <OfferCta className={ctaButtonClass}>Start my website</OfferCta>
              <a href="#proof" className={secondaryLinkClass}>
                See a real one first
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* ── Offer ────────────────────────────────────────────────────── */}
      <section data-part="Offer" aria-label="Offer" className="mt-20 lg:mt-28">
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="max-w-3xl">
            <div className="litt-eyebrow">The offer</div>
            <h2 className="mt-5 text-[clamp(2rem,5vw,3.5rem)] font-black leading-[0.95] tracking-[-0.04em]">
              One plan. Your website, built and kept up.
            </h2>
            <p className="mt-5 max-w-2xl leading-7 text-[#37463A]">
              The plan is Creator Beta — the same plan on our{" "}
              <Link href="/pricing" className="font-bold underline decoration-[#2FBF5A] decoration-2 underline-offset-4">
                pricing page
              </Link>
              , with the same description: {creatorBeta.description}. Your website is built as a
              project in LiTT Studio, so it stays yours to edit, extend, and download — not rented
              from a page builder.
            </p>
          </div>
          <div className="mt-10 grid gap-6 lg:grid-cols-[1fr_380px]">
            <ul className="grid gap-3 sm:grid-cols-2">
              {creatorBeta.features.map((feature) => (
                <li
                  key={feature}
                  className="flex items-start gap-3 rounded-2xl border border-black/10 bg-white p-4 font-semibold shadow-[0_10px_30px_rgba(14,21,16,0.06)]"
                >
                  <span
                    aria-hidden
                    className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#2FBF5A] text-sm font-black text-black"
                  >
                    ✓
                  </span>
                  <span>{feature}</span>
                </li>
              ))}
            </ul>
            <aside className="h-fit rounded-3xl bg-black p-7 text-white">
              <p className="text-sm font-bold uppercase tracking-[0.18em] text-[#2FBF5A]">
                Creator Beta
              </p>
              <p className="mt-3 text-5xl font-black">
                {price}
                <span className="text-lg font-bold text-white/60">/month</span>
              </p>
              <ul className="mt-5 space-y-2 text-sm leading-6 text-white/80">
                <li>{bitsPerCycle} LiTTBits per billing cycle</li>
                <li>{creatorBeta.activeProjectLimit} active projects</li>
                <li>Beta pricing — cancel anytime</li>
              </ul>
              <div className="mt-6">
                <OfferCta className={`${ctaButtonClass} w-full`}>Start my website</OfferCta>
              </div>
            </aside>
          </div>
        </div>
      </section>

      {/* ── Towns ────────────────────────────────────────────────────── */}
      <section data-part="Towns" aria-label="Towns we serve" className="mt-20 lg:mt-28">
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="max-w-3xl">
            <div className="litt-eyebrow">Built for the Lakeshore</div>
            <h2 className="mt-5 text-[clamp(2rem,5vw,3.5rem)] font-black leading-[0.95] tracking-[-0.04em]">
              Local businesses, local websites.
            </h2>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {towns.map((town) => (
              <article
                key={town.name}
                className="rounded-3xl border border-black/10 bg-white p-6 shadow-[0_10px_30px_rgba(14,21,16,0.06)]"
              >
                <h3 className="text-xl font-black">{town.name}</h3>
                <p className="mt-3 text-sm leading-6 text-[#37463A]">{town.line}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ── Founding ─────────────────────────────────────────────────── */}
      <section data-part="Founding" aria-label="Founding customer offer" className="mt-20 lg:mt-28">
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="rounded-3xl border-2 border-black bg-[#EAF7EE] p-7 sm:p-10">
            <div className="max-w-3xl">
              <div className="litt-eyebrow">Founding customers · 10 spots</div>
              <h2 className="mt-5 text-[clamp(1.9rem,4.5vw,3rem)] font-black leading-[0.98] tracking-[-0.03em]">
                The first 10 get onboarded by Larry himself.
              </h2>
              <p className="mt-5 leading-7 text-[#37463A]">
                LiTTree LabStudios is founded and run by <strong>Larry Bol</strong>. For the first
                10 local businesses on this offer, Larry personally walks you through it — your
                pages, your photos, your details, your launch — so your site goes live right, not
                just fast.
              </p>
              <p className="mt-4 leading-7 text-[#37463A]">
                The cap is real: <strong>10 founding customers, no more.</strong> It stays at 10 so
                every one of them gets real time. When the spots are filled, the personal
                onboarding offer closes. The plan itself stays open at the same price —
                later customers sign up the regular way, without the personal onboarding.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ── Proof ────────────────────────────────────────────────────── */}
      <section
        id="proof"
        data-part="Proof"
        aria-label="Proof"
        className="mt-20 bg-black py-16 text-white lg:mt-28 lg:py-24"
      >
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="grid gap-10 lg:grid-cols-2">
            <div>
              <div className="litt-eyebrow">Real customer build</div>
              <h2 className="mt-5 text-[clamp(2rem,5vw,3.5rem)] font-black leading-[0.95] tracking-[-0.04em]">
                Grand Haven Roofing <span className="text-[#2FBF5A]">— a real site, live today.</span>
              </h2>
              <p className="mt-5 max-w-xl leading-7 text-white/70">
                No concept, no simulation — a working roofing company in Grand Haven, Michigan.
                LiTT built the site: services up front, one clear free-estimate call to action, and
                a headline that says it plainly — “Your Roof, Our Priority.”
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <a
                  href={LIVE_ROOFING_SITE}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-12 items-center justify-center rounded-full bg-[#2FBF5A] px-7 py-3 text-base font-black text-black transition hover:brightness-105"
                >
                  Visit the live site
                </a>
                <Link
                  href="/#case-study"
                  className="inline-flex min-h-12 items-center justify-center rounded-full border-2 border-white/40 px-7 py-3 text-base font-black text-white transition hover:bg-white hover:text-black"
                >
                  Read the case study
                </Link>
              </div>
            </div>
            <ol className="space-y-3">
              {[
                ["01", "The brief", "A local roofing company needed a website that turns visitors into estimate requests."],
                ["02", "The direction", "Trust first: services up front, plain language, and one clear call to action — get a free estimate."],
                ["03", "The build", "Pages, copy, and launch checks shaped together in LiTT — then published, not screenshotted."],
                ["04", "The result", "Live today at its own address. Open it — what you see is exactly what LiTT shipped."],
              ].map(([n, t, d]) => (
                <li
                  key={n}
                  className="flex gap-4 rounded-2xl border border-white/10 bg-white/[0.03] p-4 sm:p-5"
                >
                  <span className="text-2xl font-black text-[#2FBF5A]">{n}</span>
                  <div>
                    <h3 className="font-bold">{t}</h3>
                    <p className="mt-1 text-sm leading-relaxed text-white/60">{d}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      {/* ── FAQ ──────────────────────────────────────────────────────── */}
      <section data-part="FAQ" aria-label="Frequently asked questions" className="mt-20 lg:mt-28">
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="max-w-3xl">
            <div className="litt-eyebrow">Straight answers</div>
            <h2 className="mt-5 text-[clamp(2rem,5vw,3.5rem)] font-black leading-[0.95] tracking-[-0.04em]">
              Questions, answered plainly.
            </h2>
          </div>
          <div className="mt-10 grid gap-4 lg:grid-cols-2">
            {faqs.map((faq) => (
              <article
                key={faq.q}
                className="rounded-3xl border border-black/10 bg-white p-6 shadow-[0_10px_30px_rgba(14,21,16,0.06)]"
              >
                <h3 className="text-lg font-black">{faq.q}</h3>
                <p className="mt-2 text-sm leading-6 text-[#37463A]">{faq.a}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ── Contact ──────────────────────────────────────────────────── */}
      <section data-part="Contact" aria-label="Contact" className="mt-20 pb-24 lg:mt-28">
        <div className="mx-auto max-w-[1500px] px-5 lg:px-8">
          <div className="rounded-3xl bg-black p-7 text-white sm:p-10">
            <div className="flex flex-wrap items-end justify-between gap-8">
              <div className="max-w-2xl">
                <h2 className="text-[clamp(1.9rem,4.5vw,3rem)] font-black leading-[0.98] tracking-[-0.03em]">
                  Ready when you are.
                </h2>
                <p className="mt-4 leading-7 text-white/70">
                  Start online and your website is underway today — or ask a question first. Email
                  us at{" "}
                  <a
                    href="mailto:support@litlabs.net"
                    className="font-bold text-[#2FBF5A] underline-offset-4 hover:underline"
                  >
                    support@litlabs.net
                  </a>{" "}
                  and a person reads it.
                </p>
              </div>
              <OfferCta className={ctaButtonClass}>Start my website</OfferCta>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
