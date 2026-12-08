import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Sparkles } from "lucide-react";
import { buildMetadata } from "@/lib/seo";
import "@/app/public-pages-tlc.css";

export const metadata: Metadata = buildMetadata({
  title: "Website Services Agreement",
  description:
    "The plain-language agreement for website services from LiTTree LabStudios: packages, payment, revisions, refunds, ownership, and Website Care.",
  path: "/agreement",
  index: true,
});

const UPDATED = "December 5, 2026";

/**
 * The client-facing website services agreement (source of record:
 * the agreement template in the Revenue Operations package sheet).
 * Only the text a client agrees to lives here — no internal notes.
 * Paying the first payment link for a service means agreeing to
 * these terms; every Business Services payment button links here.
 */
const sections = [
  {
    id: "who",
    title: "Who this agreement is between",
    body: (
      <p>
        This agreement is between LiTTree LabStudios (“we,” Larry Bol) and you, the
        client business (“you”). It covers the website services described on this page.
      </p>
    ),
  },
  {
    id: "services",
    title: "The services",
    body: (
      <>
        <p>
          <strong>Digital Starter — $50, one-time.</strong> One page: a digital business
          card, a menu, or a promotional page. Your business name, what you do, your
          service area or town, your hours, and a way to reach you. One accent color
          matched to your business, a mobile-friendly layout, and a contact form or
          tap-to-call/message link. Live on a litlabs.net or Netlify address; it can be
          pointed at your own domain.
        </p>
        <p className="mt-4">
          <strong>Business Website — $150, one-time.</strong> Up to 5 pages (typical:
          Home, Services, About, Gallery, Contact). Everything in the Digital Starter,
          on every page, plus a photo gallery using your real photos, a contact form
          with email notifications to you, and basic SEO: page titles, descriptions,
          mobile-friendly, fast loading. We help point your own domain at the site —
          you buy the domain (about $10–15/year) in your name.
        </p>
        <p className="mt-4">
          <strong>Website Care — $20/month, optional.</strong> Hosting management, up
          to 30 minutes of small updates per month (hours, prices, photos, text),
          form-notification checks so leads keep reaching you, and one monthly
          look-over: the site loads, the form works, nothing is broken.
        </p>
        <p className="mt-4">
          Not included unless we agree in writing first: online stores, booking or
          payment systems, custom software, professional photography, logo or brand
          design, and ongoing content writing.
        </p>
      </>
    ),
  },
  {
    id: "payment",
    title: "Payment",
    body: (
      <p>
        Payment is made by card through our secure Stripe checkout links. The $50
        Digital Starter is paid in full before work begins. The $150 Business Website
        is split: $75 to begin work and $75 on delivery. There are no other fees from
        us. Your domain name, if you buy one, is billed by the domain company to you
        directly. Paying the first invoice or payment link means you agree to the
        terms of this agreement.
      </p>
    ),
  },
  {
    id: "timeline",
    title: "Timeline",
    body: (
      <p>
        The Digital Starter is delivered within 3 business days, and the Business
        Website within 7 business days, after we receive your information, text, and
        photos. If you are late sending materials, the delivery date moves by the
        same amount.
      </p>
    ),
  },
  {
    id: "revisions",
    title: "Revisions",
    body: (
      <p>
        Two rounds of changes are included. Additional rounds of changes beyond the
        included rounds are $25 per round. After final delivery, small fixes are free
        for 14 days.
      </p>
    ),
  },
  {
    id: "ownership",
    title: "Ownership",
    body: (
      <p>
        When you have paid in full, the website content (your text, your photos, your
        business information) is 100% yours, and the site files are yours to keep. You
        can move your site anywhere. We may show the finished site in our portfolio
        as an example of our work unless you tell us not to.
      </p>
    ),
  },
  {
    id: "refunds",
    title: "Refunds and cancellation",
    body: (
      <p>
        You may cancel and receive a full refund at any time before you approve your
        preview. Once you approve the preview, payment is final. If we cannot deliver
        what this agreement describes, you get a full refund. Refunds are issued
        through Stripe and arrive within 5–10 business days.
      </p>
    ),
  },
  {
    id: "website-care",
    title: "Website Care terms",
    body: (
      <p>
        Website Care is $20/month, month-to-month, and you can cancel anytime by
        emailing support@litlabs.net. There is no cancellation fee. Cancelling Care
        does not delete your site: your site stays live through the end of the paid
        month, and after that we hand over the site files on request and you arrange
        your own hosting — we will explain the simple options. New pages, redesigns,
        or work past the 30 minutes a month are quoted separately first, never billed
        as a surprise.
      </p>
    ),
  },
  {
    id: "support",
    title: "Support",
    body: (
      <p>
        Email support@litlabs.net. We reply within 2 business days.
      </p>
    ),
  },
  {
    id: "honesty",
    title: "Our honesty promise",
    body: (
      <>
        <p>We never invent reviews, testimonials, or claims about your business.</p>
        <p className="mt-4">
          The simple promise: no hidden fees, no mandatory subscriptions, no holding
          your website hostage. Ever.
        </p>
      </>
    ),
  },
];

export default function AgreementPage() {
  return (
    <main className="litt-public-light min-h-screen bg-white text-[#0e1510] selection:bg-[#8fd14f]/50 selection:text-[#0e1510]">
      {/* Hero header band */}
      <section className="relative border-b border-[#cfdec4] px-5 pt-28 pb-14 lg:px-10 lg:pt-32 lg:pb-16">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_18%_30%,rgba(168,255,47,.12),transparent_32%),radial-gradient(circle_at_82%_60%,rgba(23,122,54,.10),transparent_34%)]" />
        <div className="relative mx-auto max-w-screen-2xl">
          <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-accent/25 bg-accent/8 px-4 py-2 text-xs font-black uppercase tracking-[.18em] text-accent">
            <Sparkles size={13} /> Business Services
          </div>
          <h1 className="max-w-4xl text-4xl font-black leading-[.95] tracking-[-.045em] sm:text-5xl lg:text-6xl">
            Website Services Agreement
          </h1>
          <p className="mt-5 max-w-2xl text-lg leading-8 text-[#37463a]">
            The plain-language terms for having a website built by LiTTree
            LabStudios — what you get, what it costs, and what happens if you
            change your mind. Paying the first payment link for a service means
            you agree to these terms.
          </p>
          <p className="mt-6 text-xs font-bold uppercase tracking-[.22em] text-[#63745f]">
            Last updated: {UPDATED}
          </p>
        </div>
      </section>

      {/* Body: TOC sidebar + prose */}
      <section className="px-5 py-14 lg:px-10 lg:py-20">
        <div className="mx-auto grid max-w-screen-2xl gap-10 lg:grid-cols-[16rem_1fr] lg:gap-16">
          {/* Sticky TOC — desktop only */}
          <aside className="hidden lg:block">
            <div className="sticky top-10">
              <div className="mb-4 text-xs font-black uppercase tracking-[.2em] text-[#0c5a26]">
                On this page
              </div>
              <nav className="space-y-2 text-sm">
                {sections.map((s) => (
                  <a
                    key={s.id}
                    href={`#${s.id}`}
                    className="block rounded-lg px-3 py-2 text-[#37463a] transition hover:bg-[#e4f2d6] hover:text-accent"
                  >
                    {s.title}
                  </a>
                ))}
              </nav>
              <Link
                href="/#business-services"
                className="mt-8 inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-3 text-sm font-black text-on-accent shadow-accent-glow transition hover:scale-[1.02] hover:bg-accent-strong hover:shadow-accent-glow-strong"
              >
                See Business Services <ArrowRight size={14} />
              </Link>
            </div>
          </aside>

          {/* Prose column — readable width */}
          <article className="max-w-3xl space-y-10">
            {sections.map((s) => (
              <section
                key={s.id}
                id={s.id}
                className="scroll-mt-24 rounded-2xl border border-[#cfdec4] bg-white p-6 shadow-[0_20px_54px_rgba(14,60,26,0.08)] sm:p-8"
              >
                <h2 className="mb-3 text-xl font-black tracking-tight text-[#0e1510] sm:text-2xl">
                  {s.title}
                </h2>
                <div className="space-y-4 text-sm leading-7 text-[#37463a] sm:text-[15px] sm:leading-8">
                  {s.body}
                </div>
              </section>
            ))}

            <p className="rounded-2xl border border-accent/20 bg-accent/4 p-5 text-xs leading-6 text-[#63745f]">
              Questions about these terms? Email support@litlabs.net and we will
              walk through them with you before you pay anything.
            </p>
          </article>
        </div>
      </section>
    </main>
  );
}
