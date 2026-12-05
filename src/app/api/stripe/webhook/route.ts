// Stripe webhook handler — idempotent event processing, plan-based credit grants
import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import {
  getAdminSupabase,
  isAdminSupabaseConfigured,
} from "@/lib/supabase-admin";
import { PLANS, getStripePriceId, type PlanId } from "@/config/plans";
import { confirmBookingPayment, recordAudit } from "@/lib/business-operations";

type SbAdmin = NonNullable<ReturnType<typeof getAdminSupabase>>;

/**
 * A "processing" claim older than this is assumed abandoned — the holder's
 * function crashed, timed out, or was killed before releasing the claim.
 * A redelivery inside the window is answered 500 (never an
 * acknowledgement — nothing inside the system re-drives a claimed event,
 * so a 200 could lose it); only the stale takeover past this window lets
 * a redelivery claim the event fresh. Generous relative to typical
 * serverless function timeouts; still well inside Stripe's retry window.
 * Enforced inside claim_stripe_event.
 */
const STALE_CLAIM_MS = 5 * 60 * 1000;

type ClaimStatus = "claimed" | "replayed" | "in_progress" | "unclaimable";

interface EventClaim {
  status: ClaimStatus;
  /** Present only when status === "claimed" — required by finalize/release. */
  token?: string;
}

/**
 * Atomically claim a Stripe event via the token-fenced claim_stripe_event
 * RPC (migration 20261015240000_stripe_event_claim_token).
 *
 * The RPC inserts the row or takes over a stale "processing" claim under
 * FOR UPDATE and returns a per-attempt UUID claim_token. Only the token
 * that won can finalize or release the row — a stale worker that lost its
 * claim to a takeover can no longer mark the event processed.
 *
 * Outcomes:
 *   "claimed"      — this delivery owns the event; process it.
 *   "replayed"     — "duplicate": an earlier delivery already finalized
 *                    this event; acknowledge (200).
 *   "in_progress"  — a fresh claim is held by another delivery that is
 *                    still processing. NOT an acknowledgement case:
 *                    nothing inside the system re-drives a claimed
 *                    event, so the POST answers 500 and Stripe
 *                    redelivers — by then the claim has either
 *                    finalized (redelivery sees "duplicate") or gone
 *                    stale (redelivery takes it over, token-fenced).
 *   "unclaimable"  — RPC missing/error; Stripe must retry (500).
 */
async function claimStripeEvent(
  sb: SbAdmin,
  eventId: string,
  eventType: string,
): Promise<EventClaim> {
  const token = crypto.randomUUID();
  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
  const { data, error } = await sb.rpc("claim_stripe_event", {
    p_stripe_event_id: eventId,
    p_event_type: eventType,
    p_claim_token: token,
    p_stale_before: staleBefore,
  });
  if (error) {
    console.error(
      `[stripe.webhook] claim_stripe_event failed for ${eventId}: ${error.message}`,
    );
    return { status: "unclaimable" };
  }
  if (data === "owned") return { status: "claimed", token };
  if (data === "in_progress") return { status: "in_progress" };
  // "duplicate" — an earlier delivery already finalized this event.
  return { status: "replayed" };
}

/**
 * Finalize a claim we own. Returns false when the token no longer matches
 * (claim was taken over after going stale) — the new owner will finalize.
 */
async function finalizeStripeEvent(
  sb: SbAdmin,
  eventId: string,
  claimToken: string,
  result: string,
): Promise<boolean> {
  const { data, error } = await sb.rpc("finalize_stripe_event", {
    p_stripe_event_id: eventId,
    p_claim_token: claimToken,
    p_result: result,
  });
  if (error) {
    console.error(
      `[stripe.webhook] finalize_stripe_event failed for ${eventId}: ${error.message}`,
    );
    return false;
  }
  return data === true;
}

/**
 * Release a claim we own after a processing error: deletes the "processing"
 * row (token-fenced) so Stripe's retry can claim it fresh. A "lost"/"absent"
 * result means another worker owns or finished it — still safe to 500; the
 * retry will observe "duplicate" (and acknowledge) if the new owner has
 * finished, or "in_progress" (another retryable 500) while it still works.
 */
async function releaseStripeEvent(
  sb: SbAdmin,
  eventId: string,
  claimToken: string,
): Promise<void> {
  const { error } = await sb.rpc("release_stripe_event", {
    p_stripe_event_id: eventId,
    p_claim_token: claimToken,
  });
  if (error) {
    console.error(
      `[stripe.webhook] release_stripe_event failed for ${eventId}: ${error.message}`,
    );
  }
}

/**
 * Resolve a plan from a Stripe price ID using the configured STRIPE_PRICE_*
 * env vars (via PLANS + getStripePriceId). Returns null when the price is
 * unknown/unconfigured — callers fall back to subscription metadata.
 *
 * This is the entitlement source of truth for portal plan changes: an
 * upgrade/downgrade in the Stripe customer portal swaps the subscription's
 * price without touching checkout-time metadata.
 */
function planIdForStripePrice(priceId: string | null | undefined): PlanId | null {
  if (!priceId) return null;
  for (const plan of Object.values(PLANS)) {
    if (getStripePriceId(plan) === priceId) return plan.id;
  }
  return null;
}

/**
 * The `subscriptions` row for a `customer.subscription.updated` event —
 * extracted as a pure function so the field mapping is directly testable
 * without mocking Stripe signatures or the Supabase admin client.
 *
 * D-E (2026-12-04 staging defect brief): cancel_at_period_end is threaded
 * straight from Stripe, never inferred from status/date — a portal
 * cancellation keeps status "active" until the period actually ends, and
 * this field is the only signal Stripe sends for it. Previously omitted
 * entirely, so the billing page kept showing "Renews" after a real
 * cancellation.
 */
export function buildSubscriptionUpsertRow(
  sub: Stripe.Subscription,
  userId: string,
  planId: PlanId,
): {
  user_id: string;
  stripe_customer_id: string | undefined;
  stripe_subscription_id: string;
  plan: PlanId;
  status: Stripe.Subscription.Status;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  updated_at: string;
} {
  return {
    user_id: userId,
    stripe_customer_id:
      typeof sub.customer === "string" ? sub.customer : sub.customer?.id,
    stripe_subscription_id: sub.id,
    plan: planId,
    status: sub.status,
    current_period_start: sub.items?.data?.[0]?.current_period_start
      ? new Date(sub.items.data[0].current_period_start * 1000).toISOString()
      : null,
    current_period_end: sub.items?.data?.[0]?.current_period_end
      ? new Date(sub.items.data[0].current_period_end * 1000).toISOString()
      : null,
    cancel_at_period_end: sub.cancel_at_period_end,
    updated_at: new Date().toISOString(),
  };
}

/** The price actually billed on an invoice's primary line (basil shape). */
function invoiceLinePriceId(inv: Stripe.Invoice): string | null {
  const priceId = inv.lines?.data?.[0]?.pricing?.price_details?.price;
  return typeof priceId === "string" && priceId ? priceId : null;
}

interface RefundContext {
  clerkId?: string;
  /** Plan id claimed by checkout/invoice/PI metadata (never price-derived). */
  metaPlanId?: PlanId;
  /** Effective plan for sizing the credit debit. */
  planId?: PlanId | null;
  productType?: string;
  coinAmount?: number;
  /** Stripe subscription id when the charge paid a subscription invoice. */
  subscriptionId?: string | null;
  /** Internal user id resolved from the subscriptions row, when found. */
  userId?: string | null;
}

function metaString(
  meta: Record<string, string | undefined> | null | undefined,
  key: string,
): string | undefined {
  const v = meta?.[key];
  return typeof v === "string" && v ? v : undefined;
}

/**
 * The Stripe subscription id behind an invoice, tolerating both the basil
 * `parent.subscription_details.subscription` shape and the legacy
 * `invoice.subscription` field (string id or expanded object).
 */
function subscriptionIdFromInvoice(inv: Stripe.Invoice): string | null {
  const parentSub = inv.parent?.subscription_details?.subscription;
  const candidate =
    parentSub ??
    (inv as unknown as { subscription?: string | Stripe.Subscription | null })
      .subscription ??
    null;
  if (!candidate) return null;
  return typeof candidate === "string" ? candidate : candidate.id ?? null;
}

/**
 * Resolve what a refunded charge actually purchased.
 *
 * In the Basil API, Charge.invoice / PaymentIntent.invoice no longer exist —
 * the PaymentIntent → InvoicePayment → Invoice chain is the supported link.
 * Subscription invoice charges do NOT carry checkout metadata either: the
 * reliable path is payment_intent → invoicePayments → invoice
 * .subscription_details → the subscriptions row keyed by
 * stripe_subscription_id. One-time charges (Founder, credit packs) carry
 * their metadata on the PaymentIntent. Charge metadata is still read first
 * for legacy/direct flows.
 *
 * Stripe lookups are allowed to throw: a transient failure returns 500 so
 * Stripe redelivers the refund event instead of silently dropping it.
 */
async function resolveRefundContext(
  sb: NonNullable<ReturnType<typeof getAdminSupabase>>,
  stripe: Stripe,
  charge: Stripe.Charge,
): Promise<RefundContext> {
  const meta = (charge.metadata || {}) as Record<string, string | undefined>;
  const coinFrom = (v: string | undefined) => {
    if (!v) return undefined;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const ctx: RefundContext = {
    clerkId: metaString(meta, "clerk_id"),
    metaPlanId: metaString(meta, "plan_id") as PlanId | undefined,
    productType: metaString(meta, "product_type"),
    coinAmount: coinFrom(metaString(meta, "coin_amount")),
    subscriptionId: null,
    userId: null,
  };

  const piRef = charge.payment_intent;
  const piId = typeof piRef === "string" ? piRef : piRef?.id ?? null;

  // PaymentIntent → InvoicePayment → Invoice. A PI can settle multiple
  // invoices (partial payments); prefer the first that pins a subscription.
  if (piId) {
    const ipList = await stripe.invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: piId },
      expand: ["data.invoice"],
      limit: 3,
    });
    let inv: Stripe.Invoice | null = null;
    for (const ip of ipList.data ?? []) {
      const invRef = ip.invoice;
      let candidate: Stripe.Invoice | null = null;
      if (typeof invRef === "string") {
        candidate = await stripe.invoices.retrieve(invRef);
      } else if (
        invRef &&
        typeof invRef === "object" &&
        !("deleted" in invRef && invRef.deleted)
      ) {
        candidate = invRef as Stripe.Invoice;
      }
      if (!candidate) continue;
      inv = candidate;
      if (subscriptionIdFromInvoice(candidate)) break;
    }

    if (inv) {
      const invMeta = (inv.parent?.subscription_details?.metadata ??
        {}) as Record<string, string | undefined>;
      ctx.subscriptionId = subscriptionIdFromInvoice(inv);
      ctx.clerkId ??= metaString(invMeta, "clerk_id");
      ctx.metaPlanId ??= metaString(invMeta, "plan_id") as PlanId | undefined;
      ctx.productType ??= metaString(invMeta, "product_type");
      ctx.coinAmount ??= coinFrom(metaString(invMeta, "coin_amount"));

      // The billed line price is the entitlement truth for this cycle; the
      // stored plan is the fallback when the price is not one we sell.
      const billedPlanId = planIdForStripePrice(invoiceLinePriceId(inv));
      if (ctx.subscriptionId) {
        const { data: subRow } = await sb
          .from("subscriptions")
          .select("user_id, plan")
          .eq("stripe_subscription_id", ctx.subscriptionId)
          .maybeSingle();
        if (subRow) {
          ctx.userId = subRow.user_id;
          ctx.planId =
            billedPlanId ??
            ((subRow.plan as PlanId | undefined) || null) ??
            ctx.metaPlanId ??
            null;
        } else {
          ctx.planId = billedPlanId ?? ctx.metaPlanId ?? null;
        }
      } else {
        ctx.planId = billedPlanId ?? ctx.metaPlanId ?? null;
      }
    }
  }

  // One-time charges are not linked to any invoice — their metadata lives
  // on the PaymentIntent. Fetch it only when what we have so far cannot
  // classify the purchase.
  const needsPiLookup =
    !!piId &&
    (!ctx.clerkId ||
      !ctx.productType ||
      (ctx.productType === "plan" && !ctx.metaPlanId && !ctx.planId) ||
      (ctx.productType === "credit_pack" && !ctx.coinAmount));
  if (needsPiLookup) {
    const pi = await stripe.paymentIntents.retrieve(piId);
    const piMeta = (pi.metadata || {}) as Record<string, string | undefined>;
    ctx.productType ??= metaString(piMeta, "product_type");
    ctx.clerkId ??= metaString(piMeta, "clerk_id");
    ctx.metaPlanId ??= metaString(piMeta, "plan_id") as PlanId | undefined;
    ctx.coinAmount ??= coinFrom(metaString(piMeta, "coin_amount"));
  }

  ctx.planId ??= ctx.metaPlanId ?? null;
  return ctx;
}

/**
 * Debit LiTTBits for a refunded charge.
 *
 * Each embedded Stripe refund object gets its own ledger idempotency key so
 * multiple partial refunds each debit their own prorated share exactly
 * once; when the refund list is not embedded, fall back to the cumulative
 * amount_refunded under the charge-level key (the pre-hardening behavior).
 * Debit failures are logged but not thrown — entitlement revocation is the
 * critical side effect and the ledger may legitimately refuse a debit when
 * the balance was already spent.
 */
async function debitRefundedCredits(
  sb: NonNullable<ReturnType<typeof getAdminSupabase>>,
  userId: string,
  creditsBase: number,
  charge: Stripe.Charge,
): Promise<void> {
  if (charge.amount <= 0 || creditsBase <= 0) return;
  const embedded = charge.refunds?.data ?? [];
  const attempts: { amount: number; key: string }[] = [];
  if (embedded.length > 0) {
    for (const r of embedded) {
      attempts.push({
        amount: Math.round((r.amount / charge.amount) * creditsBase),
        key: `refund_${r.id}`,
      });
    }
  } else if (charge.amount_refunded > 0) {
    attempts.push({
      amount: Math.round((charge.amount_refunded / charge.amount) * creditsBase),
      key: `refund_${charge.id}`,
    });
  }
  for (const a of attempts) {
    if (a.amount <= 0) continue;
    try {
      const { error } = await sb.rpc("debit_credits", {
        p_user_id: userId,
        p_amount: a.amount,
        p_category: "refund",
        p_description: `Refund for charge ${charge.id}`,
        p_idempotency_key: a.key,
      });
      if (error) {
        console.warn(
          `[stripe.webhook] refund debit failed for charge ${charge.id}: ${error.message}`,
        );
      }
    } catch (err) {
      console.warn(
        `[stripe.webhook] refund debit threw for charge ${charge.id}:`,
        err,
      );
    }
  }
}

async function creditCreditPack(
  clerkId: string,
  creditAmount: number,
  sessionId: string,
) {
  if (!isAdminSupabaseConfigured()) {
    return;
  }
  const sb = getAdminSupabase();
  const { data: user, error: userError } = await sb
    .from("users")
    .select("id")
    .eq("clerk_id", clerkId)
    .maybeSingle();
  if (userError) {
    // Do not mark a paid event processed while its recipient is unknown.
    // A redelivery uses the same grant idempotency key after DB recovery.
    throw new Error("Credit-pack user lookup failed");
  }
  if (!user) {
    // No entitlement target — permanent condition, do not retry.
    return;
  }
  // Use credit_ledger (atomic, idempotent). No legacy fallback —
  // the non-atomic read-then-write on wallets was a race condition.
  const { error } = await sb.rpc("grant_credits", {
    p_user_id: user.id,
    p_amount: creditAmount,
    p_category: "purchase",
    p_balance_bucket: "purchased",
    p_description: `Purchased ${creditAmount} LiTTBits via Stripe`,
    p_idempotency_key: `creditpack_${sessionId}`,
    p_reference_type: "stripe_checkout",
    p_reference_id: sessionId,
  });
  if (error) {
    // A failed grant must be detectable AND safely retryable: throwing
    // makes the route return 500 so Stripe redelivers the event, and the
    // creditpack_<sessionId> idempotency key prevents duplicate credits
    // on redelivery. Silently recording "processed" here would under-grant
    // a paid purchase with no retry path.
    throw new Error(`grant_credits failed: ${error.message}`);
  }
}

async function grantSubscriptionCredits(
  sb: NonNullable<ReturnType<typeof getAdminSupabase>>,
  userId: string,
  planId: PlanId,
  idempotencyKey: string,
  expiresAt?: string | null,
): Promise<void> {
  const plan = PLANS[planId];
  if (!plan || plan.monthlyCredits <= 0) return;
  const { error } = await sb.rpc("grant_credits", {
    p_user_id: userId,
    p_amount: plan.monthlyCredits,
    p_category: "subscription_grant",
    p_balance_bucket: "monthly",
    p_description: `${plan.name} monthly grant — ${plan.monthlyCredits} LiTTBits`,
    p_idempotency_key: idempotencyKey,
    p_reference_type: "subscription",
    p_expires_at: expiresAt ?? undefined,
  });
  if (error) {
    // Same contract as creditCreditPack: fail the event (500 → Stripe
    // retry) rather than silently under-grant; the invoice_grant_<inv>
    // idempotency key dedupes any redelivery.
    throw new Error(`grant_credits failed: ${error.message}`);
  }
}

export async function POST(req: NextRequest) {
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");
  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const key = process.env.STRIPE_SECRET_KEY;

  if (!key) {
    return NextResponse.json({ error: "No secret key" }, { status: 500 });
  }

  if (!signingSecret) {
    return NextResponse.json({ error: "No webhook secret" }, { status: 500 });
  }

  const stripe = new Stripe(key, { apiVersion: "2025-08-27.basil" });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig || "", signingSecret);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      { error: `Webhook Error: ${message}` },
      { status: 400 },
    );
  }

  const sb = isAdminSupabaseConfigured() ? getAdminSupabase() : null;

  // fulfill_agent_purchase / refund_agent_purchase atomically claim this
  // SAME stripe_events row themselves (INSERT ... ON CONFLICT DO NOTHING)
  // as their own idempotency gate. If the generic claim below also
  // inserted a row first, those RPCs would see it as already-claimed and
  // silently skip all real work (order/entitlement creation, or
  // revocation on refund) — deterministically, not just under a race. So:
  // determine up front whether this event will be handled by one of those
  // self-claiming RPCs, and if so, skip the generic claim entirely and let
  // the RPC be the sole, atomic source of truth for it.
  let agentOrderForRefund: { id: string } | null = null;
  let delegatesToSelfClaimingRpc = false;

  if (sb && event.type === "checkout.session.completed") {
    const sessionMeta = (event.data.object as Stripe.Checkout.Session).metadata || {};
    // Mirrors the exact condition the switch below uses to route to
    // fulfill_agent_purchase — checkout.session.completed has no DB-lookup
    // fallback, so metadata is authoritative here.
    delegatesToSelfClaimingRpc = sessionMeta.product_type === "agent" && !!sessionMeta.clerk_id;
  } else if (sb && event.type === "charge.refunded") {
    const refundCharge = event.data.object as Stripe.Charge;
    const refundChargeMeta = refundCharge.metadata || {};
    const refundPaymentIntentId = refundCharge.payment_intent as string | undefined;
    if (refundPaymentIntentId) {
      const { data: agentOrder } = await sb
        .from("marketplace_orders")
        .select("id")
        .eq("stripe_payment_intent_id", refundPaymentIntentId)
        .maybeSingle();
      if (agentOrder) {
        agentOrderForRefund = agentOrder as { id: string };
        delegatesToSelfClaimingRpc = true;
      }
    }
    // Metadata fallback — same secondary evidence the switch below uses.
    if (!delegatesToSelfClaimingRpc && refundChargeMeta.product_type === "agent" && refundPaymentIntentId) {
      delegatesToSelfClaimingRpc = true;
    }
  }

  // Idempotency: atomically claim the event before processing. Concurrent
  // deliveries of the same event cannot produce duplicate side effects —
  // claim_stripe_event fences the row with a per-attempt token that only
  // the winner can finalize or release.
  // Skipped when the event delegates to a self-claiming RPC (see above) —
  // that RPC's own claim is the sole gate for those events.
  let claimToken: string | null = null;
  if (sb && !delegatesToSelfClaimingRpc) {
    const claim = await claimStripeEvent(sb, event.id, event.type);
    if (claim.status === "unclaimable") {
      return NextResponse.json(
        { error: "Webhook processing failed" },
        { status: 500 },
      );
    }
    if (claim.status === "in_progress") {
      // Another delivery holds a fresh claim and is still processing.
      // Do NOT acknowledge: nothing inside the system re-drives a
      // claimed event, so a 200 would tell Stripe to stop retrying and
      // the event could be lost if that worker dies. A 500 makes Stripe
      // redeliver — by then the claim has either finalized (redelivery
      // observes "duplicate" and acknowledges) or gone stale
      // (redelivery takes it over under a fresh token).
      return NextResponse.json(
        { error: "Event is being processed" },
        { status: 500 },
      );
    }
    if (claim.status !== "claimed") {
      return NextResponse.json({ received: true, replayed: true });
    }
    claimToken = claim.token ?? null;
  }

  const result = "processed";

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const meta = session.metadata || {};
        const productType = meta.product_type;
        const clerkId = meta.clerk_id;

        // ── Agent purchase fulfillment ──
        // Marketplace agent purchases use a transactional RPC that verifies
        // the paid amount and creates the order + entitlement atomically.
        // The RPC claims the Stripe event at the start (idempotent).
        // The RPC fulfills the exact pending order created at checkout time.
        if (productType === "agent" && clerkId && sb) {
          const agentId = meta.agent_id;
          const agentVersionId = meta.agent_version_id;
          const marketplaceOrderId = meta.marketplace_order_id;
          if (!agentId || !agentVersionId || !marketplaceOrderId) {
            throw new Error("Agent purchase missing required metadata");
          }
          const amountTotal = session.amount_total ?? 0;
          const currency = session.currency ?? "usd";
          const paymentIntentId =
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.payment_intent?.id ?? null;
          const { data: fulfillResult, error: rpcError } = await sb.rpc("fulfill_agent_purchase", {
            p_stripe_event_id: event.id,
            p_stripe_event_type: event.type,
            p_clerk_id: clerkId,
            p_agent_id: agentId,
            p_agent_version_id: agentVersionId,
            p_marketplace_order_id: marketplaceOrderId,
            p_stripe_session_id: session.id,
            p_stripe_payment_intent_id: paymentIntentId,
            p_stripe_charge_id: null,
            p_amount_cents: amountTotal,
            p_currency: currency,
          });
          if (rpcError) {
            throw new Error(`fulfill_agent_purchase failed: ${rpcError.message}`);
          }

          // ── Auto-provision the private agent instance ──
          // Runs ONLY when the RPC reports a fresh fulfillment.
          // fulfill_agent_purchase is the idempotency authority for
          // this event: it returns { status: "ok" } only when THIS
          // delivery fulfilled the order, and
          // { status: "already_processed" } when an earlier delivery
          // already did (its own stripe_events claim, or the order
          // already paid). Provisioning is a side effect of
          // fulfillment, so on a replay it must not run at all: the
          // buyer's current user_agents state is authoritative, and an
          // instance the buyer has since removed (the DELETE route
          // hard-deletes the row) must NOT be recreated or reactivated
          // by a redelivered purchase event. Any non-"ok" result —
          // including an unexpected null — is treated as a replay
          // (fail-safe toward never resurrecting a removed instance).
          // When it does run: create or activate the user_agents row
          // so the buyer can immediately open the agent in Studio — if
          // the instance already exists (e.g., from a previous
          // install), it is reactivated and its version updated.
          const shouldProvisionInstance =
            (fulfillResult as { status?: string } | null)?.status === "ok";
          const { data: agentUser } = await sb
            .from("users")
            .select("id")
            .eq("clerk_id", clerkId)
            .maybeSingle();

          if (shouldProvisionInstance && agentUser) {
            // Check if an instance already exists for this user + agent.
            const { data: existingInstance } = await sb
              .from("user_agents")
              .select("id")
              .eq("user_id", agentUser.id)
              .eq("agent_id", agentId)
              .maybeSingle();

            if (existingInstance) {
              // Reactivate the existing instance and update the version.
              await sb
                .from("user_agents")
                .update({
                  is_active: true,
                  status: "active",
                  agent_version_id: agentVersionId,
                  last_active_at: new Date().toISOString(),
                })
                .eq("id", existingInstance.id);
            } else {
              // Create a new private agent instance.
              const { data: agentTemplate } = await sb
                .from("agents")
                .select("display_name")
                .eq("id", agentId)
                .maybeSingle();

              await sb.from("user_agents").insert({
                user_id: agentUser.id,
                agent_id: agentId,
                agent_version_id: agentVersionId,
                name: agentTemplate?.display_name || "Agent",
                is_active: true,
                status: "active",
                approval_mode: "supervised",
                enabled_tools: [],
              });
            }
          }

          break;
        }

        // ── Credit pack / plan fulfillment (existing logic) ──
        const coinAmount = parseInt(meta.coin_amount || "0", 10);
        const planId = meta.plan_id as PlanId | undefined;
        if (coinAmount > 0 && clerkId) {
          await creditCreditPack(clerkId, coinAmount, session.id);
        }
        // If this was a one-time Founding Member purchase, grant permanent entitlement
        if (planId && clerkId && sb) {
          const plan = PLANS[planId];
          if (plan && plan.billingType === "one_time") {
            const { data: user } = await sb
              .from("users")
              .select("id")
              .eq("clerk_id", clerkId)
              .single();
            if (user) {
              // Founding Member: permanent Creator-level access, no monthly credits.
              // Do NOT call grantSubscriptionCredits — Founder has monthlyCredits: 0.
              // Record as a permanent entitlement (not a time-limited subscription).
              await sb.from("subscriptions").upsert({
                user_id: user.id,
                stripe_customer_id: typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
                plan: planId,
                status: "active",
                updated_at: new Date().toISOString(),
              }, { onConflict: "user_id", ignoreDuplicates: false });
            }
          }
        }
        break;
      }

      case "checkout.session.expired": {
        // Mark the matching pending order as expired.
        // The RPC is idempotent — if the event was already processed, it returns
        // already_processed. If no pending order matches, it returns not_pending.
        if (!sb) break;
        const expiredSession = event.data.object as Stripe.Checkout.Session;
        const expiredMeta = expiredSession.metadata || {};
        const expiredOrderId = expiredMeta.marketplace_order_id;
        if (expiredOrderId && expiredMeta.product_type === "agent") {
          const { error: rpcError } = await sb.rpc("expire_pending_order", {
            p_order_id: expiredOrderId,
          });
          if (rpcError) {
            throw new Error(`expire_pending_order failed: ${rpcError.message}`);
          }
        }
        break;
      }

      case "payment_intent.payment_failed": {
        // Mark the matching pending order as failed.
        // Look up by payment_intent_id first (primary), then by metadata.
        if (!sb) break;
        const failedIntent = event.data.object as Stripe.PaymentIntent;
        const failedPiId = failedIntent.id;
        // Try to find a pending order by payment intent ID
        const { data: failedOrder } = await sb
          .from("marketplace_orders")
          .select("id, status")
          .eq("stripe_payment_intent_id", failedPiId)
          .eq("status", "pending")
          .maybeSingle();
        if (failedOrder) {
          await sb
            .from("marketplace_orders")
            .update({ status: "failed", updated_at: new Date().toISOString() })
            .eq("id", failedOrder.id);
        }
        break;
      }

      case "payment_intent.succeeded": {
        // ── Booking payment confirmation ──
        // Confirms a business booking after Stripe payment succeeds.
        // Only pending/pending_payment bookings are confirmed (idempotent —
        // already-confirmed bookings are NOT re-confirmed).
        // The booking_id and owner_id are passed via PaymentIntent metadata.
        const pi = event.data.object as Stripe.PaymentIntent;
        const piMeta = pi.metadata || {};
        const bookingId = piMeta.booking_id as string | undefined;
        const bookingOwnerId = piMeta.owner_id as string | undefined;
        if (bookingId && bookingOwnerId) {
          const result = await confirmBookingPayment(bookingOwnerId, bookingId, pi.id);
          void recordAudit({
            ownerId: bookingOwnerId,
            toolId: "stripe.webhook",
            action: "payment_intent.succeeded",
            targetId: bookingId,
            afterState: result.ok ? (result.data as unknown as Record<string, unknown>) : undefined,
            result: result.ok ? "success" : "error",
            errorMessage: result.error,
          });
        }
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated": {
        if (!sb) break;
        const sub = event.data.object as Stripe.Subscription;
        const subMeta = sub.metadata || {};
        const subClerkId = subMeta.clerk_id;
        const metaPlanId = (subMeta.plan_id as PlanId) || null;
        // Portal upgrades/downgrades change the subscription's price without
        // touching checkout-time metadata — resolve the plan from the billed
        // price first, falling back to metadata only when the price is unknown.
        const subPlanId =
          planIdForStripePrice(sub.items?.data?.[0]?.price?.id) ?? metaPlanId;
        let subUserId: string | null = null;
        if (subClerkId) {
          const { data: subUser } = await sb
            .from("users")
            .select("id")
            .eq("clerk_id", subClerkId)
            .single();
          subUserId = subUser?.id ?? null;
        }
        if (!subUserId) {
          // FR-019: Stripe webhook payloads never expand `customer` — it
          // arrives as the string ID "cus_...". The previous fallback
          // required an expanded Customer object, so it could never fire
          // for a real delivery: any subscription event whose metadata
          // lacked clerk_id (subscriptions created before checkout set
          // subscription_data metadata, or outside the app checkout) was
          // silently dropped, so a portal cancellation
          // (cancel_at_period_end on customer.subscription.updated) never
          // reached the subscriptions row the billing page reads. Resolve
          // by the customer ID in the form Stripe actually sends.
          const customerId =
            typeof sub.customer === "string"
              ? sub.customer
              : sub.customer?.id;
          if (customerId) {
            const { data: subMatch } = await sb
              .from("subscriptions")
              .select("user_id")
              .eq("stripe_customer_id", customerId)
              .single();
            subUserId = subMatch?.user_id ?? null;
          }
        }
        if (subUserId) {
          const planId: PlanId = subPlanId ?? "creator_beta";
          await sb.from("subscriptions").upsert(
            buildSubscriptionUpsertRow(sub, subUserId, planId),
            { onConflict: "user_id", ignoreDuplicates: false },
          );
        } else {
          // Never drop a subscription event silently — an unresolved
          // owner means the billing page keeps showing stale state.
          console.error(
            `[stripe.webhook] ${event.type} for subscription ${sub.id}: owner unresolved (no clerk_id metadata, no subscriptions row for its customer); event not applied`,
          );
        }
        break;
      }

      case "customer.subscription.deleted": {
        if (!sb) break;
        const delSub = event.data.object as Stripe.Subscription;
        const { data: delMatch } = await sb
          .from("subscriptions")
          .select("user_id")
          .eq("stripe_subscription_id", delSub.id)
          .single();
        if (delMatch) {
          await sb
            .from("subscriptions")
            .update({
              status: "canceled",
              updated_at: new Date().toISOString(),
            })
            .eq("user_id", delMatch.user_id);
        }
        break;
      }

      case "invoice.paid": {
        if (!sb) break;
        const inv = event.data.object as Stripe.Invoice;
        const subDetails = inv.parent?.subscription_details;
        const invSubId = subDetails?.subscription;
        if (invSubId && typeof invSubId === "string") {
          const { data: invMatch } = await sb
            .from("subscriptions")
            .select("user_id, plan")
            .eq("stripe_subscription_id", invSubId)
            .single();
          let grantUserId: string | null = invMatch?.user_id ?? null;
          let grantPlanId: PlanId | null =
            (invMatch?.plan as PlanId | undefined) ?? null;
          // The billed line price is the entitlement truth for this cycle:
          // a portal upgrade/downgrade can land here before
          // customer.subscription.updated is processed, so remap from the
          // price and fall back to the stored plan only when it is unknown.
          const billedPlanId = planIdForStripePrice(invoiceLinePriceId(inv));
          if (billedPlanId) grantPlanId = billedPlanId;
          if (!invMatch) {
            // First-cycle race: Stripe can deliver invoice.paid before
            // customer.subscription.created writes the row. Resolve the owner
            // from the subscription metadata propagated onto the invoice,
            // fetch the subscription only when that metadata is incomplete,
            // and upsert the same row the subscription handler would have —
            // then grant. Without this the first billing period is lost.
            const invMeta = (subDetails?.metadata ?? {}) as Record<
              string,
              string | undefined
            >;
            let clerkId = invMeta.clerk_id;
            let planId = (invMeta.plan_id as PlanId | undefined) ?? null;
            let fetchedSub: Stripe.Subscription | null = null;
            if (!clerkId || !planId) {
              try {
                fetchedSub = await stripe.subscriptions.retrieve(invSubId);
              } catch {
                fetchedSub = null;
              }
              clerkId ??= fetchedSub?.metadata?.clerk_id;
              planId ??=
                planIdForStripePrice(fetchedSub?.items?.data?.[0]?.price?.id) ??
                (fetchedSub?.metadata?.plan_id as PlanId | undefined) ??
                null;
            }
            if (clerkId) {
              const { data: invUser } = await sb
                .from("users")
                .select("id")
                .eq("clerk_id", clerkId)
                .single();
              if (invUser?.id) {
                grantUserId = invUser.id;
                grantPlanId = billedPlanId ?? planId ?? "creator_beta";
                const item = fetchedSub?.items?.data?.[0];
                const linePeriod = inv.lines?.data?.[0]?.period;
                await sb.from("subscriptions").upsert(
                  {
                    user_id: invUser.id,
                    stripe_customer_id:
                      typeof inv.customer === "string"
                        ? inv.customer
                        : (inv.customer as Stripe.Customer | null)?.id ?? null,
                    stripe_subscription_id: invSubId,
                    plan: grantPlanId,
                    status: fetchedSub?.status ?? "active",
                    current_period_start: item?.current_period_start
                      ? new Date(item.current_period_start * 1000).toISOString()
                      : linePeriod?.start
                        ? new Date(linePeriod.start * 1000).toISOString()
                        : null,
                    current_period_end: item?.current_period_end
                      ? new Date(item.current_period_end * 1000).toISOString()
                      : linePeriod?.end
                        ? new Date(linePeriod.end * 1000).toISOString()
                        : null,
                    updated_at: new Date().toISOString(),
                  },
                  { onConflict: "user_id", ignoreDuplicates: false },
                );
              }
            }
          }
          if (grantUserId) {
            await sb
              .from("subscriptions")
              .update({
                status: "active",
                // When the billed price resolved, write the remapped plan
                // back so the stored entitlement matches what was paid.
                ...(billedPlanId ? { plan: billedPlanId } : {}),
                updated_at: new Date().toISOString(),
              })
              .eq("user_id", grantUserId);
            // Invoice payment is the only source of subscription grants. This
            // prevents the first billing period from being granted twice.
            const planId = grantPlanId ?? "creator_beta";
            const periodEnd = inv.lines.data[0]?.period?.end;
            await grantSubscriptionCredits(
              sb,
              grantUserId,
              planId,
              `invoice_grant_${inv.id}`,
              periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
            );
          }
        }
        break;
      }

      case "invoice.payment_failed": {
        if (!sb) break;
        const failInv = event.data.object as Stripe.Invoice;
        const failSubId = failInv.parent?.subscription_details?.subscription;
        if (failSubId && typeof failSubId === "string") {
          const { data: failMatch } = await sb
            .from("subscriptions")
            .select("user_id")
            .eq("stripe_subscription_id", failSubId)
            .single();
          if (failMatch) {
            await sb
              .from("subscriptions")
              .update({
                status: "past_due",
                updated_at: new Date().toISOString(),
              })
              .eq("user_id", failMatch.user_id);
          }
        }
        break;
      }

      case "charge.refunded": {
        if (!sb) break;
        const charge = event.data.object as Stripe.Charge;
        const paymentIntentId = charge.payment_intent as string | undefined;

        // ── Agent refund: revoke entitlement, do NOT debit LBC ──
        // Primary evidence: marketplace_orders matched by payment_intent_id
        // (looked up pre-claim — reused here; this works even when Stripe
        // metadata is absent, delayed, or incomplete).
        // Secondary evidence: metadata product_type === "agent".
        if (agentOrderForRefund) {
          // Found a matching marketplace order — process as agent refund.
          // The RPC is idempotent (claims the Stripe event atomically).
          // It does NOT debit LBC — agent purchases are not credit packs.
          const { error: rpcError } = await sb.rpc("refund_agent_purchase", {
            p_stripe_event_id: event.id,
            p_stripe_event_type: event.type,
            p_stripe_payment_intent_id: paymentIntentId,
            p_stripe_refund_id: charge.refunds?.data?.[0]?.id ?? null,
          });
          if (rpcError) {
            throw new Error(`refund_agent_purchase failed: ${rpcError.message}`);
          }
          break;
        }

        // Fallback: use metadata product_type as secondary evidence
        const refundMeta = charge.metadata || {};
        if (refundMeta.product_type === "agent" && paymentIntentId) {
          const { error: rpcError } = await sb.rpc("refund_agent_purchase", {
            p_stripe_event_id: event.id,
            p_stripe_event_type: event.type,
            p_stripe_payment_intent_id: paymentIntentId,
            p_stripe_refund_id: charge.refunds?.data?.[0]?.id ?? null,
          });
          if (rpcError) {
            throw new Error(`refund_agent_purchase failed: ${rpcError.message}`);
          }
          break;
        }

        // ── Resolve the refunded purchase ──
        // Subscription invoice charges carry no checkout metadata — resolve
        // via payment_intent → invoicePayments → subscription_details →
        // subscriptions row. One-time charges resolve via PaymentIntent
        // metadata.
        const refundCtx = await resolveRefundContext(sb, stripe, charge);
        const refundPlanId = refundCtx.planId ?? null;
        const refundPlan = refundPlanId ? PLANS[refundPlanId] : undefined;
        const isCreditPack = refundCtx.productType === "credit_pack";
        const isPlanRefund =
          !isCreditPack &&
          refundPlan != null &&
          (refundCtx.productType === "plan" ||
            refundCtx.subscriptionId != null ||
            refundCtx.metaPlanId != null);

        // ── Plan / Founder refund: revoke entitlement ──
        // For plan refunds (including Founder), revoke the subscription
        // entitlement. Do NOT debit LiTTBits for Founder refunds — Founder
        // has 0 LiTTBits. For subscription plans, debit the prorated share
        // of the monthly credit grant for the refunded amount.
        if (isPlanRefund && refundPlanId && refundPlan) {
          // Resolve the internal user: the subscriptions row already carries
          // it for subscription charges; metadata/PI paths resolve via
          // clerk_id → users.
          let refundUserId = refundCtx.userId ?? null;
          if (!refundUserId && refundCtx.clerkId) {
            const { data: refundUser } = await sb
              .from("users")
              .select("id")
              .eq("clerk_id", refundCtx.clerkId)
              .maybeSingle();
            refundUserId = refundUser?.id ?? null;
          }

          // Revoke the entitlement. When the refunded charge pinned a Stripe
          // subscription, revoke exactly that subscription's row — a customer
          // who has since resubscribed keeps the NEW subscription's
          // entitlement. Metadata-only (one-time) purchases fall back to
          // user+plan matching, the pre-hardening behavior.
          const revokeBase = sb.from("subscriptions").update({
            status: "refunded",
            updated_at: new Date().toISOString(),
          });
          const { error: revokeError } = refundCtx.subscriptionId
            ? await revokeBase.eq(
                "stripe_subscription_id",
                refundCtx.subscriptionId,
              )
            : refundUserId
              ? await revokeBase
                  .eq("user_id", refundUserId)
                  .eq("plan", refundCtx.metaPlanId ?? refundPlanId)
              : { error: null };
          if (revokeError) {
            // A failed revoke must be retryable — returning 500 lets Stripe
            // redeliver instead of leaving paid access active after a refund.
            throw new Error(
              `subscription refund revoke failed: ${revokeError.message}`,
            );
          }

          if (
            refundUserId &&
            refundPlan.billingType === "subscription" &&
            refundPlan.monthlyCredits > 0
          ) {
            await debitRefundedCredits(
              sb,
              refundUserId,
              refundPlan.monthlyCredits,
              charge,
            );
          }
          break;
        }

        // ── Credit pack refund: debit LBC ──
        // Only debit LBC for credit_pack refunds — never for agents or plans.
        if (isCreditPack && refundCtx.clerkId) {
          let refundUserId = refundCtx.userId ?? null;
          if (!refundUserId) {
            const { data: refundUser } = await sb
              .from("users")
              .select("id")
              .eq("clerk_id", refundCtx.clerkId)
              .maybeSingle();
            refundUserId = refundUser?.id ?? null;
          }
          if (refundUserId && refundCtx.coinAmount) {
            await debitRefundedCredits(
              sb,
              refundUserId,
              refundCtx.coinAmount,
              charge,
            );
          }
        } else if (!isPlanRefund && !isCreditPack) {
          console.warn(
            `[stripe.webhook] charge.refunded ${charge.id}: could not classify refunded charge`,
          );
        }
        break;
      }
    }
  } catch (_err) {
    // Release the claim we own so Stripe's retry can claim the event fresh.
    // Token-fenced: if our claim was taken over while we were processing,
    // release is a no-op and the new owner's row is untouched. Delegated
    // events are skipped — their self-claiming RPC owns the row.
    if (sb && claimToken) {
      try {
        await releaseStripeEvent(sb, event.id, claimToken);
      } catch {
        // Non-fatal — Stripe still retries the 500.
      }
    }
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 },
    );
  }

  // Finalize the claim we own (idempotency). Delegated events are skipped —
  // fulfill_agent_purchase / refund_agent_purchase already recorded the
  // terminal stripe_events row themselves. A false return means our claim
  // was taken over after going stale; the new owner finalizes instead.
  if (sb && claimToken) {
    try {
      await finalizeStripeEvent(sb, event.id, claimToken, result);
    } catch {
      // Non-fatal if we can't record the event
    }
  }

  return NextResponse.json({ received: true });
}
