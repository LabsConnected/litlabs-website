import {
  PLAN_ENTITLEMENTS,
  getPlanCreditAllowance,
} from "./plan-entitlements";

export type PlanId =
  | "starter"
  | "creator_lite"
  | "creator_beta"
  | "pro_builder_beta"
  | "founder"
  | "owner"; // Internal-only — not billable via Stripe, not shown in PLANS

export type BillingType = "free" | "subscription" | "one_time";

export interface PlanDefinition {
  id: PlanId;
  name: string;
  description: string;
  billingType: BillingType;
  monthlyPriceCents: number | null;
  standardPriceCents: number | null;
  default_price: number | null;
  stripePriceIdEnv?: string;
  monthlyCredits: number;
  activeProjectLimit: number;
  features: string[];
  beta: boolean;
  enabled: boolean;
  founderLimit?: number;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  starter: {
    id: "starter",
    name: "Starter",
    description: "Explore LiTT and complete small projects",
    billingType: "free",
    monthlyPriceCents: 0,
    standardPriceCents: 0,
    default_price: 0,
    monthlyCredits: getPlanCreditAllowance("starter"),
    activeProjectLimit: PLAN_ENTITLEMENTS.starter.activeProjectLimit,
    features: [
      "LiTT agent",
      "1 active project",
      "1,500 free LiTTBits to start. A typical small site build costs about 10. Failed builds cost 0 LiTTBits.",
      "Standard AI routing",
      "Code generation",
      "Image generation",
      "Public previews",
      "Project downloads",
      "Marketplace tools",
      "Community support",
    ],
    beta: false,
    enabled: true,
  },
  creator_lite: {
    id: "creator_lite",
    name: "Creator Lite",
    description: "For when you want to keep a project private and publish it live.",
    billingType: "subscription",
    monthlyPriceCents: 999,
    standardPriceCents: null,
    default_price: 999,
    stripePriceIdEnv: "STRIPE_PRICE_CREATOR_LITE",
    monthlyCredits: getPlanCreditAllowance("creator_lite"),
    activeProjectLimit: PLAN_ENTITLEMENTS.creator_lite.activeProjectLimit,
    features: [
      "LiTT agent",
      "3 active projects",
      "2,500 LiTTBits per billing cycle",
      "Private projects",
      "Project downloads",
      "Image generation",
      "Public previews",
      "Publish to a live litlabs.net address",
      "Standard AI routing",
    ],
    beta: true,
    enabled: true,
  },
  creator_beta: {
    id: "creator_beta",
    name: "Creator Beta",
    description: "Research, write, and market with AI agents",
    billingType: "subscription",
    monthlyPriceCents: 1999,
    standardPriceCents: null,
    default_price: 1999,
    stripePriceIdEnv: "STRIPE_PRICE_CREATOR_BETA",
    monthlyCredits: getPlanCreditAllowance("creator_beta"),
    activeProjectLimit: PLAN_ENTITLEMENTS.creator_beta.activeProjectLimit,
    features: [
      "LiTT agent",
      "Research, writing & marketing skills",
      "5 active projects",
      "7,500 LiTTBits per billing cycle",
      "Private projects",
      "GitHub connection",
      "Project downloads",
      "Image generation",
      "Voice mode",
      "Preview deployments",
      "Publish to a live litlabs.net address",
    ],
    beta: true,
    enabled: true,
  },
  pro_builder_beta: {
    id: "pro_builder_beta",
    name: "Pro Builder",
    description: "Build, debug, and deploy with full AI tooling",
    billingType: "subscription",
    monthlyPriceCents: 3999,
    standardPriceCents: null,
    default_price: 3999,
    stripePriceIdEnv: "STRIPE_PRICE_PRO_BUILDER_BETA",
    monthlyCredits: getPlanCreditAllowance("pro_builder_beta"),
    activeProjectLimit: PLAN_ENTITLEMENTS.pro_builder_beta.activeProjectLimit,
    features: [
      "LiTT agent",
      "Coding & analytics skills",
      "Everything in Creator Beta",
      "25 active projects",
      "18,000 LiTTBits per billing cycle",
      "Terminal runtime",
      "Advanced coding models",
      "Diff review and approval",
      "Production deployment",
      "Supabase integration",
      "Larger file uploads",
      "Priority generation",
    ],
    beta: true,
    enabled: true,
  },
  // RETIRED FROM SALE — existing Founding Members keep everything.
  //
  // The $149 one-time offer is no longer sold. The plan definition stays
  // because it is load-bearing for people who already bought it:
  // ENTITLEMENTS_BY_PLAN.founder, FOUNDER_ENTITLEMENTS, PLAN_RANK.founder
  // (equal to creator_beta) and the Stripe webhook path all resolve through
  // it, and the `plan` column in the subscriptions table stores the literal
  // id "founder". Deleting it would strand those rows on STARTER_ENTITLEMENTS.
  //
  // Two independent things close the purchase path:
  //   enabled: false        -> removed from PLAN_LIST (so no pricing card)
  //                            and rejected by the checkout route's
  //                            `!plan.enabled` guard.
  //   no stripePriceIdEnv   -> getStripePriceId() returns null, so a session
  //                            cannot be created even if the guard changed.
  founder: {
    id: "founder",
    name: "Founding Member",
    description: "Retired one-time tier — permanent Creator-level access for existing members",
    billingType: "one_time",
    monthlyPriceCents: 14900,
    standardPriceCents: null,
    default_price: 14900,
    monthlyCredits: 0,
    activeProjectLimit: PLAN_ENTITLEMENTS.founder.activeProjectLimit,
    features: [
      "Permanent Creator-level access",
      "Founder badge",
    ],
    beta: true,
    enabled: false,
    founderLimit: 100,
  },
  owner: {
    id: "owner",
    name: "OWNER",
    description: "Internal — platform owner. Not billable, not shown to customers.",
    billingType: "free",
    monthlyPriceCents: null,
    standardPriceCents: null,
    default_price: null,
    monthlyCredits: 0, // billing_exempt — wallet not used; display "DEV ∞"
    activeProjectLimit: 999_999,
    features: [],
    beta: true,
    enabled: false, // Not purchasable
  },
};

export const PLAN_LIST = Object.values(PLANS).filter((p) => p.enabled); // Excludes internal "owner" plan (enabled: false)

/**
 * Plan rank — higher = more access. Used by the agent entitlement resolver
 * to determine whether a user's active plan covers a specialist agent's
 * minimumPlan requirement. Founding Member grants permanent Creator-level
 * access, so it ranks equal to creator_beta.
 */
export const PLAN_RANK: Record<PlanId, number> = {
  starter: 0,
  creator_lite: 0, // TBD: paid but sub-Creator until owner decides its agent-access tier
  creator_beta: 1,
  founder: 1,
  pro_builder_beta: 2,
  owner: 999, // Internal — above all customer tiers
};

export function getPlanById(id: string): PlanDefinition | null {
  return PLANS[id as PlanId] ?? null;
}

/**
 * Returns true if `userPlan` satisfies the `requiredPlan` threshold.
 * Founding Member counts as Creator-level (rank 1) — it does NOT unlock
 * Pro-only agents (Coder, Analyst). Pro Builder unlocks everything.
 */
export function hasPlanAccess(userPlan: PlanId, requiredPlan: PlanId): boolean {
  return PLAN_RANK[userPlan] >= PLAN_RANK[requiredPlan];
}

export function getStripePriceId(plan: PlanDefinition): string | null {
  if (!plan.stripePriceIdEnv) return null;
  const priceId = process.env[plan.stripePriceIdEnv];
  if (!priceId || priceId.length < 5) return null;
  return priceId;
}

export function formatPrice(cents: number | null): string {
  if (cents === null || cents === 0) return "Free";
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

export function formatPriceMonthly(cents: number | null): string {
  if (cents === null || cents === 0) return "Free";
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}/month`;
}
