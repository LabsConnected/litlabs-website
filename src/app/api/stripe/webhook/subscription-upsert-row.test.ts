import { describe, it, expect } from "vitest";
import { buildSubscriptionUpsertRow } from "./route";
import type Stripe from "stripe";

/**
 * D-E regression (2026-12-04 staging defect brief): after cancelling a
 * subscription in the Stripe customer portal, the app billing page kept
 * showing "Renews <date>" instead of reflecting the cancellation. Root
 * cause: the customer.subscription.updated handler's upsert never wrote
 * cancel_at_period_end at all — Stripe sends it, the column exists, but
 * nothing in this app ever read or wrote it.
 */
function fakeSubscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: "sub_123",
    customer: "cus_123",
    status: "active",
    cancel_at_period_end: false,
    items: {
      data: [
        {
          price: { id: "price_123" },
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

describe("buildSubscriptionUpsertRow", () => {
  it("writes cancel_at_period_end: false for a normal active subscription", () => {
    const row = buildSubscriptionUpsertRow(fakeSubscription(), "user-1", "creator_beta");
    expect(row.status).toBe("active");
    expect(row.cancel_at_period_end).toBe(false);
  });

  it("writes cancel_at_period_end: true after a portal cancellation — status stays active", () => {
    // This is the exact event shape Stripe sends on a portal cancellation:
    // status is still "active" (nothing ends until the period does); only
    // cancel_at_period_end flips. A fix that infers cancellation from
    // status alone would miss this entirely.
    const row = buildSubscriptionUpsertRow(
      fakeSubscription({ cancel_at_period_end: true }),
      "user-1",
      "creator_beta",
    );
    expect(row.status).toBe("active");
    expect(row.cancel_at_period_end).toBe(true);
  });

  it("threads current_period_end through unchanged regardless of cancellation", () => {
    const row = buildSubscriptionUpsertRow(
      fakeSubscription({ cancel_at_period_end: true }),
      "user-1",
      "creator_beta",
    );
    expect(row.current_period_end).toBe(new Date(1_702_592_000 * 1000).toISOString());
  });
});
