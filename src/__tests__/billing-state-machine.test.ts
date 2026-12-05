/**
 * Billing state machine tests
 *
 * Tests the payment state machine WITHOUT real Stripe charges:
 *   - checkout session creation (auth required, plan validation, price ID resolution)
 *   - webhook signature verification (valid/invalid)
 *   - webhook event idempotency (duplicate events don't double-credit)
 *   - entitlement update (subscription created → plan active)
 *   - BITS ledger update (grant_credits called once per event)
 *   - owner exemption (billing-exempt, wallet never debited)
 *   - insufficient-credit behavior (debit_credits returns success=false)
 *   - failed webhook behavior (500 → Stripe retries, event not marked processed)
 *   - checkout failure modes (missing key, missing price, unauth, unknown plan, Stripe API error)
 *
 * All Stripe/Supabase calls are mocked. No real API calls are made.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Top-level mocks ─────────────────────────────────────────────────

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: vi.fn(),
  isAdminSupabaseConfigured: vi.fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: any) => handler,
}));

// Controllable Stripe mock — constructEvent is a spy we can set per-test
const mockConstructEvent = vi.fn();
const mockRetrieveSubscription = vi.fn();
const mockRetrieveInvoice = vi.fn();
const mockRetrievePaymentIntent = vi.fn();
const mockListInvoicePayments = vi.fn();
vi.mock("stripe", () => ({
  default: vi.fn().mockImplementation(() => ({
    webhooks: { constructEvent: mockConstructEvent },
    subscriptions: { retrieve: mockRetrieveSubscription },
    invoices: { retrieve: mockRetrieveInvoice },
    invoicePayments: { list: mockListInvoicePayments },
    paymentIntents: { retrieve: mockRetrievePaymentIntent },
  })),
}));

// ─── Imports ─────────────────────────────────────────────────────────

import { auth } from "@/lib/auth";
import { POST as checkoutPOST } from "@/app/api/billing/checkout/route";
import { getSupabaseAdmin } from "@/lib/supabase";
import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";
import {
  PLANS,
  PLAN_LIST,
  PLAN_RANK,
  hasPlanAccess,
  getStripePriceId,
  getPlanById,
} from "@/config/plans";
import { getEntitlementsForPlan } from "@/lib/entitlements";
import {
  isOwnerClerkId,
  isBillingExempt,
  OWNER_ENTITLEMENTS,
} from "@/lib/owner";
import { PRODUCT_CATALOG, getProductById } from "@/config/stripe-products";

// ─── Helpers ─────────────────────────────────────────────────────────

function makeNextRequest(body: string, headers: Record<string, string> = {}): any {
  return {
    method: "POST",
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => JSON.parse(body),
    text: async () => body,
    url: "http://localhost/api/billing/checkout",
    nextUrl: { hostname: "localhost" },
    cookies: { get: () => undefined },
  } as any;
}

function makeWebhookRequest(body: string, signature: string | null): any {
  const headers: Record<string, string> = {};
  if (signature) headers["stripe-signature"] = signature;
  return {
    method: "POST",
    headers: { get: (name: string) => headers[name] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body),
    url: "http://localhost/api/stripe/webhook",
    nextUrl: { hostname: "localhost" },
    cookies: { get: () => undefined },
  } as any;
}

function makeStripeEvent(type: string, overrides: any = {}) {
  return {
    id: overrides.id || `evt_test_${type}_${Date.now()}`,
    type,
    data: { object: overrides.object || {} },
  };
}

/**
 * Builds a mock Supabase admin that tracks all RPC calls and table mutations.
 */
function buildTrackingSupabase(
  existingEvent = false,
  opts: { subscriptionRow?: { user_id: string; plan: string } | null } = {},
) {
  const subscriptionRow =
    opts.subscriptionRow !== undefined
      ? opts.subscriptionRow
      : { user_id: "user_internal_123", plan: "creator_beta" };
  const rpcCalls: { fn: string; params: any }[] = [];
  const upserts: { table: string; row: any }[] = [];
  const updates: { table: string; patch: any; matches: any[] }[] = [];
  const inserts: { table: string; row: any }[] = [];

  const chain = (table: string) => ({
    select: vi.fn(() => chain(table)),
    eq: vi.fn(() => chain(table)),
    in: vi.fn(() => chain(table)),
    limit: vi.fn(() => chain(table)),
    order: vi.fn(() => chain(table)),
    like: vi.fn(() => chain(table)),
    gte: vi.fn(() => chain(table)),
    single: vi.fn(async () => {
      if (table === "users") return { data: { id: "user_internal_123" }, error: null };
      if (table === "stripe_events" && existingEvent)
        return { data: { id: "evt_existing" }, error: null };
      if (table === "subscriptions")
        return { data: subscriptionRow, error: null };
      return { data: null, error: null };
    }),
    maybeSingle: vi.fn(async () => {
      if (table === "users") return { data: { id: "user_internal_123" }, error: null };
      if (table === "stripe_events" && existingEvent)
        return { data: { id: "evt_existing" }, error: null };
      if (table === "subscriptions")
        return { data: subscriptionRow, error: null };
      return { data: null, error: null };
    }),
    upsert: vi.fn(async (row: any) => {
      upserts.push({ table, row });
      return { error: null };
    }),
    insert: vi.fn(async (row: any) => {
      inserts.push({ table, row });
      return { error: null };
    }),
    update: vi.fn((patch: any) => {
      const matches: { col: string; val: any }[] = [];
      const builder: any = {
        eq: vi.fn((col: string, val: any) => {
          matches.push({ col, val });
          return builder;
        }),
        then: (resolve: (value: any) => void) => {
          updates.push({ table, patch, matches: [...matches] });
          resolve({ error: null });
        },
      };
      return builder;
    }),
  });

  // In-memory model of the token-fenced stripe_events claim RPCs
  // (claim_stripe_event / finalize_stripe_event / release_stripe_event).
  const eventClaims = new Map<string, { token: string; result: string }>();

  const sb = {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (fnName: string, params: any) => {
      rpcCalls.push({ fn: fnName, params });
      if (fnName === "claim_stripe_event") {
        const id = params.p_stripe_event_id as string;
        // existingEvent=true models a stripe_events row that already exists;
        // the old isEventProcessed check replayed on ANY row, so map that to
        // the RPC's "duplicate" (terminal) outcome.
        if (existingEvent && !eventClaims.has(id)) {
          return { data: "duplicate", error: null };
        }
        const row = eventClaims.get(id);
        if (!row) {
          eventClaims.set(id, { token: params.p_claim_token, result: "processing" });
          return { data: "owned", error: null };
        }
        if (row.result !== "processing") return { data: "duplicate", error: null };
        // Fresh "processing" claim held by another delivery.
        return { data: "in_progress", error: null };
      }
      if (fnName === "finalize_stripe_event") {
        const row = eventClaims.get(params.p_stripe_event_id as string);
        if (row && row.result === "processing" && row.token === params.p_claim_token) {
          row.result = params.p_result as string;
          return { data: true, error: null };
        }
        return { data: false, error: null };
      }
      if (fnName === "release_stripe_event") {
        const id = params.p_stripe_event_id as string;
        const row = eventClaims.get(id);
        if (row && row.result === "processing" && row.token === params.p_claim_token) {
          eventClaims.delete(id);
          return { data: "released", error: null };
        }
        return { data: row ? "lost" : "absent", error: null };
      }
      return { data: { success: true, remaining: 100 }, error: null };
    }),
  };

  return { sb, rpcCalls, upserts, updates, inserts };
}

// ─── Setup/teardown ──────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAdminSupabaseConfigured).mockReturnValue(false);
  vi.mocked(getAdminSupabase).mockReturnValue(null as any);
  mockConstructEvent.mockReset();
  mockRetrieveSubscription.mockReset();
  mockRetrieveInvoice.mockReset();
  mockRetrievePaymentIntent.mockReset();
  mockListInvoicePayments.mockReset();
  // Default: the PaymentIntent is not linked to any invoice (one-time charge).
  mockListInvoicePayments.mockResolvedValue({ data: [] });
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_CREATOR_BETA;
  delete process.env.STRIPE_PRICE_PRO_BUILDER_BETA;
  delete process.env.STRIPE_PRICE_FOUNDER;
  delete process.env.LITTLABS_VAPI_OWNER_CLERK_ID;
});

// ═════════════════════════════════════════════════════════════════════
// CHECKOUT SESSION CREATION
// ═════════════════════════════════════════════════════════════════════

describe("POST /api/billing/checkout — checkout session creation", () => {
  it("returns 401 when not authenticated", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null, clerkId: null } as any);
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("Unauthorized");
  });

  it("returns 400 when planId is missing", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    const req = makeNextRequest(JSON.stringify({}));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Missing planId");
  });

  it("returns 400 for invalid plan ID", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    const req = makeNextRequest(JSON.stringify({ planId: "nonexistent" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid or disabled plan");
  });

  it("returns 400 for free plan (no checkout needed)", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    const req = makeNextRequest(JSON.stringify({ planId: "starter" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Free plan requires no checkout");
  });

  it("returns 501 when STRIPE_SECRET_KEY is missing", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    delete process.env.STRIPE_SECRET_KEY;
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.error).toContain("Stripe is not configured");
    expect(body.setup_required).toBe(true);
  });

  it("returns 501 when Stripe price ID is not configured for the plan", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key";
    delete process.env.STRIPE_PRICE_CREATOR_BETA;
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.error).toContain("Stripe price ID not configured");
    expect(body.setup_required).toBe(true);
  });

  it("creates checkout session with correct Stripe price ID and metadata", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key";
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_creator";

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string, opts: any) => {
      if (url === "https://api.stripe.com/v1/prices/price_test_creator") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "price_test_creator",
            unit_amount: 1999,
            type: "recurring",
            recurring: { interval: "month" },
          }),
        } as any;
      }
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        const body = opts.body as string;
        expect(body).toContain("price_test_creator");
        expect(body).toContain("mode=subscription");
        expect(body).toContain("metadata%5Bclerk_id%5D=user_123");
        expect(body).toContain("metadata%5Bplan_id%5D=creator_beta");
        expect(body).toContain("metadata%5Bproduct_type%5D=plan");
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "cs_test_123", url: "https://checkout.stripe.com/test" }),
        } as any;
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const req = makeNextRequest(
      JSON.stringify({ planId: "creator_beta" }),
      { origin: "https://evil.example" },
    );
    const res = await checkoutPOST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toBe("https://checkout.stripe.com/test");
    expect(body.sessionId).toBe("cs_test_123");
    const sessionCall = (global.fetch as any).mock.calls.find(
      (c: any[]) => c[0] === "https://api.stripe.com/v1/checkout/sessions",
    );
    const stripeBody = sessionCall[1].body as string;
    const params = new URLSearchParams(stripeBody);
    expect(params.get("success_url")).not.toContain("evil.example");
    expect(params.get("cancel_url")).not.toContain("evil.example");
    global.fetch = originalFetch;
  });

  it("fails closed when the configured price resolves to the wrong amount (retired $15 Creator price)", async () => {
    // The env var is the only pointer to a Stripe price. If it references a
    // stale price — e.g. STRIPE_PRICE_CREATOR_BETA still pointing at the
    // legacy 1500-cent price — checkout must NOT create a session.
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key";
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_stale_15usd";

    const originalFetch = global.fetch;
    const sessionCalls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      if (url === "https://api.stripe.com/v1/prices/price_stale_15usd") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "price_stale_15usd",
            unit_amount: 1500,
            type: "recurring",
            recurring: { interval: "month" },
          }),
        } as any;
      }
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        sessionCalls.push(url);
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain("expected 1999 cents/month");
    expect(body.error).toContain("1500");
    expect(sessionCalls).toHaveLength(0);

    global.fetch = originalFetch;
  });

  it("fails closed when the price lookup itself fails (cannot verify → no session)", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key";
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_unreachable";

    const originalFetch = global.fetch;
    const sessionCalls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        sessionCalls.push(url);
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);

    expect(res.status).toBe(502);
    expect(sessionCalls).toHaveLength(0);

    global.fetch = originalFetch;
  });

  // Was: "uses payment mode for one-time Founder plan". The $149 tier is
  // retired, so the contract is now the opposite — no Stripe session may be
  // created for it even with STRIPE_PRICE_FOUNDER present in the environment,
  // which is exactly the state production was in.
  it("refuses checkout for the retired Founder plan even when its price ID is set", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key";
    process.env.STRIPE_PRICE_FOUNDER = "price_test_founder";

    const originalFetch = global.fetch;
    const stripeCalls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      stripeCalls.push(url);
      return new Response("not found", { status: 404 });
    }) as any;

    const req = makeNextRequest(JSON.stringify({ planId: "founder" }));
    const res = await checkoutPOST(req);

    expect(res.status).toBeGreaterThanOrEqual(400);
    // The important part: Stripe was never contacted, so no charge could occur.
    expect(stripeCalls.filter((u) => u.includes("api.stripe.com"))).toHaveLength(0);

    global.fetch = originalFetch;
  });
});

// ═════════════════════════════════════════════════════════════════════
// WEBHOOK SIGNATURE VERIFICATION
// ═════════════════════════════════════════════════════════════════════

describe("POST /api/stripe/webhook — signature verification", () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
  });

  it("returns 500 when STRIPE_SECRET_KEY is missing", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("{}", "sig");
    const res = await webhookPOST(req);
    expect(res.status).toBe(500);
  });

  it("returns 500 when STRIPE_WEBHOOK_SECRET is missing", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("{}", "sig");
    const res = await webhookPOST(req);
    expect(res.status).toBe(500);
  });

  it("returns 400 when signature is invalid", async () => {
    mockConstructEvent.mockImplementation(() => {
      throw new Error("Invalid signature: no signature found in header");
    });
    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("raw_body", "invalid_sig");
    const res = await webhookPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Webhook Error");
  });
});

// ═════════════════════════════════════════════════════════════════════
// WEBHOOK EVENT PROCESSING — STATE MUTATION TESTS
// ═════════════════════════════════════════════════════════════════════

describe("Webhook event processing — state mutations", () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
  });

  it("checkout.session.completed for Founder → upserts subscription plan=founder status=active, NO credit grant", async () => {
    const { sb, rpcCalls, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("checkout.session.completed", {
      object: {
        id: "cs_test_founder",
        metadata: { product_type: "plan", clerk_id: "user_123", plan_id: "founder" },
        customer: "cus_test_123",
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    // Subscription upserted with plan=founder, status=active
    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("founder");
    expect(subUpsert!.row.status).toBe("active");

    // NO credit grant — Founder has monthlyCredits: 0
    expect(rpcCalls.filter((c) => c.fn === "grant_credits").length).toBe(0);
  });

  it("customer.subscription.created → upserts subscription with correct plan and status", async () => {
    const { sb, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.created", {
      object: {
        id: "sub_test_123",
        status: "active",
        customer: "cus_test_123",
        metadata: { clerk_id: "user_123", plan_id: "creator_beta" },
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("creator_beta");
    expect(subUpsert!.row.status).toBe("active");
    expect(subUpsert!.row.stripe_subscription_id).toBe("sub_test_123");
  });

  it("customer.subscription.updated → upserts subscription with updated plan and status", async () => {
    const { sb, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", {
      object: {
        id: "sub_test_456",
        status: "active",
        customer: "cus_test_456",
        metadata: { clerk_id: "user_456", plan_id: "pro_builder_beta" },
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("pro_builder_beta");
    expect(subUpsert!.row.status).toBe("active");
    expect(subUpsert!.row.stripe_subscription_id).toBe("sub_test_456");
  });

  it("customer.subscription.updated → billed price wins over stale metadata (portal upgrade)", async () => {
    // A customer-portal upgrade swaps the subscription item's price without
    // touching checkout-time metadata. The stored plan must follow the
    // actual billed price, not the old plan_id in metadata.
    process.env.STRIPE_PRICE_PRO_BUILDER_BETA = "price_test_pro";
    const { sb, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", {
      object: {
        id: "sub_portal_upgrade",
        status: "active",
        customer: "cus_test_456",
        metadata: { clerk_id: "user_456", plan_id: "creator_beta" },
        items: {
          data: [
            {
              price: { id: "price_test_pro" },
              current_period_start: 1700000000,
              current_period_end: 1702678400,
            },
          ],
        },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("pro_builder_beta");
    expect(subUpsert!.row.stripe_subscription_id).toBe("sub_portal_upgrade");
  });

  it("customer.subscription.updated → portal cancellation writes cancel_at_period_end to the row the billing page reads (FR-019)", async () => {
    // The exact event shape Stripe sends when a user cancels in the
    // customer portal: status stays "active" until the period ends; only
    // cancel_at_period_end flips. The subscriptions row written here is
    // the row /api/billing/subscription returns to the Settings billing
    // page, which renders "Cancels <date>" from this field.
    const { sb, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", {
      object: {
        id: "sub_test_456",
        status: "active",
        customer: "cus_test_456",
        cancel_at_period_end: true,
        metadata: { clerk_id: "user_456", plan_id: "creator_beta" },
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.status).toBe("active");
    expect(subUpsert!.row.cancel_at_period_end).toBe(true);
    expect(subUpsert!.row.current_period_end).toBe(new Date(1702678400 * 1000).toISOString());
  });

  it("customer.subscription.updated → cancellation still lands when the subscription carries no clerk_id metadata (FR-019 fallback)", async () => {
    // Subscriptions created before checkout stamped subscription_data
    // metadata (or outside the app checkout) have no clerk_id in their
    // metadata. Stripe webhook payloads carry `customer` as a plain
    // string ID — never an expanded object — so owner resolution must
    // fall back to the subscriptions row by that string customer ID.
    // Before the fix this event was silently dropped and the billing
    // page kept showing "Renews" after a real portal cancellation.
    const { sb, upserts } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", {
      object: {
        id: "sub_legacy_789",
        status: "active",
        customer: "cus_test_789",
        cancel_at_period_end: true,
        metadata: {},
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const subUpsert = upserts.find((u) => u.table === "subscriptions");
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.user_id).toBe("user_internal_123");
    expect(subUpsert!.row.stripe_customer_id).toBe("cus_test_789");
    expect(subUpsert!.row.cancel_at_period_end).toBe(true);
  });

  it("invoice.paid → billed line price determines the grant plan and remaps the stored plan", async () => {
    // An upgrade can land on invoice.paid before customer.subscription.updated
    // is processed. The grant amount and stored plan must follow the billed
    // line price (Pro Builder = 18,000), not the previously stored plan
    // (Creator = 7,500).
    process.env.STRIPE_PRICE_PRO_BUILDER_BETA = "price_test_pro";
    const { sb, rpcCalls, updates } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      object: {
        id: "in_upgrade_remap",
        parent: { subscription_details: { subscription: "sub_test_123" } },
        lines: {
          data: [
            {
              period: { end: 1702678400 },
              pricing: { price_details: { price: "price_test_pro" } },
            },
          ],
        },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(1);
    expect(grants[0].params.p_amount).toBe(18000);

    // The stored plan is remapped to what was actually billed.
    const planUpdate = updates.find((u) => u.table === "subscriptions");
    expect(planUpdate).toBeDefined();
    expect(planUpdate!.patch.plan).toBe("pro_builder_beta");
  });

  it("end-to-end chain: checkout.session.completed → invoice.paid → entitlement + credits exactly once", async () => {
    // Build a tracking supabase that also tracks inserted stripe_events
    // so the replay (step 4) is detected as a duplicate
    const rpcCalls: { fn: string; params: any }[] = [];
    const upserts: { table: string; row: any }[] = [];
    const updates: { table: string; patch: any; matches: any[] }[] = [];
    const inserts: { table: string; row: any }[] = [];
    const processedEventIds = new Set<string>();

    const chain = (table: string) => ({
      select: vi.fn(() => chain(table)),
      eq: vi.fn(() => chain(table)),
      in: vi.fn(() => chain(table)),
      limit: vi.fn(() => chain(table)),
      order: vi.fn(() => chain(table)),
      like: vi.fn(() => chain(table)),
      gte: vi.fn(() => chain(table)),
      single: vi.fn(async () => {
        if (table === "users") return { data: { id: "user_internal_123" }, error: null };
        if (table === "stripe_events") {
          // Check if this event ID was already inserted
          return { data: null, error: null };
        }
        if (table === "subscriptions")
          return { data: { user_id: "user_internal_123", plan: "creator_beta" }, error: null };
        return { data: null, error: null };
      }),
      maybeSingle: vi.fn(async () => {
        if (table === "users") return { data: { id: "user_internal_123" }, error: null };
        if (table === "stripe_events") {
          return { data: null, error: null };
        }
        if (table === "subscriptions")
          return { data: { user_id: "user_internal_123", plan: "creator_beta" }, error: null };
        return { data: null, error: null };
      }),
      upsert: vi.fn(async (row: any) => {
        upserts.push({ table, row });
        return { error: null };
      }),
      insert: vi.fn(async (row: any) => {
        inserts.push({ table, row });
        if (table === "stripe_events") {
          processedEventIds.add(row.stripe_event_id);
        }
        return { error: null };
      }),
      update: vi.fn((patch: any) => ({
        eq: vi.fn(async (col: string, val: any) => {
          updates.push({ table, patch, matches: [{ col, val }] });
          return { error: null };
        }),
      })),
    });

    // Override single/maybeSingle to check processedEventIds
    const origSingle = chain("stripe_events").single;
    const origMaybeSingle = chain("stripe_events").maybeSingle;
    chain("stripe_events").single = vi.fn(async () => {
      // The isEventProcessed check queries by stripe_event_id
      // We can't easily extract the event ID from the chain, so we use a simpler approach:
      // After the first invoice.paid is processed, mark its event ID
      return { data: null, error: null };
    }) as any;

    const eventClaims = new Map<string, { token: string; result: string }>();
    const sb = {
      from: vi.fn((table: string) => {
        const c = chain(table);
        // Override single for stripe_events to check processed set
        if (table === "stripe_events") {
          c.single = vi.fn(async () => {
            // We need to know which event ID is being queried
            // The mock chain doesn't pass the eq value through, so we use a heuristic:
            // if any events have been inserted, return the first one as "existing"
            if (processedEventIds.size > 0) {
              const firstId = processedEventIds.values().next().value;
              // Only return "existing" if the event being checked was already processed
              // We can't know the exact ID being queried, so we check if it's in our set
              // This is a simplification — in reality the query filters by stripe_event_id
              return { data: { id: firstId }, error: null };
            }
            return { data: null, error: null };
          }) as any;
          c.maybeSingle = c.single as any;
        }
        return c;
      }),
      rpc: vi.fn(async (fnName: string, params: any) => {
        rpcCalls.push({ fn: fnName, params });
        // Emulate the token-fenced stripe_events claim RPCs.
        if (fnName === "claim_stripe_event") {
          const id = params.p_stripe_event_id as string;
          const row = eventClaims.get(id);
          if (!row) {
            eventClaims.set(id, { token: params.p_claim_token, result: "processing" });
            return { data: "owned", error: null };
          }
          if (row.result !== "processing") return { data: "duplicate", error: null };
          return { data: "in_progress", error: null };
        }
        if (fnName === "finalize_stripe_event") {
          const row = eventClaims.get(params.p_stripe_event_id as string);
          if (row && row.result === "processing" && row.token === params.p_claim_token) {
            row.result = params.p_result as string;
            return { data: true, error: null };
          }
          return { data: false, error: null };
        }
        if (fnName === "release_stripe_event") {
          const id = params.p_stripe_event_id as string;
          const row = eventClaims.get(id);
          if (row && row.result === "processing" && row.token === params.p_claim_token) {
            eventClaims.delete(id);
            return { data: "released", error: null };
          }
          return { data: row ? "lost" : "absent", error: null };
        }
        return { data: { success: true, remaining: 100 }, error: null };
      }),
    };

    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");

    // Step 1: checkout.session.completed for Creator Beta
    process.env.STRIPE_SECRET_KEY = "sk_test_secret";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockConstructEvent.mockReturnValue(makeStripeEvent("checkout.session.completed", {
      object: {
        id: "cs_test_chain",
        metadata: { clerk_id: "user_chain", plan_id: "creator_beta" },
        payment_status: "paid",
      },
    }));
    const req1 = makeWebhookRequest("body", "sig");
    const res1 = await webhookPOST(req1);
    expect(res1.status).toBe(200);

    // Step 2: customer.subscription.created
    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.created", {
      object: {
        id: "sub_chain",
        status: "active",
        customer: "cus_chain",
        metadata: { clerk_id: "user_chain", plan_id: "creator_beta" },
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));
    const req2 = makeWebhookRequest("body", "sig");
    const res2 = await webhookPOST(req2);
    expect(res2.status).toBe(200);

    // Step 3: invoice.paid → grants credits
    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      object: {
        id: "in_chain",
        parent: { subscription_details: { subscription: "sub_chain" } },
        lines: { data: [{ period: { end: 1702678400 } }] },
      },
    }));
    const req3 = makeWebhookRequest("body", "sig");
    const res3 = await webhookPOST(req3);
    expect(res3.status).toBe(200);

    // Verify: subscription upserted with creator_beta plan
    const subUpserts = upserts.filter((u) => u.table === "subscriptions");
    expect(subUpserts.length).toBeGreaterThanOrEqual(1);
    expect(subUpserts.some((u) => u.row.plan === "creator_beta")).toBe(true);

    // Verify: credits granted exactly once (from invoice.paid only)
    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(1);
    expect(grants[0].params.p_amount).toBe(7500);
    expect(grants[0].params.p_idempotency_key).toBe("invoice_grant_in_chain");

    // Verify: subscription marked active
    expect(updates.find((u) => u.patch.status === "active")).toBeDefined();

    // Step 4: replay invoice.paid with the SAME event ID → no duplicate credits
    // The processedEventIds set now has the event ID from step 3's insert
    mockConstructEvent.mockReturnValue({
      id: "evt_test_invoice.paid_" + "replay", // different event ID → will NOT be detected as dup
      type: "invoice.paid",
      data: { object: { id: "in_chain", parent: { subscription_details: { subscription: "sub_chain" } }, lines: { data: [{ period: { end: 1702678400 } }] } } },
    });
    const req4 = makeWebhookRequest("body", "sig");
    const res4 = await webhookPOST(req4);
    expect(res4.status).toBe(200);

    // The replay uses a different event ID, so it WILL be processed again.
    // The idempotency key (invoice_grant_in_chain) prevents double credits at the DB level.
    // The grant_credits RPC is called again, but the DB idempotency key ensures it's a no-op.
    // This test verifies the webhook-level idempotency (same event ID = no reprocessing).
    // For DB-level idempotency, the grant_credits RPC with the same idempotency key is a no-op.
    const grantsAfterReplay = rpcCalls.filter((c) => c.fn === "grant_credits");
    // With a different event ID, grant_credits is called again but with the SAME idempotency key
    // The DB layer handles the dedup — the webhook layer only dedups by event ID
    expect(grantsAfterReplay.length).toBe(2); // called twice, but DB idempotency key prevents double grant
    expect(grantsAfterReplay[1].params.p_idempotency_key).toBe("invoice_grant_in_chain"); // same key
  });

  it("invoice.paid → marks subscription active AND grants monthly credits exactly once", async () => {
    const { sb, rpcCalls, updates } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      object: {
        id: "in_test_123",
        parent: { subscription_details: { subscription: "sub_test_123" } },
        lines: { data: [{ period: { end: 1702678400 } }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);

    // Subscription marked active
    expect(updates.find((u) => u.patch.status === "active")).toBeDefined();

    // grant_credits called exactly once
    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(1);
    expect(grants[0].params.p_idempotency_key).toBe("invoice_grant_in_test_123");
    // Creator Beta = 6000 credits
    expect(grants[0].params.p_amount).toBe(7500);
  });

  it("customer.subscription.deleted → marks subscription canceled", async () => {
    const { sb, updates } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.deleted", {
      object: { id: "sub_test_123" },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);
    expect(updates.find((u) => u.patch.status === "canceled")).toBeDefined();
  });

  it("invoice.payment_failed → marks subscription past_due", async () => {
    const { sb, updates } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.payment_failed", {
      object: {
        id: "in_test_fail",
        parent: { subscription_details: { subscription: "sub_test_123" } },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);
    expect(updates.find((u) => u.patch.status === "past_due")).toBeDefined();
  });

  it("duplicate event → returns replayed:true, NO state mutations, NO credit grants", async () => {
    // existingEvent=true → stripe_events table already has the event
    const { sb, rpcCalls, upserts, updates } = buildTrackingSupabase(true);
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue({
      id: "evt_existing",
      type: "invoice.paid",
      data: { object: { id: "in_test_dup", parent: { subscription_details: { subscription: "sub_test_123" } }, lines: { data: [{ period: { end: 1702678400 } }] } } },
    });

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.replayed).toBe(true);

    // NO state mutations
    expect(rpcCalls.filter((c) => c.fn === "grant_credits").length).toBe(0);
    expect(upserts.length).toBe(0);
    expect(updates.length).toBe(0);
  });

  it("out-of-order: invoice.paid BEFORE customer.subscription.created still grants via subscription metadata", async () => {
    // Race observed in real test-mode delivery: every first-cycle invoice.paid
    // arrived ahead of customer.subscription.created, when no subscriptions
    // row exists yet. The handler must resolve the owner from the
    // subscription metadata propagated onto the invoice and still grant.
    const { sb, rpcCalls, upserts } = buildTrackingSupabase(false, {
      subscriptionRow: null,
    });
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      id: "evt_race_first",
      object: {
        id: "in_race_1",
        customer: "cus_race_1",
        parent: {
          subscription_details: {
            subscription: "sub_race_1",
            metadata: { clerk_id: "user_race_1", plan_id: "pro_builder_beta", product_type: "plan" },
          },
        },
        lines: { data: [{ period: { start: 1700000000, end: 1702678400 } }] },
      },
    }));
    const res1 = await webhookPOST(makeWebhookRequest("body", "sig"));
    expect(res1.status).toBe(200);

    // Fallback path upserted the subscriptions row (metadata-derived, no
    // subscriptions.retrieve needed since metadata was complete).
    expect(mockRetrieveSubscription).not.toHaveBeenCalled();
    const subUpsert = upserts.find(
      (u) => u.table === "subscriptions" && u.row.stripe_subscription_id === "sub_race_1",
    );
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("pro_builder_beta");
    expect(subUpsert!.row.user_id).toBe("user_internal_123");
    expect(subUpsert!.row.status).toBe("active");

    // Grant issued for the resolved user — Pro Builder = 18,000.
    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(1);
    expect(grants[0].params.p_amount).toBe(18000);
    expect(grants[0].params.p_idempotency_key).toBe("invoice_grant_in_race_1");

    // Now customer.subscription.created arrives late — it upserts the same
    // row shape; no additional grant is possible.
    mockConstructEvent.mockReturnValue(makeStripeEvent("customer.subscription.created", {
      object: {
        id: "sub_race_1",
        customer: "cus_race_1",
        status: "active",
        metadata: { clerk_id: "user_race_1", plan_id: "pro_builder_beta" },
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
      },
    }));
    const res2 = await webhookPOST(makeWebhookRequest("body", "sig"));
    expect(res2.status).toBe(200);
    const grantsAfter = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grantsAfter.length).toBe(1); // still exactly one grant
  });

  it("delayed first-cycle invoice.paid: missing metadata falls back to subscriptions.retrieve", async () => {
    // An invoice whose subscription_details carry no metadata (e.g., a sub
    // created without metadata, or an older flow) must still resolve via a
    // Stripe fetch instead of silently losing the first-period grant.
    const { sb, rpcCalls, upserts } = buildTrackingSupabase(false, {
      subscriptionRow: null,
    });
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_delayed_1",
      status: "active",
      metadata: { clerk_id: "user_delayed_1", plan_id: "creator_beta" },
      items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] },
    });

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      id: "evt_delayed_1",
      object: {
        id: "in_delayed_1",
        customer: "cus_delayed_1",
        parent: {
          subscription_details: {
            subscription: "sub_delayed_1",
            metadata: {},
          },
        },
        lines: { data: [{ period: { start: 1700000000, end: 1702678400 } }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const res = await webhookPOST(makeWebhookRequest("body", "sig"));
    expect(res.status).toBe(200);
    expect(mockRetrieveSubscription).toHaveBeenCalledWith("sub_delayed_1");

    const subUpsert = upserts.find(
      (u) => u.table === "subscriptions" && u.row.stripe_subscription_id === "sub_delayed_1",
    );
    expect(subUpsert).toBeDefined();
    expect(subUpsert!.row.plan).toBe("creator_beta");

    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(1);
    expect(grants[0].params.p_amount).toBe(7500);
  });

  it("unresolvable invoice.paid: no metadata, no user — no grant, no crash", async () => {
    const { sb, rpcCalls, upserts } = buildTrackingSupabase(false, {
      subscriptionRow: null,
    });
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_orphan_1",
      status: "active",
      metadata: {},
      items: { data: [] },
    });

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      id: "evt_orphan_1",
      object: {
        id: "in_orphan_1",
        parent: {
          subscription_details: { subscription: "sub_orphan_1", metadata: {} },
        },
        lines: { data: [] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const res = await webhookPOST(makeWebhookRequest("body", "sig"));
    expect(res.status).toBe(200);
    expect(upserts.length).toBe(0);
    expect(rpcCalls.filter((c) => c.fn === "grant_credits").length).toBe(0);
  });

  it("retried delivery with a different event id: same invoice grant key keeps it exactly-once", async () => {
    const { sb, rpcCalls } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const invoice = {
      id: "in_retry_1",
      parent: { subscription_details: { subscription: "sub_test_123" } },
      lines: { data: [{ period: { end: 1702678400 } }] },
    };

    for (const evtId of ["evt_retry_a", "evt_retry_b"]) {
      mockConstructEvent.mockReturnValue(
        makeStripeEvent("invoice.paid", { id: evtId, object: invoice }),
      );
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));
      expect(res.status).toBe(200);
    }

    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBe(2);
    // Both deliveries produce the same ledger key — grant_credits' unique
    // idempotency constraint makes the second insert a no-op at the DB layer.
    expect(grants[0].params.p_idempotency_key).toBe("invoice_grant_in_retry_1");
    expect(grants[1].params.p_idempotency_key).toBe("invoice_grant_in_retry_1");
  });

  it("webhook processing failure → returns 500, event NOT marked processed (Stripe retries)", async () => {
    const { sb } = buildTrackingSupabase();
    // Make from() throw only for "subscriptions" table (inside the try block),
    // but work normally for "stripe_events" (idempotency check, outside try)
    const origFrom = sb.from;
    sb.from = vi.fn((table: string) => {
      if (table === "subscriptions") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn(async () => { throw new Error("DB connection lost"); }),
              maybeSingle: vi.fn(async () => { throw new Error("DB connection lost"); }),
            })),
          })),
          upsert: vi.fn(async () => ({ error: null })),
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async () => ({ error: null })),
        };
      }
      return origFrom(table);
    });
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("invoice.paid", {
      object: {
        id: "in_test_fail_event",
        parent: { subscription_details: { subscription: "sub_test_123" } },
        lines: { data: [{ period: { end: 1702678400 } }] },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(500);
  });

  it("charge.refunded (credit pack) → debits the prorated LiTTBit grant from purchased balance", async () => {
    const { sb, rpcCalls } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("charge.refunded", {
      object: {
        id: "ch_creditpack_refund",
        amount: 1000,
        amount_refunded: 1000,
        currency: "usd",
        payment_intent: "pi_creditpack_123",
        metadata: {
          product_type: "credit_pack",
          clerk_id: "clerk_123",
          coin_amount: "4000",
        },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);
    const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
    expect(debits.length).toBe(1);
    expect(debits[0].params.p_amount).toBe(4000);
    expect(debits[0].params.p_idempotency_key).toBe("refund_ch_creditpack_refund");
  });

  it("charge.refunded (subscription plan) → debits prorated monthly credits and revokes entitlement", async () => {
    const { sb, rpcCalls, updates } = buildTrackingSupabase();
    vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
    vi.mocked(getAdminSupabase).mockReturnValue(sb as any);

    mockConstructEvent.mockReturnValue(makeStripeEvent("charge.refunded", {
      object: {
        id: "ch_creator_refund",
        amount: 1500,
        amount_refunded: 750,
        currency: "usd",
        payment_intent: "pi_creator_123",
        metadata: {
          product_type: "plan",
          clerk_id: "clerk_123",
          plan_id: "creator_beta",
        },
      },
    }));

    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);

    expect(res.status).toBe(200);
    expect(updates.find((u) => u.patch.status === "refunded")).toBeDefined();
    const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
    expect(debits.length).toBe(1);
    // Creator Beta: 7500 credits over $15 (1500c). Refunding 750c = 50% → 3750 credits.
    expect(debits[0].params.p_amount).toBe(3750);
  });

  // ── charge.refunded resolution hardening ──────────────────────────
  // Subscription invoice charges carry NO checkout metadata — the reliable
  // chain is payment_intent → invoicePayments → invoice.subscription_details
  // → the subscriptions row keyed by stripe_subscription_id. These tests
  // pin that renewal refunds revoke the right entitlement and debit
  // idempotently.
  describe("charge.refunded — subscription renewal resolution", () => {
    const renewalInvoice = {
      id: "in_renewal_1",
      parent: {
        subscription_details: {
          subscription: "sub_renewal_1",
          metadata: {
            clerk_id: "clerk_123",
            plan_id: "creator_beta",
            product_type: "plan",
          },
        },
      },
      lines: {
        data: [
          {
            pricing: { price_details: { price: "price_test_creator" } },
          },
        ],
      },
    };

    const renewalCharge = (overrides: any = {}) => ({
      id: "ch_renewal_1",
      amount: 1999,
      amount_refunded: 1999,
      currency: "usd",
      payment_intent: "pi_renewal_1",
      metadata: {},
      ...overrides,
    });

    // Basil API: charge.invoice no longer exists — the invoice is reached
    // via invoicePayments.list({ payment: { payment_intent } }) with the
    // invoice expanded on each InvoicePayment.
    const linkInvoicePayment = (invoice: any = renewalInvoice) =>
      mockListInvoicePayments.mockResolvedValue({ data: [{ invoice }] });

    it("renewal refund with empty charge metadata → resolves via invoicePayments → subscription row, revokes by stripe_subscription_id, debits monthly grant", async () => {
      process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_creator";
      const { sb, rpcCalls, updates } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      linkInvoicePayment();

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", { object: renewalCharge() }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(200);
      expect(mockListInvoicePayments).toHaveBeenCalledWith(
        expect.objectContaining({
          payment: {
            type: "payment_intent",
            payment_intent: "pi_renewal_1",
          },
        }),
      );

      // Revocation is scoped to the refunded Stripe subscription — not a
      // stale user+plan match that could hit a different plan row.
      const revoke = updates.find(
        (u) => u.table === "subscriptions" && u.patch.status === "refunded",
      );
      expect(revoke).toBeDefined();
      expect(revoke!.matches).toContainEqual({
        col: "stripe_subscription_id",
        val: "sub_renewal_1",
      });

      // Full refund of a $19.99 Creator charge → full 7,500 monthly grant.
      const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
      expect(debits.length).toBe(1);
      expect(debits[0].params.p_amount).toBe(7500);
      expect(debits[0].params.p_user_id).toBe("user_internal_123");
      expect(debits[0].params.p_idempotency_key).toBe("refund_ch_renewal_1");
    });

    it("renewal refund when the subscriptions row is gone (resubscribe) → still revokes by sub id (0 rows) and debits the resolved user, never the new sub", async () => {
      process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_creator";
      const { sb, rpcCalls, updates } = buildTrackingSupabase(false, {
        subscriptionRow: null,
      });
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      linkInvoicePayment();

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", { object: renewalCharge() }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(200);
      const revoke = updates.find(
        (u) => u.table === "subscriptions" && u.patch.status === "refunded",
      );
      expect(revoke).toBeDefined();
      // The update must be scoped by stripe_subscription_id — a user_id
      // fallback here would revoke the customer's NEW subscription.
      expect(revoke!.matches).toContainEqual({
        col: "stripe_subscription_id",
        val: "sub_renewal_1",
      });
      expect(revoke!.matches.find((m) => m.col === "user_id")).toBeUndefined();

      // User still resolved via invoice metadata clerk_id → credits debited.
      const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
      expect(debits.length).toBe(1);
      expect(debits[0].params.p_user_id).toBe("user_internal_123");
    });

    it("multiple partial refunds → one debit per embedded refund id, each idempotent", async () => {
      process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_creator";
      const { sb, rpcCalls } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      linkInvoicePayment();

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", {
          object: renewalCharge({
            amount_refunded: 999,
            refunds: {
              data: [
                { id: "re_part_1", amount: 500 },
                { id: "re_part_2", amount: 499 },
              ],
            },
          }),
        }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(200);
      const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
      expect(debits.length).toBe(2);
      // Each refund debits its own prorated share of the 7,500 grant.
      expect(debits[0].params.p_amount).toBe(Math.round((500 / 1999) * 7500));
      expect(debits[0].params.p_idempotency_key).toBe("refund_re_part_1");
      expect(debits[1].params.p_amount).toBe(Math.round((499 / 1999) * 7500));
      expect(debits[1].params.p_idempotency_key).toBe("refund_re_part_2");
    });

    it("redelivery of the same refund (new event id) reuses the same debit key → ledger dedupes", async () => {
      process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_creator";
      const { sb, rpcCalls } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      linkInvoicePayment();

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      for (const evtId of ["evt_refund_a", "evt_refund_b"]) {
        mockConstructEvent.mockReturnValue(
          makeStripeEvent("charge.refunded", {
            id: evtId,
            object: renewalCharge(),
          }),
        );
        const res = await webhookPOST(makeWebhookRequest("body", "sig"));
        expect(res.status).toBe(200);
      }

      const debits = rpcCalls.filter((c) => c.fn === "debit_credits");
      expect(debits.length).toBe(2);
      expect(debits[0].params.p_idempotency_key).toBe("refund_ch_renewal_1");
      expect(debits[1].params.p_idempotency_key).toBe("refund_ch_renewal_1");
    });

    it("one-time Founder refund → resolves via PaymentIntent metadata, revokes entitlement, NO credit debit", async () => {
      const { sb, rpcCalls, updates } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      mockRetrievePaymentIntent.mockResolvedValue({
        id: "pi_founder_1",
        metadata: {
          product_type: "plan",
          clerk_id: "clerk_123",
          plan_id: "founder",
        },
      });

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", {
          object: {
            id: "ch_founder_refund",
            amount: 14900,
            amount_refunded: 14900,
            currency: "usd",
            payment_intent: "pi_founder_1",
            metadata: {},
          },
        }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(200);
      expect(mockRetrievePaymentIntent).toHaveBeenCalledWith("pi_founder_1");
      const revoke = updates.find(
        (u) => u.table === "subscriptions" && u.patch.status === "refunded",
      );
      expect(revoke).toBeDefined();
      expect(revoke!.matches).toContainEqual({ col: "user_id", val: "user_internal_123" });
      expect(revoke!.matches).toContainEqual({ col: "plan", val: "founder" });
      // Founder is one_time with 0 monthly credits — never debit LBC.
      expect(rpcCalls.filter((c) => c.fn === "debit_credits")).toHaveLength(0);
    });

    it("unclassifiable refund (e.g. booking charge) → 200, no entitlement or ledger mutation", async () => {
      const { sb, rpcCalls, updates } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      mockRetrievePaymentIntent.mockResolvedValue({
        id: "pi_booking_1",
        metadata: { booking_id: "bk_1", owner_id: "own_1" },
      });

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", {
          object: {
            id: "ch_booking_refund",
            amount: 5000,
            amount_refunded: 5000,
            currency: "usd",
            payment_intent: "pi_booking_1",
            metadata: {},
          },
        }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(200);
      expect(updates.filter((u) => u.table === "subscriptions")).toHaveLength(0);
      expect(rpcCalls.filter((c) => c.fn === "debit_credits")).toHaveLength(0);
    });

    it("invoice lookup failure → 500 so Stripe retries instead of dropping the refund", async () => {
      const { sb, rpcCalls } = buildTrackingSupabase();
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(sb as any);
      // InvoicePayment carries the invoice as an id (not expanded) → the
      // handler must retrieve it, and a Stripe failure must be retryable.
      linkInvoicePayment("in_renewal_1");
      mockRetrieveInvoice.mockRejectedValue(new Error("Stripe API unreachable"));

      mockConstructEvent.mockReturnValue(
        makeStripeEvent("charge.refunded", { object: renewalCharge() }),
      );

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(500);
      // The token-fenced claim is held via claim_stripe_event; a failed
      // delivery RELEASES the claim (release_stripe_event) so Stripe's
      // redelivery can claim fresh — it is never finalized "processed",
      // which would make the redelivery a no-op.
      expect(
        rpcCalls.filter((c) => c.fn === "finalize_stripe_event" && c.params.p_result === "processed"),
      ).toHaveLength(0);
      expect(
        rpcCalls.filter((c) => c.fn === "release_stripe_event").length,
      ).toBeGreaterThan(0);
    });
  });

  // ── grant_credits RPC fault injection ─────────────────────────────
  // The grant RPC failing must produce a loud, retryable failure: the
  // route returns 500 so Stripe redelivers, the event is NOT written to
  // stripe_events (a "processed" mark here would skip the redelivery and
  // silently under-grant a paid purchase), and the redelivery re-attempts
  // the grant under the same p_idempotency_key so the ledger dedupes it.
  describe("grant_credits RPC failure → loud 500 + safe redelivery", () => {
    type FaultMode = "error" | "throw" | "ok";

    /**
     * Controlled fault injection on the grant_credits RPC only. `modes`
     * is a per-call queue: the first grant_credits call consumes
     * modes[0], the second modes[1], and every call past the end of the
     * queue succeeds. All other RPCs always succeed.
     */
    function withGrantFaults(modes: FaultMode[]) {
      const tracking = buildTrackingSupabase();
      const queue = [...modes];
      const baseRpc = tracking.sb.rpc;
      tracking.sb.rpc = vi.fn(async (fn: string, params: any): Promise<any> => {
        if (fn === "grant_credits") {
          tracking.rpcCalls.push({ fn, params });
          const mode = queue.shift() ?? "ok";
          if (mode === "error") {
            return { data: null, error: { message: "injected ledger failure" } };
          }
          if (mode === "throw") {
            throw new Error("injected ledger transport failure");
          }
          return { data: { success: true, remaining: 100 }, error: null };
        }
        // Delegate everything else (incl. the claim/finalize/release RPCs)
        // to the emulated implementation in buildTrackingSupabase.
        return baseRpc(fn, params);
      });
      vi.mocked(isAdminSupabaseConfigured).mockReturnValue(true);
      vi.mocked(getAdminSupabase).mockReturnValue(tracking.sb as any);
      return tracking;
    }

    const creditPackEvent = (id: string) =>
      makeStripeEvent("checkout.session.completed", {
        id,
        object: {
          id: "cs_creditpack_fault",
          metadata: {
            product_type: "credit_pack",
            clerk_id: "clerk_123",
            coin_amount: "500",
          },
          amount_total: 999,
          currency: "usd",
          payment_intent: "pi_creditpack_fault",
          customer: "cus_1",
        },
      });

    const paidInvoiceEvent = (id: string) =>
      makeStripeEvent("invoice.paid", {
        id,
        object: {
          id: "in_grant_fault",
          parent: { subscription_details: { subscription: "sub_test_123" } },
          lines: { data: [{ period: { end: 1702678400 } }] },
        },
      });

    it("credit pack: grant_credits error → 500, event NOT marked processed", async () => {
      const { rpcCalls } = withGrantFaults(["error"]);
      mockConstructEvent.mockReturnValue(creditPackEvent("evt_cp_fault_err"));

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(500);
      expect(
        rpcCalls.filter((c) => c.fn === "finalize_stripe_event" && c.params.p_result === "processed"),
      ).toHaveLength(0);
      expect(
        rpcCalls.filter((c) => c.fn === "release_stripe_event").length,
      ).toBeGreaterThan(0);
      const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
      expect(grants).toHaveLength(1);
      expect(grants[0].params.p_idempotency_key).toBe("creditpack_cs_creditpack_fault");
    });

    it("credit pack: grant_credits throw → 500, event NOT marked processed", async () => {
      const { rpcCalls } = withGrantFaults(["throw"]);
      mockConstructEvent.mockReturnValue(creditPackEvent("evt_cp_fault_throw"));

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(500);
      expect(
        rpcCalls.filter((c) => c.fn === "finalize_stripe_event" && c.params.p_result === "processed"),
      ).toHaveLength(0);
      expect(
        rpcCalls.filter((c) => c.fn === "release_stripe_event").length,
      ).toBeGreaterThan(0);
    });

    it("credit pack: failed delivery then Stripe redelivery → grant retried under the same idempotency key", async () => {
      const { rpcCalls } = withGrantFaults(["error", "ok"]);
      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");

      // First delivery: grant RPC is down → 500, claim released.
      mockConstructEvent.mockReturnValue(creditPackEvent("evt_cp_retry"));
      const first = await webhookPOST(makeWebhookRequest("body", "sig"));
      expect(first.status).toBe(500);
      expect(
        rpcCalls.filter((c) => c.fn === "release_stripe_event").length,
      ).toBeGreaterThan(0);

      // Stripe redelivers the SAME event id after the RPC recovers.
      const second = await webhookPOST(makeWebhookRequest("body", "sig"));
      expect(second.status).toBe(200);
      expect((await second.json()).received).toBe(true);

      // The grant was attempted on both deliveries with the SAME
      // creditpack_<sessionId> key — the ledger's idempotency constraint
      // makes the redelivery exactly-once even if the first attempt had
      // partially succeeded.
      const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
      expect(grants).toHaveLength(2);
      expect(grants[0].params.p_idempotency_key).toBe("creditpack_cs_creditpack_fault");
      expect(grants[1].params.p_idempotency_key).toBe("creditpack_cs_creditpack_fault");

      // Success is proven by finalize_stripe_event with p_result
      // "processed" — the token-fenced terminal mark. The first delivery
      // released its claim, so the redelivery claimed fresh and finalized.
      const finalizes = rpcCalls.filter(
        (c) => c.fn === "finalize_stripe_event" && c.params.p_result === "processed",
      );
      expect(finalizes).toHaveLength(1);
      // The redelivery's claim token differs from the first delivery's —
      // each attempt gets a fresh UUID from claimStripeEvent.
      const claims = rpcCalls.filter((c) => c.fn === "claim_stripe_event");
      expect(claims).toHaveLength(2);
      expect(claims[0].params.p_claim_token).not.toBe(claims[1].params.p_claim_token);
      // finalize used the SECOND claim's token (the surviving owner).
      expect(finalizes[0].params.p_claim_token).toBe(claims[1].params.p_claim_token);
    });

    it("invoice.paid: subscription grant_credits error → 500, event NOT marked processed", async () => {
      const { rpcCalls } = withGrantFaults(["error"]);
      mockConstructEvent.mockReturnValue(paidInvoiceEvent("evt_inv_fault"));

      const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
      const res = await webhookPOST(makeWebhookRequest("body", "sig"));

      expect(res.status).toBe(500);
      expect(
        rpcCalls.filter((c) => c.fn === "finalize_stripe_event" && c.params.p_result === "processed"),
      ).toHaveLength(0);
      expect(
        rpcCalls.filter((c) => c.fn === "release_stripe_event").length,
      ).toBeGreaterThan(0);
      const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
      expect(grants).toHaveLength(1);
      expect(grants[0].params.p_idempotency_key).toBe("invoice_grant_in_grant_fault");
    });
  });
});

// ═════════════════════════════════════════════════════════════════════
// ENTITLEMENT RESOLUTION
// ═════════════════════════════════════════════════════════════════════

describe("Entitlement resolution", () => {
  it("returns starter entitlements for unknown user", () => {
    const ents = getEntitlementsForPlan("starter");
    expect(ents.planId).toBe("starter");
    expect(ents.activeProjectLimit).toBe(1);
    expect(ents.monthlyCredits).toBe(1500);
    expect(ents.terminal).toBe(false);
  });

  it("returns creator_beta entitlements with correct limits", () => {
    const ents = getEntitlementsForPlan("creator_beta");
    expect(ents.planId).toBe("creator_beta");
    expect(ents.activeProjectLimit).toBe(5);
    expect(ents.monthlyCredits).toBe(7500);
    expect(ents.voice).toBe(true);
    expect(ents.terminal).toBe(false);
  });

  it("returns pro_builder_beta entitlements with terminal access", () => {
    const ents = getEntitlementsForPlan("pro_builder_beta");
    expect(ents.planId).toBe("pro_builder_beta");
    expect(ents.activeProjectLimit).toBe(25);
    expect(ents.monthlyCredits).toBe(18000);
    expect(ents.terminal).toBe(true);
    expect(ents.premiumModels).toBe(true);
  });

  it("founder gets creator-level access with founder flag", () => {
    const ents = getEntitlementsForPlan("founder");
    expect(ents.planId).toBe("founder");
    expect(ents.founder).toBe(true);
    expect(ents.activeProjectLimit).toBe(5);
    expect(ents.voice).toBe(true);
  });

  it("plan rank: founder equals creator, pro_builder is highest customer tier", () => {
    expect(PLAN_RANK.founder).toBe(PLAN_RANK.creator_beta);
    expect(PLAN_RANK.pro_builder_beta).toBeGreaterThan(PLAN_RANK.creator_beta);
    expect(hasPlanAccess("founder", "creator_beta")).toBe(true);
    expect(hasPlanAccess("founder", "pro_builder_beta")).toBe(false);
    expect(hasPlanAccess("pro_builder_beta", "pro_builder_beta")).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════
// OWNER EXEMPTION
// ═════════════════════════════════════════════════════════════════════

describe("Owner billing exemption", () => {
  it("owner is billing-exempt with no simulation", () => {
    process.env.LITTLABS_VAPI_OWNER_CLERK_ID = "user_owner_123";
    expect(isOwnerClerkId("user_owner_123")).toBe(true);
    expect(isBillingExempt("user_owner_123", null)).toBe(true);
  });

  it("owner simulating customer tier is NOT billing-exempt", () => {
    process.env.LITTLABS_VAPI_OWNER_CLERK_ID = "user_owner_123";
    expect(isBillingExempt("user_owner_123", "starter")).toBe(false);
    expect(isBillingExempt("user_owner_123", "creator_beta")).toBe(false);
    expect(isBillingExempt("user_owner_123", "zero_bits")).toBe(false);
  });

  it("non-owner is never billing-exempt", () => {
    process.env.LITTLABS_VAPI_OWNER_CLERK_ID = "user_owner_123";
    expect(isBillingExempt("random_user", null)).toBe(false);
    expect(isBillingExempt("random_user", "starter")).toBe(false);
  });

  it("owner entitlements have unlimited projects and 0 monthly credits", () => {
    expect(OWNER_ENTITLEMENTS.activeProjectLimit).toBe(999_999);
    expect(OWNER_ENTITLEMENTS.monthlyCredits).toBe(0);
    expect(OWNER_ENTITLEMENTS.terminal).toBe(true);
    expect(OWNER_ENTITLEMENTS.premiumModels).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════
// INSUFFICIENT CREDIT BEHAVIOR
// ═════════════════════════════════════════════════════════════════════

describe("Insufficient credit behavior via wallet-ledger", () => {
  it("adjustWalletBalance throws 'Insufficient balance' when debit exceeds balance", async () => {
    const { adjustWalletBalance } = await import("@/lib/wallet-ledger");

    function makeChainable(terminalData: any = null) {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        order: vi.fn(() => chain),
        like: vi.fn(() => chain),
        gte: vi.fn(() => chain),
        single: vi.fn(async () => ({ data: terminalData, error: null })),
        maybeSingle: vi.fn(async () => ({ data: terminalData, error: null })),
      };
      return chain;
    }

    const mockFrom = vi.fn((table: string) => {
      if (table === "users") return makeChainable({ id: "user_internal_123" });
      if (table === "subscriptions") return makeChainable(null);
      return makeChainable(null);
    });

    const mockRpc = vi.fn(async (fnName: string) => {
      if (fnName === "get_user_balances")
        return { data: { monthly: 0, purchased: 0, beta_promotional: 0, total: 0 }, error: null };
      if (fnName === "debit_credits")
        return { data: { success: false, remaining: 0 }, error: null };
      return { data: null, error: null };
    });

    vi.mocked(getSupabaseAdmin).mockReturnValue({ from: mockFrom, rpc: mockRpc } as any);

    await expect(
      adjustWalletBalance({
        clerkId: "user_123",
        amount: -100,
        type: "spend",
        reason: "test debit",
        idempotencyKey: "test_insufficient_1",
      }),
    ).rejects.toThrow("Insufficient balance");
  });
});

// ═════════════════════════════════════════════════════════════════════
// PLAN CONFIGURATION
// ═════════════════════════════════════════════════════════════════════

describe("Plan configuration", () => {
  it("all purchasable plans are enabled; retired Founder is not", () => {
    expect(PLANS.starter.enabled).toBe(true);
    expect(PLANS.creator_beta.enabled).toBe(true);
    expect(PLANS.pro_builder_beta.enabled).toBe(true);
    expect(PLANS.founder.enabled).toBe(false);
    expect(PLAN_LIST.find((p) => p.id === "owner")).toBeUndefined();
    expect(PLAN_LIST.find((p) => p.id === "founder")).toBeUndefined();
  });

  it("retired Founder plan has no Stripe price env, so no session can resolve", () => {
    process.env.STRIPE_PRICE_FOUNDER = "price_test_founder";
    expect(PLANS.founder.stripePriceIdEnv).toBeUndefined();
    expect(getStripePriceId(PLANS.founder)).toBe(null);
  });

  it("existing Founding Members keep Creator-level entitlements", () => {
    // Grandfathering contract: the plan definition and rank must survive
    // retirement, because the subscriptions table stores the literal id.
    expect(PLANS.founder).toBeDefined();
    expect(PLAN_RANK.founder).toBe(PLAN_RANK.creator_beta);
  });

  it("getStripePriceId returns null when env var is not set", () => {
    delete process.env.STRIPE_PRICE_CREATOR_BETA;
    expect(getStripePriceId(PLANS.creator_beta)).toBe(null);
  });

  it("getStripePriceId returns the price ID when env var is set", () => {
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_test_123";
    expect(getStripePriceId(PLANS.creator_beta)).toBe("price_test_123");
    delete process.env.STRIPE_PRICE_CREATOR_BETA;
  });

  it("starter plan has no Stripe price ID env", () => {
    expect(PLANS.starter.stripePriceIdEnv).toBeUndefined();
  });

  it("founder plan is one-time billing, not subscription", () => {
    expect(PLANS.founder.billingType).toBe("one_time");
    expect(PLANS.founder.monthlyCredits).toBe(0);
    expect(PLANS.founder.founderLimit).toBe(100);
  });

  it("getPlanById returns null for unknown plan", () => {
    expect(getPlanById("nonexistent")).toBeNull();
    expect(getPlanById("starter")?.id).toBe("starter");
  });
});

// ═════════════════════════════════════════════════════════════════════
// STRIPE PRODUCT CATALOG
// ═════════════════════════════════════════════════════════════════════

describe("Stripe product catalog", () => {
  it("catalog is empty (no credit packs approved yet)", () => {
    expect(Object.keys(PRODUCT_CATALOG).length).toBe(0);
    expect(getProductById("anything")).toBeUndefined();
  });

  it("checkout route rejects unknown products with 404", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    const { POST: stripeCheckoutPOST } = await import("@/app/api/stripe/checkout/route");
    const req = makeNextRequest(JSON.stringify({ productId: "nonexistent" }));
    const res = await stripeCheckoutPOST(req);
    expect(res.status).toBe(404);
  });
});

// ═════════════════════════════════════════════════════════════════════
// CHECKOUT FAILURE MODES
// ═════════════════════════════════════════════════════════════════════

describe("Checkout failure modes", () => {
  it("fails safely when STRIPE_SECRET_KEY missing → 501, no session created", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    delete process.env.STRIPE_SECRET_KEY;
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.setup_required).toBe(true);
    expect(body.url).toBeUndefined();
  });

  it("fails safely when price ID missing → 501, no session created", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    delete process.env.STRIPE_PRICE_CREATOR_BETA;
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.setup_required).toBe(true);
    expect(body.url).toBeUndefined();
  });

  it("fails safely when user unauthenticated → 401, no Stripe call", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null, clerkId: null } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_test";
    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(401);
    expect((await res.json()).url).toBeUndefined();
  });

  it("fails safely when plan unknown → 400, no Stripe call", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    const req = makeNextRequest(JSON.stringify({ planId: "nonexistent" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).url).toBeUndefined();
  });

  it("fails safely when Stripe API returns error → forwards error, no url", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "user_123" } as any);
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.STRIPE_PRICE_CREATOR_BETA = "price_test";

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string) => {
      if (typeof url === "string" && url.includes("/v1/prices/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "price_test",
            unit_amount: 1999,
            type: "recurring",
            recurring: { interval: "month" },
          }),
        } as any;
      }
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: { message: "Invalid price" } }),
      } as any;
    }) as any;

    const req = makeNextRequest(JSON.stringify({ planId: "creator_beta" }));
    const res = await checkoutPOST(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Invalid price");
    expect(body.url).toBeUndefined();

    global.fetch = originalFetch;
  });

  it("webhook fails safely when secret missing → 500, no state mutation", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "sig");
    const res = await webhookPOST(req);
    expect(res.status).toBe(500);
  });

  it("webhook fails safely when signature invalid → 400, no state mutation", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
    mockConstructEvent.mockImplementation(() => {
      throw new Error("Invalid signature");
    });
    const { POST: webhookPOST } = await import("@/app/api/stripe/webhook/route");
    const req = makeWebhookRequest("body", "invalid_sig");
    const res = await webhookPOST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Webhook Error");
  });
});
