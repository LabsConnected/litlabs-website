import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import { canMutateBalances } from "@/lib/authz";
import { adjustWalletBalance, getCreditBalances } from "@/lib/wallet-ledger";
import { getSupabaseAdmin } from "@/lib/supabase";
import { isOwnerClerkId, isBillingExempt, getActiveSimulation, OWNER_SPEND_CEILING_USD } from "@/lib/owner";

const EMPTY_WALLET = {
  balance: 0,
  balances: { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 },
  last_claim_date: null,
} as const;

/**
 * GET /api/wallet
 * Returns the user's LiTTBits wallet balance.
 */
async function getHandler(req: NextRequest) {
  try {
    const { userId: clerkId } = await auth(req);
    if (!clerkId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Graceful degradation when Supabase service role is not configured
    // (local dev, preview deploys without secrets). Avoids a 500 that
    // surfaces as console noise in Lighthouse/captures.
    if (!getSupabaseAdmin()) {
      return NextResponse.json({ ...EMPTY_WALLET, configured: false });
    }

    const wallet = await getCreditBalances(clerkId);
    const ownerSim = isOwnerClerkId(clerkId) ? await getActiveSimulation() : null;
    const exempt = isBillingExempt(clerkId, ownerSim);
    // Zero-LiTTBits test-mode simulation: the balance is treated as 0 —
    // the same rule /api/billing/subscription applies — so the wallet,
    // the subscription surface, and Studio chat billing all agree.
    // Display-side only: the real ledger is untouched, and this state
    // can only occur behind the owner-only litt_test_mode cookie.
    const simulatedZeroBalance = ownerSim === "zero_bits";
    return NextResponse.json({
      balance: simulatedZeroBalance ? 0 : wallet.total,
      balances: simulatedZeroBalance
        ? { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 }
        : {
            monthly: wallet.monthly,
            purchased: wallet.purchased,
            beta_promotional: wallet.betaPromotional,
            // One-time Starter remainder inside the monthly bucket
            // (ACC-01 F6) — carried here so every display surface,
            // Settings included, renders from this one feed (FR-054).
            starter: wallet.starter ?? 0,
          },
      last_claim_date: wallet.lastDailyClaim,
      configured: true,
      simulatedZeroBalance,
      // Owner billing exemption: display "DEV ∞" instead of numeric balance.
      // Usage is metered but the wallet is never debited.
      billingExempt: exempt,
      displayBalance: exempt ? "DEV ∞" : undefined,
      spendCeilingUsd: exempt ? OWNER_SPEND_CEILING_USD : undefined,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch wallet";
    return NextResponse.json(
      { error: message, configured: true },
      { status: 500 },
    );
  }
}

/**
 * POST /api/wallet
 * Handles LiTTBit spending and (optionally) daily bonus claims.
 * Body: { type: "spend", amount, reason } or { type: "daily" }
 *
 * The daily +50 LiTTBit bonus is NOT approved for public production.
 * It is disabled by default and gated behind ENABLE_DAILY_LITTBITS=true.
 * See docs/PRODUCT_TRUTH.md for the approved policy.
 */
async function postHandler(req: NextRequest) {
  try {
    const { userId: clerkId } = await auth(req);
    if (!clerkId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body || !body.type) {
      return NextResponse.json(
        {
          error:
            "Invalid request. Use { type: 'daily' } or { type: 'spend', amount, reason }",
        },
        { status: 400 },
      );
    }

    /* Spend LiTTBits */
    if (body.type === "spend") {
      const amount = typeof body.amount === "number" ? body.amount : 0;
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      const idempotencyKey =
        typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1_000_000) {
        return NextResponse.json(
          { error: "amount must be a positive number" },
          { status: 400 },
        );
      }
      if (reason.length < 3 || idempotencyKey.length < 8) {
        return NextResponse.json(
          { error: "reason and idempotencyKey are required" },
          { status: 400 },
        );
      }
      const wallet = await adjustWalletBalance({
        clerkId,
        amount: -amount,
        type: "spend",
        reason,
        idempotencyKey,
      });
      return NextResponse.json({
        message: `${amount} LiTTBits spent`,
        balance: wallet.balance,
        spent: amount,
        reason,
        replayed: wallet.replayed,
      });
    }

    if (body.type !== "daily") {
      return NextResponse.json(
        { error: "Invalid type. Use 'daily' or 'spend'" },
        { status: 400 },
      );
    }

    // Daily bonus is NOT approved for public production.
    // Gate behind ENABLE_DAILY_LITTBITS=true (off by default).
    // See docs/PRODUCT_TRUTH.md for the approved policy.
    if (process.env.ENABLE_DAILY_LITTBITS !== "true") {
      return NextResponse.json(
        { error: "Daily bonus is currently unavailable.", disabled: true },
        { status: 503 },
      );
    }

    const today = new Date().toISOString().slice(0, 10);
    const claimed = await adjustWalletBalance({
      clerkId,
      amount: 50,
      type: "earn",
      reason: "Daily bonus",
      idempotencyKey: `daily:${clerkId}:${today}`,
    });
    return NextResponse.json({
      message: claimed.replayed
        ? "Daily bonus already claimed today"
        : "Daily bonus claimed! +50 LiTTBits",
      balance: claimed.balance,
      last_claim_date: today,
      replayed: claimed.replayed,
    });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === "Daily bonus already claimed"
    ) {
      return NextResponse.json(
        { error: "Daily bonus already claimed today" },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "Failed to claim bonus" },
      { status: 500 },
    );
  }
}

/**
 * PUT /api/wallet
 * Adjusts a wallet balance for refunds, corrections, or earnings.
 * Only admins and internal services may call this endpoint.
 */
async function putHandler(req: NextRequest) {
  try {
    const { userId: clerkId } = await auth(req);
    if (!clerkId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!(await canMutateBalances(req))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await req.json().catch(() => null);

    if (
      !body ||
      typeof body.amount !== "number" ||
      typeof body.reason !== "string" ||
      !body.reason.trim() ||
      typeof body.idempotencyKey !== "string" ||
      !body.idempotencyKey.trim()
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid request. amount (number), reason (string), and idempotencyKey (string) are required",
        },
        { status: 400 },
      );
    }

    const wallet = await adjustWalletBalance({
      clerkId,
      amount: body.amount,
      type: "correction",
      reason: body.reason.trim(),
      idempotencyKey: body.idempotencyKey.trim(),
    });

    return NextResponse.json({
      message:
        body.amount > 0
          ? `+${body.amount} LiTTBits added`
          : `${Math.abs(body.amount)} LiTTBits deducted`,
      balance: wallet.balance,
      previousBalance: wallet.previousBalance,
      change: body.amount,
      reason: body.reason.trim(),
      idempotencyKey: body.idempotencyKey.trim(),
      replayed: wallet.replayed,
    });
  } catch {
    // Error updating wallet:
    return NextResponse.json(
      { error: "Failed to update wallet" },
      { status: 500 },
    );
  }
}

export const GET = withRateLimit(getHandler, 100, 60);
export const POST = withRateLimit(postHandler, 10, 60); // Stricter limit for claiming
export const PUT = withRateLimit(putHandler, 50, 60);
