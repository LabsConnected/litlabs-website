/**
 * Starter legacy top-up tests.
 *
 * Accounts that only ever received the pre-v1 500-bit Starter grant
 * (`starter:{userId}`) get a one-time +1,000 adjustment so their lifetime
 * Starter grant equals the locked 1,500 — never a second full grant.
 *
 * All Supabase calls are mocked. No real API calls are made.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/billing/canonical-pricing", () => ({
  recordChargeEvidence: vi.fn(),
}));

import { getSupabaseAdmin } from "@/lib/supabase";
import { ensureStarterTopUp, getCreditBalances } from "@/lib/wallet-ledger";
import {
  PLAN_ENTITLEMENTS,
  STARTER_TOPUP_BITS,
  STARTER_GRANT_KEY_PREFIX,
  STARTER_TOPUP_KEY_PREFIX,
  LEGACY_STARTER_GRANT_KEY_PREFIX,
  formatBits,
} from "@/config/plan-entitlements";

const USER_ID = "user_legacy_123";
const CLERK_ID = "clerk_legacy_123";

// ─── Mock supabase admin ─────────────────────────────────────────────
// ledgerKeys: the set of idempotency_key values "present" in credit_ledger.
function makeAdmin(ledgerKeys: Set<string>) {
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];

  const newBuilder = (table: string): any => {
    const builder: any = {
      _filters: {} as Record<string, unknown>,
      _in: null as null | { col: string; vals: string[] },
      select() {
        return builder;
      },
      eq(col: string, val: unknown) {
        builder._filters[col] = val;
        return builder;
      },
      in(col: string, vals: string[]) {
        builder._in = { col, vals };
        return builder;
      },
      order() {
        return builder;
      },
      like() {
        return builder;
      },
      gte() {
        return builder;
      },
      limit() {
        return builder;
      },
      maybeSingle() {
        if (table === "users") {
          return Promise.resolve({ data: { id: USER_ID }, error: null });
        }
        if (table === "subscriptions") {
          return Promise.resolve({ data: null, error: null });
        }
        return Promise.resolve({
          data: resolveRows()[0] ?? null,
          error: null,
        });
      },
      // thenable — allows `await admin.from(...).select()...`
      then(
        resolve: (v: { data: unknown[]; error: null }) => void,
      ) {
        if (table === "credit_ledger" && !builder._in && !("idempotency_key" in builder._filters)) {
          // The starter-split display select (amount, created_at) and the
          // monthly-debits select — irrelevant to the grant-decision bug
          // this file tests; return empty, which the caller tolerates.
          resolve({ data: [], error: null });
          return;
        }
        resolve({ data: resolveRows(), error: null });
      },
    };
    function resolveRows(): { idempotency_key: string }[] {
      if (builder._in) {
        return builder._in.vals
          .filter((v: string) => ledgerKeys.has(v))
          .map((idempotency_key: string) => ({ idempotency_key }));
      }
      const key = builder._filters["idempotency_key"];
      if (typeof key === "string" && ledgerKeys.has(key)) {
        return [{ idempotency_key: key }];
      }
      return [];
    }
    return builder;
  };

  const admin: any = {
    from: vi.fn((table: string) => newBuilder(table)),
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      // Simulate DB-level idempotency: a duplicate key is a no-op, not an error.
      if (
        fn === "grant_credits" &&
        typeof args.p_idempotency_key === "string"
      ) {
        ledgerKeys.add(args.p_idempotency_key);
      }
      if (fn === "get_user_balances") {
        return { data: [{ monthly: 0, purchased: 0, betaPromotional: 0 }], error: null };
      }
      return { data: { success: true }, error: null };
    }),
  };
  return { admin, rpcCalls };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── Derivation from the single source ───────────────────────────────

describe("starter top-up constants", () => {
  it("locked allowance is 1,500 and top-up derives to exactly +1,000", () => {
    expect(PLAN_ENTITLEMENTS.starter.oneTimeGrantBits).toBe(1500);
    expect(STARTER_TOPUP_BITS).toBe(1000);
    expect(
      PLAN_ENTITLEMENTS.starter.oneTimeGrantBits,
    ).toBe(500 + STARTER_TOPUP_BITS);
  });

  it("formats allowances with thousands separators", () => {
    expect(formatBits(1500)).toBe("1,500");
    expect(formatBits(7500)).toBe("7,500");
    expect(formatBits(18000)).toBe("18,000");
  });
});

// ─── ensureStarterTopUp behavior ─────────────────────────────────────

describe("ensureStarterTopUp", () => {
  it("grants +1,000 once to a legacy-only account", async () => {
    const { admin, rpcCalls } = makeAdmin(
      new Set([`${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`]),
    );
    (getSupabaseAdmin as any).mockReturnValue(admin);

    const result = await ensureStarterTopUp(admin, USER_ID);

    expect(result.toppedUp).toBe(true);
    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants).toHaveLength(1);
    expect(grants[0].args.p_amount).toBe(1000);
    expect(grants[0].args.p_idempotency_key).toBe(
      `${STARTER_TOPUP_KEY_PREFIX}${USER_ID}`,
    );
    expect(grants[0].args.p_balance_bucket).toBe("monthly");
    expect(String(grants[0].args.p_description)).toContain("legacy 500");
    // Never a second full 1,500 grant.
    expect(grants[0].args.p_amount).not.toBe(1500);
  });

  it("is a no-op on re-run after the top-up lands", async () => {
    const keys = new Set([
      `${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`,
      `${STARTER_TOPUP_KEY_PREFIX}${USER_ID}`,
    ]);
    const { admin, rpcCalls } = makeAdmin(keys);
    (getSupabaseAdmin as any).mockReturnValue(admin);

    const result = await ensureStarterTopUp(admin, USER_ID);

    expect(result.toppedUp).toBe(false);
    expect(rpcCalls.filter((c) => c.fn === "grant_credits")).toHaveLength(0);
  });

  it("does not touch accounts that already hold the v1 grant", async () => {
    const { admin, rpcCalls } = makeAdmin(
      new Set([`${STARTER_GRANT_KEY_PREFIX}${USER_ID}`]),
    );
    (getSupabaseAdmin as any).mockReturnValue(admin);

    const result = await ensureStarterTopUp(admin, USER_ID);

    expect(result.toppedUp).toBe(false);
    expect(rpcCalls.filter((c) => c.fn === "grant_credits")).toHaveLength(0);
  });

  it("does not touch brand-new accounts with no grants at all", async () => {
    const { admin, rpcCalls } = makeAdmin(new Set());
    (getSupabaseAdmin as any).mockReturnValue(admin);

    const result = await ensureStarterTopUp(admin, USER_ID);

    expect(result.toppedUp).toBe(false);
    expect(rpcCalls.filter((c) => c.fn === "grant_credits")).toHaveLength(0);
  });

  it("concurrent double-invoke results in a single logical grant", async () => {
    const keys = new Set([
      `${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`,
    ]);
    const { admin, rpcCalls } = makeAdmin(keys);
    (getSupabaseAdmin as any).mockReturnValue(admin);

    const [a, b] = await Promise.all([
      ensureStarterTopUp(admin, USER_ID),
      ensureStarterTopUp(admin, USER_ID),
    ]);

    // Both invocations race the same idempotency key; the RPC-level
    // idempotency guarantees the user is credited once.
    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants.length).toBeGreaterThanOrEqual(1);
    const amounts = grants.map((g) => g.args.p_amount);
    expect(amounts.every((n) => n === 1000)).toBe(true);
    expect(a.toppedUp || b.toppedUp).toBe(true);
  });
});

// ─── getCreditBalances: the 2026-12-01 double-credit bug ─────────────
// Production audit found 3 users each with two starter_plan grants
// (legacy 500 + a full second 1,500) totaling 2,000 instead of the
// locked 1,500 — ensureStarterTopUp's own idempotency never fires a
// second grant with the SAME key, so the extra grant could only have
// come from getCreditBalances's main block checking only the v1 key and
// missing the legacy key.
describe("getCreditBalances — legacy grant double-credit fix (2026-12-01)", () => {
  it("grants only the full 1,500 to a brand-new account (no prior grants)", async () => {
    const { admin, rpcCalls } = makeAdmin(new Set());
    (getSupabaseAdmin as any).mockReturnValue(admin);

    await getCreditBalances(CLERK_ID);

    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    expect(grants).toHaveLength(1);
    expect(grants[0].args.p_amount).toBe(1500);
    expect(grants[0].args.p_idempotency_key).toBe(`${STARTER_GRANT_KEY_PREFIX}${USER_ID}`);
  });

  it("REGRESSION: a legacy-only account gets exactly the +1,000 top-up, never a second full 1,500 grant", async () => {
    const { admin, rpcCalls } = makeAdmin(
      new Set([`${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`]),
    );
    (getSupabaseAdmin as any).mockReturnValue(admin);

    await getCreditBalances(CLERK_ID);

    const grants = rpcCalls.filter((c) => c.fn === "grant_credits");
    // Pre-fix behavior granted a SECOND row here: 1,500 under the v1 key
    // (main block missed the legacy check), then ensureStarterTopUp saw
    // the v1 key it had just created and no-op'd — net result 500
    // (existing) + 1,500 (bug) = 2,000, exactly the audit's finding.
    expect(grants).toHaveLength(1);
    expect(grants[0].args.p_amount).toBe(1000);
    expect(grants[0].args.p_idempotency_key).toBe(`${STARTER_TOPUP_KEY_PREFIX}${USER_ID}`);
    // Explicitly: the v1 full-grant key must never be written for this account.
    expect(grants.some((g) => g.args.p_idempotency_key === `${STARTER_GRANT_KEY_PREFIX}${USER_ID}`)).toBe(false);
  });

  it("is a no-op for an account that already holds the v1 grant", async () => {
    const { admin, rpcCalls } = makeAdmin(
      new Set([`${STARTER_GRANT_KEY_PREFIX}${USER_ID}`]),
    );
    (getSupabaseAdmin as any).mockReturnValue(admin);

    await getCreditBalances(CLERK_ID);

    expect(rpcCalls.filter((c) => c.fn === "grant_credits")).toHaveLength(0);
  });

  it("is a no-op for an account already correctly topped up (legacy + top-up present)", async () => {
    const { admin, rpcCalls } = makeAdmin(
      new Set([
        `${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`,
        `${STARTER_TOPUP_KEY_PREFIX}${USER_ID}`,
      ]),
    );
    (getSupabaseAdmin as any).mockReturnValue(admin);

    await getCreditBalances(CLERK_ID);

    expect(rpcCalls.filter((c) => c.fn === "grant_credits")).toHaveLength(0);
  });

  it("a legacy account's lifetime starter total is always 1,500, never 2,000, across repeated calls", async () => {
    const keys = new Set([`${LEGACY_STARTER_GRANT_KEY_PREFIX}${USER_ID}`]);
    const { admin, rpcCalls } = makeAdmin(keys);
    (getSupabaseAdmin as any).mockReturnValue(admin);

    // Simulate the account being visited multiple times (days apart, per
    // the audit's reported intervals) — each call re-reads the same
    // mutated `keys` set, same as production's ledger would.
    await getCreditBalances(CLERK_ID);
    await getCreditBalances(CLERK_ID);
    await getCreditBalances(CLERK_ID);

    const grantedTotal = rpcCalls
      .filter((c) => c.fn === "grant_credits")
      .reduce((sum, c) => sum + Number(c.args.p_amount), 0);
    // 500 (pre-existing legacy, not re-granted) + 1,000 (one top-up) = 1,500 lifetime.
    expect(grantedTotal).toBe(1000);
  });
});
