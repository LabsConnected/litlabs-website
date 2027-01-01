"use client";

import { useState, useCallback, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import SmartLink from "@/components/marketing/SmartLink";
import styles from "./pricing.module.css";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { track } from "@/lib/analytics";
import {
  PLANS,
  formatPrice,
  type PlanDefinition,
  type PlanId,
} from "@/config/plans";
import {
  formatBits,
  getPlanCreditAllowance,
} from "@/config/plan-entitlements";
import {
  pricingGuestCheckoutUrl,
  savePendingPlanCheckout,
  takePendingPlanCheckout,
} from "@/lib/pricing-guest-checkout";

type Accent = "neutral" | "cyan" | "purple";

type CardPlan = {
  id: PlanId;
  name: string;
  label: string;
  price: string;
  suffix: string;
  futurePrice: string;
  description: string;
  credits: string;
  /** "one-time" for Starter, "monthly" for paid plans */
  creditLabel: string;
  /** Plain-words statement of whether this plan publishes a site live. */
  publishNote: string;
  projectLimit: number;
  featured?: boolean;
  accent: Accent;
  cta: string;
  free: boolean;
};

const CARD_PLANS: CardPlan[] = [
  {
    id: "starter",
    name: PLANS.starter.name,
    label: "Explore LiTTree",
    price: formatPrice(PLANS.starter.default_price),
    suffix: "forever",
    futurePrice: "No credit card required",
    description: PLANS.starter.description,
    credits: PLANS.starter.monthlyCredits.toLocaleString(),
    creditLabel: "LiTTBits (one-time)",
    publishNote: "Previews only — this plan does not publish a site live.",
    projectLimit: PLANS.starter.activeProjectLimit,
    accent: "neutral",
    cta: "Start free",
    free: true,
  },
  {
    id: "creator_lite",
    name: PLANS.creator_lite.name,
    label: "Start creating for less",
    price: formatPrice(PLANS.creator_lite.default_price),
    suffix: "/month",
    futurePrice: "Beta pricing — cancel anytime",
    description: PLANS.creator_lite.description,
    credits: PLANS.creator_lite.monthlyCredits.toLocaleString(),
    creditLabel: "LiTTBits monthly",
    publishNote: "Publishes your site live on litlabs.net.",
    projectLimit: PLANS.creator_lite.activeProjectLimit,
    accent: "neutral",
    cta: "Choose Creator Lite",
    free: false,
  },
  {
    id: "creator_beta",
    name: PLANS.creator_beta.name,
    label: "Best for creators",
    price: formatPrice(PLANS.creator_beta.default_price),
    suffix: "/month",
    futurePrice: "Beta pricing — cancel anytime",
    description: PLANS.creator_beta.description,
    credits: PLANS.creator_beta.monthlyCredits.toLocaleString(),
    creditLabel: "LiTTBits monthly",
    publishNote: "Publishes your site live on litlabs.net.",
    projectLimit: PLANS.creator_beta.activeProjectLimit,
    featured: true,
    accent: "cyan",
    cta: "Choose Creator Beta",
    free: false,
  },
  {
    id: "pro_builder_beta",
    name: PLANS.pro_builder_beta.name,
    label: "For serious builders",
    price: formatPrice(PLANS.pro_builder_beta.default_price),
    suffix: "/month",
    futurePrice: "Beta pricing — cancel anytime",
    description: PLANS.pro_builder_beta.description,
    credits: PLANS.pro_builder_beta.monthlyCredits.toLocaleString(),
    creditLabel: "LiTTBits monthly",
    publishNote: "Publishes your site live on litlabs.net.",
    projectLimit: PLANS.pro_builder_beta.activeProjectLimit,
    accent: "purple",
    cta: "Choose Pro Builder",
    free: false,
  },
];

const usageRules = [
  {
    title: "One visible balance",
    copy: "See all your LiTTBits in one place — no hidden balances or surprise charges.",
  },
  {
    title: "LiTTBits per billing cycle",
    copy: `Paid plans grant LiTTBits after each successful billing cycle; unused monthly LiTTBits expire at the end of that cycle and do not roll over. Starter includes a one-time grant of ${formatBits(getPlanCreditAllowance("starter"))} LiTTBits that does not expire.`,
  },
  {
    title: "Fair usage tracking",
    copy: "LiTT asks for your approval before publishing or deploying. You never get charged twice for the same thing.",
  },
];

const faq = [
  {
    question: "What are LiTTBits?",
    answer:
      "LiTTBits are the platform credits used for billable AI actions such as chat, code generation, image creation, video generation, media processing, and terminal runtime.",
  },
  {
    question: "How does video generation work?",
    answer:
      "Video is metered usage. Create a 5-second clip starting at about 79 LiTTBits. Choose Draft, Quality, or Video with Audio. Cinema and 4K are coming soon.",
  },
  {
    question: "Do I keep my existing Beta LiTTBits?",
    answer:
      "Yes. Existing balances remain visible. Monthly plan LiTTBits are used first, followed by promotional and purchased LiTTBits. Unused monthly LiTTBits expire at the end of each billing cycle and do not roll over.",
  },
  {
    question: "Can I cancel anytime?",
    answer:
      "Yes. Cancellation stops future renewals while access continues through the paid period. Downgrading or canceling does not delete projects or assets.",
  },
  {
    question: "Is this unlimited AI?",
    answer:
      "No. Billable AI and runtime actions have a LiTTBits cost. Free navigation, project organization, and local editing do not. LiTT asks for your approval before publishing or deploying.",
  },
];

function CheckIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" fill="none">
      <path
        d="m4.5 10.5 3.1 3.1 7.9-8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" fill="none">
      <path
        d="M4 10h11M11 6l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PlanCard({
  plan,
  loading,
  onCheckout,
  preselected = false,
}: {
  plan: CardPlan;
  loading: boolean;
  onCheckout: (plan: PlanDefinition) => void;
  /** True when the visitor arrived with ?plan=<id> (e.g. from the landing). */
  preselected?: boolean;
}) {
  const accentClass = styles[`accent_${plan.accent}` as const] ?? "";
  const isLoading = loading;

  return (
    <article
      data-plan-id={plan.id}
      aria-current={preselected || undefined}
      style={preselected ? { outline: "3px solid #b6ff4a", outlineOffset: 3 } : undefined}
      className={[styles.planCard, accentClass, plan.featured ? styles.featured : ""]
        .filter(Boolean)
        .join(" ")}
    >
      {preselected ? (
        <p style={{ fontWeight: 900, marginBottom: 8 }}>You picked this plan</p>
      ) : null}
      {plan.featured ? <div className={styles.topGlow} /> : null}

      <div className={styles.planHeader}>
        <div>
          <p className={styles.planLabel}>{plan.label}</p>
          <h2>{plan.name}</h2>
        </div>
        {plan.featured ? <span className={styles.popularBadge}>Most popular</span> : null}
      </div>

      <div className={styles.priceRow}>
        <span className={styles.price}>{plan.price}</span>
        <span className={styles.priceSuffix}>{plan.suffix}</span>
      </div>

      <p className={styles.futurePrice}>{plan.futurePrice}</p>
      <p className={styles.planDescription}>{plan.description}</p>
      <p className={styles.publishNote}>{plan.publishNote}</p>

      <div className={styles.allowanceGrid}>
        <div className={styles.allowance}>
          <strong>{plan.credits}</strong>
          <span>{plan.creditLabel}</span>
        </div>
        <div className={styles.allowance}>
          <strong>{plan.projectLimit}</strong>
          <span>{plan.projectLimit === 1 ? "active project" : "active projects"}</span>
        </div>
      </div>

      <ul className={styles.featureList}>
        {PLANS[plan.id].features.map((feature) => (
          <li key={feature}>
            <span className={styles.check}>
              <CheckIcon />
            </span>
            <span>{feature}</span>
          </li>
        ))}
      </ul>

      {plan.free ? (
        <SmartLink className={styles.planButton} href="/studio">
          <span>{plan.cta}</span>
          <ArrowIcon />
        </SmartLink>
      ) : (
        <button
          type="button"
          className={styles.planButton}
          disabled={isLoading}
          onClick={() => onCheckout(PLANS[plan.id])}
        >
          <span>{plan.cta}</span>
          {isLoading ? null : <ArrowIcon />}
        </button>
      )}
    </article>
  );
}

/**
 * Landing plan CTAs arrive as /pricing?plan=<id>. Highlight that card
 * and bring it into view; checkout still starts only on its button.
 * Isolated in its own Suspense boundary so useSearchParams does not
 * force the whole pricing page into client rendering, and so the
 * highlight clears when the visitor navigates back to plain /pricing
 * (the effect reruns when the plan param changes or disappears).
 */
function PlanPreselector({ onPlan }: { onPlan: (plan: PlanId | null) => void }) {
  // useSearchParams() is null when no Next router/search-params provider
  // is mounted (e.g. unit tests rendering PricingClient directly); treat
  // that as "no plan requested" instead of crashing the whole page.
  const requested = useSearchParams()?.get("plan") ?? null;
  useEffect(() => {
    if (requested && requested in PLANS && PLANS[requested as PlanId].enabled) {
      onPlan(requested as PlanId);
      document
        .querySelector(`[data-plan-id="${requested}"]`)
        ?.scrollIntoView({ block: "center" });
    } else {
      onPlan(null);
    }
  }, [requested, onPlan]);
  return null;
}

export default function PricingClient() {
  const { isSignedIn } = useClerkAuth();
  const [loading, setLoading] = useState<PlanId | null>(null);
  const [preselectedPlan, setPreselectedPlan] = useState<PlanId | null>(null);

  const [error, setError] = useState<string | null>(null);
  // Guards the post-sign-in checkout resume so it fires at most once
  // (StrictMode double-effects, re-renders, repeat visits).
  const resumedRef = useRef(false);

  useEffect(() => {
    track("pricing_viewed");
  }, []);

  const handleCheckout = useCallback(
    async (plan: PlanDefinition) => {
      if (plan.billingType === "free") return;
      if (!isSignedIn) {
        track("signup_started", { source: "pricing", plan: plan.id });
        // Remember the choice across the sign-in redirect so checkout
        // resumes instead of dropping the visitor back here empty-handed.
        savePendingPlanCheckout(plan.id);
        // redirect_url (not redirect) — sign-in only honors redirect_url,
        // and the value must survive the same-origin validator.
        window.location.href = pricingGuestCheckoutUrl();
        return;
      }
      track("checkout_started", { plan: plan.id });
      setLoading(plan.id);
      setError(null);
      try {
        const res = await fetch("/api/billing/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ planId: plan.id }),
        });
        const data = await res.json();
        if (data.url) {
          window.location.href = data.url;
        } else if (data.setup_required) {
          // A plan whose Stripe price is not yet provisioned returns 501
          // with server-config detail — surface a clean customer-facing
          // state instead of the raw env-var message.
          setError(`${plan.name} is not available for checkout yet. Please try again soon or contact support.`);
        } else {
          setError(data.error || "Failed to start checkout");
        }
      } catch {
        setError("Network error during checkout");
      } finally {
        setLoading(null);
      }
    },
    [isSignedIn],
  );

  // Resume a checkout that was interrupted by sign-in: the visitor clicked
  // "Choose Creator Beta"/"Choose Pro Builder" while signed out, signed in, and landed
  // back here. Take them straight to checkout for the plan they picked
  // instead of making them find and click the button a second time.
  useEffect(() => {
    if (!isSignedIn || resumedRef.current) return;
    const pendingId = takePendingPlanCheckout();
    if (!pendingId) return;
    const pendingPlan = (PLANS as Record<string, PlanDefinition | undefined>)[pendingId];
    if (!pendingPlan || pendingPlan.billingType === "free") return;
    resumedRef.current = true;
    void handleCheckout(pendingPlan);
  }, [isSignedIn, handleCheckout]);

  return (
    <main className={styles.page}>
      <Suspense fallback={null}>
        <PlanPreselector onPlan={setPreselectedPlan} />
      </Suspense>
      <div className={styles.wallpaper} aria-hidden="true">
        <div className={styles.grid} />
        <div className={styles.orbOne} />
        <div className={styles.orbTwo} />
        <div className={styles.orbThree} />
        <div className={styles.brandTree}>
          <span className={styles.treeCrown} />
          <span className={styles.treeTrunk} />
          <span className={styles.treeRootOne} />
          <span className={styles.treeRootTwo} />
          <span className={styles.treeRootThree} />
        </div>
      </div>

      <section className={styles.hero}>
        <div className={styles.heroBadge}>
          <span className={styles.liveDot} />
          Beta pricing
        </div>

        <h1>
          Describe it. LiTT builds it.
          <span> Build a live website from a plain-language description. Apps and more in beta.</span>
        </h1>

        <p className={styles.heroCopy}>
          One workspace with LiTT, your project operator and creative partner —
          sharing one runtime and one memory. Start free, then unlock research,
          writing, and marketing skills with Creator Beta — or add coding and
          analytics skills with Pro Builder.
        </p>

        <div className={styles.heroMeta}>
          <span>LiTT</span>
          <span>Clear LiTTBits allowances</span>
          <span>Projects stay yours</span>
        </div>
      </section>

      <section className={styles.pricingSection} aria-label="Pricing plans">
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.eyebrow}>Choose your build level</p>
            <h2>Simple plans. Real limits. No billing tricks.</h2>
          </div>
          <p>
            Beta pricing stays lower during the beta period. Cancel anytime — your work and LiTTBits are always yours. Every plan gives you a live preview link. Creator Lite and up publish your site to a real address on litlabs.net. Custom domains are coming soon.
          </p>
        </div>

        <div className={styles.planGrid}>
          {CARD_PLANS.map((plan) => (
            <PlanCard
              key={plan.id}
              plan={plan}
              loading={loading === plan.id}
              onCheckout={handleCheckout}
              preselected={preselectedPlan === plan.id}
            />
          ))}
        </div>

        {error ? <div className={styles.errorBanner}>{error}</div> : null}
      </section>

      <section id="business-services" className={styles.trustSection} aria-label="Business Services pricing">
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.eyebrow}>Business Services</p>
            <h2>Prefer we build it for you?</h2>
          </div>
          <p>
            Separate from the platform plans above: these are flat-price packages where our team builds your
            site for you. No mandatory subscriptions and no hidden fees. Full refund any time before you
            approve your preview.
          </p>
        </div>
        <div className={styles.trustGrid}>
          {[
            {
              name: "Digital Starter — $50 one-time",
              copy: "One-page site that says who you are, what you do, and how to reach you. Copy included.",
              cta: "Get the Digital Starter",
              href: "https://buy.stripe.com/6oU14obQqgDg4S31zLcIE01",
            },
            {
              name: "Website — $150",
              copy: "Full small-business site with an estimate/contact form. $75 to start, $75 at launch — you see a live preview before the second half is due.",
              cta: "Get the Website",
              href: "https://buy.stripe.com/7sY14o5s21Imacn2DPcIE02",
            },
            {
              name: "Website Care — $20/month, optional",
              copy: "Edits, updates, and hosting handled. Email us what to change at support@litlabs.net. Cancel anytime.",
              cta: "Add Website Care",
              href: "https://buy.stripe.com/bJe00kcUu4Uybgr1zLcIE03",
            },
            {
              name: "Done-For-You — $400 one-time",
              copy: "The full build, hands-off, launched for you — design, copy, build, and launch, live in 3 days.",
              cta: "Book my build",
              href: "https://buy.stripe.com/4gM14o3jUev8acn0vHcIE04",
            },
          ].map((item) => (
            <article key={item.name} className={styles.trustCard}>
              <h3>{item.name}</h3>
              <p>{item.copy}</p>
              <a className={styles.serviceCta} href={item.href} target="_blank" rel="noreferrer">
                {item.cta} →
              </a>
              <p className={styles.serviceTerms}>
                By paying, you agree to <Link href="/agreement">these terms</Link>.
              </p>
            </article>
          ))}
        </div>
        <p style={{ marginTop: 20, textAlign: "center", fontWeight: 900 }}>
          Full refund any time before you approve your preview. If we can’t deliver what we promised, full refund — no fine print.
        </p>
      </section>

      <section className={styles.trustSection} aria-label="Trust signals">
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.eyebrow}>Trust & support</p>
            <h2>Built for real workflows, with real protections.</h2>
          </div>
          <p>If something breaks, you keep what you built. If you change your mind, you keep your access.</p>
        </div>
        <div className={styles.trustGrid}>
          {[
            { title: "Cancel anytime", copy: "Cancellation stops future renewals. Access continues through the paid period." },
            { title: "No surprise charges", copy: "LiTT asks for your approval before publishing or deploying. LiTTBits are used predictably." },
            { title: "Your assets stay yours", copy: "Downgrades and cancellations never delete projects, media, or data." },
            { title: "Support channel", copy: "Need help? Email support@litlabs.net — we read every one." },
          ].map((item) => (
            <article key={item.title} className={styles.trustCard}>
              <h3>{item.title}</h3>
              <p>{item.copy}</p>
            </article>
          ))}
        </div>
      </section>

      <section className={styles.rulesSection}>
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.eyebrow}>Billing integrity</p>
            <h2>How LiTTBits work: what you get, what resets, and what’s always yours.</h2>
          </div>
          <p>Clear allowances, clear resets, and a balance that stays yours.</p>
        </div>

        <div className={styles.rulesGrid}>
          {usageRules.map((item, index) => (
            <article key={item.title} className={styles.ruleCard}>
              <span className={styles.ruleNumber}>0{index + 1}</span>
              <h3>{item.title}</h3>
              <p>{item.copy}</p>
            </article>
          ))}
        </div>

        <div style={{ marginTop: 40 }}>
          <p className={styles.eyebrow}>Worked examples</p>
          <h3 style={{ margin: "8px 0 16px", fontSize: "1.35rem", fontWeight: 900 }}>
            What common work costs, in LiTTBits.
          </h3>
          <div className={styles.rulesGrid}>
            {[
              {
                title: "A typical small site build",
                copy: "About 10 LiTTBits. That is the estimate the Starter plan itself publishes — a real build, start to finish.",
              },
              {
                title: "A build that fails",
                copy: "0 LiTTBits. Failed builds cost nothing — you are never charged for work that did not land.",
              },
              {
                title: "A 5-second video clip",
                copy: "Starting at about 79 LiTTBits. Video is metered usage; Draft, Quality, and Video with Audio are priced from there.",
              },
            ].map((item) => (
              <article key={item.title} className={styles.ruleCard}>
                <h3>{item.title}</h3>
                <p>{item.copy}</p>
              </article>
            ))}
          </div>
          <p style={{ marginTop: 16, fontSize: "0.95rem", opacity: 0.75 }}>
            More rates — a single image, a long session, terminal time — will be added here as they
            are published. If a rate is not listed, we have not set it yet; we do not guess.
          </p>
        </div>
      </section>

      <section className={styles.protectionSection}>
        <div>
          <p className={styles.eyebrow}>Beta protection</p>
          <h2>Your work and LiTTBits do not vanish when a plan changes.</h2>
        </div>

        <ul>
          <li>
            <CheckIcon />
            Existing balances are migrated once and remain visible.
          </li>
          <li>
            <CheckIcon />
            Downgrades never delete projects or assets.
          </li>
          <li>
            <CheckIcon />
            Cancellation preserves access through the paid period.
          </li>
          <li>
            <CheckIcon />
            LiTTBits use an immutable ledger with no silent balance changes.
          </li>
        </ul>
      </section>

      <section className={styles.faqSection}>
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.eyebrow}>Pricing FAQ</p>
            <h2>Pricing questions</h2>
          </div>
        </div>

        <div className={styles.faqGrid}>
          {faq.map((item) => (
            <details key={item.question} className={styles.faqItem}>
              <summary>{item.question}</summary>
              <p>{item.answer}</p>
            </details>
          ))}
        </div>
      </section>

      <section className={styles.finalCta}>
        <div>
          <p className={styles.eyebrow}>Ready when you are</p>
          <h2>Turn one idea into a real project inside Studio.</h2>
          <p>
            Start free. Upgrade only when you need more projects, private
            workflows, runtime, or deployment power.
          </p>
        </div>

        <div className={styles.ctaActions}>
          <Link className={styles.primaryCta} href="/studio">
            Launch Studio
            <ArrowIcon />
          </Link>
          <Link className={styles.secondaryCta} href="/marketplace">
            Explore Marketplace
          </Link>
          <Link className={styles.secondaryCta} href="/">
            Home
          </Link>
        </div>
      </section>
    </main>
  );
}
