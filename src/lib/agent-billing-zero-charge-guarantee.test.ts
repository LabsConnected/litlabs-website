// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

// FR-071 — "0 LiTTBits on failed builds", enforced end-to-end.
//
// The promise is public: the homepage carries "0 LiTTBits on failed
// builds" (src/app/HomePageClient.tsx) and the Starter plan promises
// "Failed builds cost 0 LiTTBits." (src/config/plans.ts). Before this
// file, no test tied a judge-failed Studio run to a zero wallet change:
// agent-billing.test.ts pins settleRun's release branch in isolation,
// but nothing drove the real reserve → run → settle composition the
// Studio routes actually execute, at the sites that execute it:
//
//   - fresh-run (V2 launch flow): messages route derives the settle
//     status from finalMessageStatus — a read-back judge failure
//     (design-contract / header / image-topic) forces failedHonestly,
//     hence status "failed", while actualCredits is still the positive
//     text-length estimate (messages/route.ts, finishAgentBilling).
//   - V1 path: same route, status derived from v1Failed.
//   - resume / approvals: approvals route settles the resumed segment
//     through settleResumeCredits, which zeroes the amount unless the
//     segment completed (agent-billing.ts, settleResumeCredits).
//
// The fake below is a stateful wallet: reserve_bits / settle_bits /
// release_bits reproduce the canonical SQL semantics (B2 reservation
// settlement migration + the single-canonical settle_bits migration)
// at the RPC boundary — idempotency keys, already_reserved /
// already_settled / already_released, expiry rejection, overage
// rejection — and get_available_balance counts only holds that are
// status 'reserved' AND unexpired, exactly like the SQL function.
// Every assertion is on wallet state (balance, holds, ledger debits),
// not on mock call counts alone.

type ReservationRow = {
  id: string;
  user_id: string;
  reserved_amount: number;
  settled_amount: number;
  status: "reserved" | "settled" | "released";
  idempotency_key: string;
  expires_at: number;
};

type LedgerRow = {
  user_id: string;
  amount: number;
  direction: string;
  idempotency_key: string;
  reference_id: string;
};

type RunRow = Record<string, unknown> & {
  id: string;
  user_id: string;
  input: Record<string, unknown>;
};

const wallet = vi.hoisted(() => {
  const state = {
    balance: 100,
    seq: 0,
    reservations: new Map<string, ReservationRow>(),
    ledger: [] as LedgerRow[],
    runs: new Map<string, RunRow>(),
    runUpdates: [] as Record<string, unknown>[],
    reconciliations: [] as Record<string, unknown>[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  };

  /** Mirrors get_available_balance: ledger total minus live holds. */
  function available(): number {
    const now = Date.now();
    let held = 0;
    for (const r of state.reservations.values()) {
      if (r.status === "reserved" && r.expires_at > now) held += r.reserved_amount;
    }
    return state.balance - held;
  }

  function rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: null }> {
    state.rpcCalls.push({ name, args });
    if (name === "reserve_bits") {
      const amount = args.p_amount as number;
      const key = args.p_idempotency_key as string;
      for (const r of state.reservations.values()) {
        if (r.user_id === args.p_user_id && r.idempotency_key === key) {
          return Promise.resolve({
            data: [{ success: true, reservation_id: r.id, available_after: available(), reason: "already_reserved" }],
            error: null,
          });
        }
      }
      if (available() < amount) {
        return Promise.resolve({
          data: [{ success: false, reservation_id: null, available_after: available(), reason: "insufficient_balance" }],
          error: null,
        });
      }
      const id = `res-${++state.seq}`;
      state.reservations.set(id, {
        id,
        user_id: args.p_user_id as string,
        reserved_amount: amount,
        settled_amount: 0,
        status: "reserved",
        idempotency_key: key,
        expires_at: Date.now() + (args.p_expires_seconds as number) * 1000,
      });
      return Promise.resolve({
        data: [{ success: true, reservation_id: id, available_after: available(), reason: "reserved" }],
        error: null,
      });
    }
    if (name === "settle_bits") {
      const r = state.reservations.get(args.p_reservation_id as string);
      if (!r) {
        return Promise.resolve({
          data: [{ success: false, settled_amount: 0, released_amount: 0, available_after: null, reason: "reservation_not_found" }],
          error: null,
        });
      }
      if (r.status === "settled") {
        return Promise.resolve({
          data: [{ success: true, settled_amount: r.settled_amount, released_amount: 0, available_after: available(), reason: "already_settled" }],
          error: null,
        });
      }
      if (r.status === "released") {
        return Promise.resolve({
          data: [{ success: false, settled_amount: 0, released_amount: 0, available_after: null, reason: "reservation_already_released" }],
          error: null,
        });
      }
      if (r.expires_at <= Date.now()) {
        return Promise.resolve({
          data: [{ success: false, settled_amount: 0, released_amount: 0, available_after: null, reason: "reservation_expired" }],
          error: null,
        });
      }
      const actual = args.p_actual_amount as number;
      if (actual > r.reserved_amount && args.p_overage_policy === "reject") {
        return Promise.resolve({
          data: [{ success: false, settled_amount: 0, released_amount: 0, available_after: available(), reason: "overage_rejected" }],
          error: null,
        });
      }
      const settled = Math.min(actual, r.reserved_amount);
      const released = r.reserved_amount - settled;
      if (settled > 0) {
        state.ledger.push({
          user_id: r.user_id,
          amount: settled,
          direction: "debit",
          idempotency_key: `${args.p_idempotency_key as string}:settle`,
          reference_id: r.id,
        });
        state.balance -= settled;
      }
      r.status = "settled";
      r.settled_amount = settled;
      return Promise.resolve({
        data: [{ success: true, settled_amount: settled, released_amount: released, available_after: available(), reason: "settled" }],
        error: null,
      });
    }
    if (name === "release_bits") {
      const r = state.reservations.get(args.p_reservation_id as string);
      if (!r) {
        return Promise.resolve({
          data: [{ success: false, released_amount: 0, available_after: null, reason: "reservation_not_found" }],
          error: null,
        });
      }
      if (r.status === "released") {
        return Promise.resolve({
          data: [{ success: true, released_amount: 0, available_after: available(), reason: "already_released" }],
          error: null,
        });
      }
      if (r.status === "settled") {
        return Promise.resolve({
          data: [{ success: false, released_amount: 0, available_after: null, reason: "reservation_already_settled" }],
          error: null,
        });
      }
      r.status = "released";
      return Promise.resolve({
        data: [{ success: true, released_amount: r.reserved_amount, available_after: available(), reason: "released" }],
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: null });
  }

  function makeSelect(table: string): Record<string, unknown> {
    const filters: Record<string, unknown> = {};
    let conversationFilter: unknown;
    const query: Record<string, unknown> = {
      eq: (k: string, v: unknown) => { filters[k] = v; return query; },
      filter: (col: string, _op: string, v: unknown) => {
        if (col === "input->>conversation_id") conversationFilter = v;
        return query;
      },
      order: () => query,
      limit: () => query,
      maybeSingle: async () => {
        if (table === "users") return { data: { id: "user-123" }, error: null };
        if (table === "credit_reservations") {
          const row = state.reservations.get(filters.id as string);
          return {
            data: row
              ? {
                  id: row.id,
                  status: row.status,
                  reserved_amount: row.reserved_amount,
                  settled_amount: row.settled_amount,
                  idempotency_key: row.idempotency_key,
                }
              : null,
            error: null,
          };
        }
        if (table === "agent_runs") {
          const row = state.runs.get(filters.id as string);
          return { data: row ?? null, error: null };
        }
        return { data: null, error: null };
      },
      then: (resolve: (v: { data: unknown; error: null }) => unknown) => {
        if (table === "agent_runs") {
          let rows = [...state.runs.values()];
          if (filters.user_id) rows = rows.filter((r) => r.user_id === filters.user_id);
          if (conversationFilter !== undefined) {
            rows = rows.filter((r) => r.input?.conversation_id === conversationFilter);
          }
          return Promise.resolve({ data: rows.reverse(), error: null }).then(resolve);
        }
        if (table === "credit_ledger") {
          const rows = state.ledger.filter(
            (row) =>
              (filters.reference_id === undefined || row.reference_id === filters.reference_id) &&
              (filters.direction === undefined || row.direction === filters.direction),
          );
          return Promise.resolve({ data: rows, error: null }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      },
    };
    return query;
  }

  const fakeAdmin = {
    rpc: (name: string, args: Record<string, unknown>) => rpc(name, args),
    from: (table: string) => ({
      select: () => makeSelect(table),
      insert: (value: Record<string, unknown>) => {
        if (table === "agent_runs") {
          const id = `run-${++state.seq}`;
          const duplicate = [...state.runs.values()].some(
            (r) => r.idempotency_key === value.idempotency_key,
          );
          const chain: Record<string, unknown> = {
            select: () => chain,
            single: async () =>
              duplicate
                ? { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } }
                : { data: { id }, error: null },
            then: (resolve: (v: { error: null }) => unknown) =>
              Promise.resolve({ error: null }).then(resolve),
          };
          if (!duplicate) {
            state.runs.set(id, { ...(value as RunRow), id });
          }
          return chain;
        }
        if (table === "billing_reconciliations") state.reconciliations.push(value);
        return Promise.resolve({ error: null });
      },
      update: (value: Record<string, unknown>) => ({
        eq: async (_col: string, id: unknown) => {
          if (table === "agent_runs") {
            state.runUpdates.push(value);
            const row = state.runs.get(id as string);
            if (row) Object.assign(row, value);
          }
          return { error: null };
        },
        or: async () => ({ error: null }),
      }),
    }),
  };

  return { state, fakeAdmin, available };
});

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: wallet.fakeAdmin,
  getSupabaseAdmin: () => wallet.fakeAdmin,
}));
vi.mock("@/lib/owner", () => ({ isBillingExempt: () => false }));
vi.mock("@/lib/metering", () => ({ emitUsageEvent: vi.fn(async () => ({ id: "ue-1" })) }));

import {
  reserveCredits,
  reserveResumeCredits,
  settleResumeCredits,
  settleRun,
  type AgentRunContext,
} from "./agent-billing";
import { PLANS } from "@/config/plans";

const START_BALANCE = 100;

function ctx(idempotencyKey: string): AgentRunContext {
  return {
    clerkId: "clerk-123",
    agentInstanceId: "builtin:litt",
    agentId: null,
    agentVersionId: null,
    conversationId: "conv-1",
    idempotencyKey,
    model: "gemini-test",
    provider: "gemini",
  };
}

async function reserveRun(idempotencyKey: string, estimated: number) {
  const res = await reserveCredits(ctx(idempotencyKey), estimated);
  if (!res.ok || !res.runId || !res.reservationId) {
    throw new Error(`reserve failed for ${idempotencyKey}: ${res.error ?? res.status}`);
  }
  return { runId: res.runId, reservationId: res.reservationId, reservedCredits: res.reservedCredits };
}

function debitRows(): LedgerRow[] {
  return wallet.state.ledger.filter((r) => r.direction === "debit");
}

function rpcNames(): string[] {
  return wallet.state.rpcCalls.map((c) => c.name);
}

beforeEach(() => {
  wallet.state.balance = START_BALANCE;
  wallet.state.seq = 0;
  wallet.state.reservations.clear();
  wallet.state.ledger = [];
  wallet.state.runs.clear();
  wallet.state.runUpdates = [];
  wallet.state.reconciliations = [];
  wallet.state.rpcCalls = [];
});

describe("FR-071 — 0 LiTTBits on failed builds", () => {
  it("pins the promise being enforced to the pricing config's own wording", () => {
    expect(PLANS.starter.features.join(" ")).toContain("Failed builds cost 0 LiTTBits");
  });

  it.each(["design-contract", "header", "image-topic"])(
    "fresh-run site: a %s read-back judge failure settles with zero net wallet change",
    async (judge) => {
      const run = await reserveRun(`req-fresh-${judge}`, 5);
      expect(wallet.available()).toBe(START_BALANCE - 5);

      // The messages route's V2 settle site passes the positive
      // text-length estimate as actualCredits even when the run failed —
      // settleRun must not let that estimate become a debit.
      const result = await settleRun(
        run.runId,
        {
          inputTokens: 400,
          outputTokens: 300,
          actualCredits: 3,
          status: "failed",
          error: `${judge} read-back judge failed the build`,
        },
        run.reservedCredits,
        run.reservationId,
      );

      expect(result).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: 0, creditsRefunded: 5 });
      expect(wallet.state.balance).toBe(START_BALANCE);
      expect(wallet.available()).toBe(START_BALANCE);
      expect(debitRows()).toHaveLength(0);
      expect(rpcNames()).not.toContain("settle_bits");
      expect(wallet.state.runUpdates.at(-1)).toMatchObject({
        status: "failed",
        output: { credits_charged: 0, credits_refunded: 5 },
      });
    },
  );

  it("V1 site: a failed V1 verdict (prose stall / markup hit) settles with zero net wallet change", async () => {
    const run = await reserveRun("req-v1-failed", 5);

    // V1 settle site: status derived from v1Failed, same positive
    // estimate passed as actualCredits.
    const result = await settleRun(
      run.runId,
      {
        inputTokens: 400,
        outputTokens: 300,
        actualCredits: 3,
        status: "failed",
        error: "V1 detector marked the turn failed",
      },
      run.reservedCredits,
      run.reservationId,
    );

    expect(result).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: 0, creditsRefunded: 5 });
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
    expect(debitRows()).toHaveLength(0);
    expect(rpcNames()).not.toContain("settle_bits");
  });

  it("resume/approvals site: a resumed segment that fails settles with zero net wallet change", async () => {
    // The original turn billed and failed honestly — free, per the promise.
    const original = await reserveRun("req-original-turn", 5);
    await settleRun(
      original.runId,
      { inputTokens: 400, outputTokens: 300, actualCredits: 3, status: "failed", error: "judge failed" },
      original.reservedCredits,
      original.reservationId,
    );
    expect(wallet.state.balance).toBe(START_BALANCE);

    // The approval resume re-reserves under the original identity…
    const resume = await reserveResumeCredits({
      clerkId: "clerk-123",
      conversationId: "conv-1",
      pausedRunId: "paused-1",
      estimatedInputTokens: 1000,
    });
    if (!resume.engaged || !resume.ok) throw new Error("expected resume billing to engage");
    expect(wallet.available()).toBe(START_BALANCE - resume.handle.reservedCredits);

    // …and the resumed segment fails its checks: the approvals route
    // settles it "failed", which must release the hold in full.
    await settleResumeCredits(resume.handle, {
      outputTokens: 500,
      status: "failed",
      error: "read-back judge failed after resume",
    });

    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
    expect(debitRows()).toHaveLength(0);
    expect(rpcNames()).not.toContain("settle_bits");
  });

  it("duplicate settlement: settling a completed run twice debits exactly once", async () => {
    const run = await reserveRun("req-dup-completed", 5);
    const settleArgs = {
      inputTokens: 10,
      outputTokens: 20,
      actualCredits: 3,
      status: "completed" as const,
    };

    const first = await settleRun(run.runId, settleArgs, run.reservedCredits, run.reservationId);
    expect(first).toMatchObject({ ok: true, creditsCharged: 3, creditsRefunded: 2 });
    expect(wallet.state.balance).toBe(START_BALANCE - 3);

    const second = await settleRun(run.runId, settleArgs, run.reservedCredits, run.reservationId);
    expect(second).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: 3, creditsRefunded: 2 });
    expect(wallet.state.balance).toBe(START_BALANCE - 3);
    expect(debitRows()).toHaveLength(1);
    expect(debitRows()[0].amount).toBe(3);
  });

  it("duplicate settlement: settling a failed run twice releases exactly once", async () => {
    const run = await reserveRun("req-dup-failed", 5);
    const settleArgs = {
      inputTokens: 10,
      outputTokens: 20,
      actualCredits: 3,
      status: "failed" as const,
      error: "judge failed",
    };

    const first = await settleRun(run.runId, settleArgs, run.reservedCredits, run.reservationId);
    expect(first).toMatchObject({ ok: true, creditsCharged: 0, creditsRefunded: 5 });
    expect(wallet.available()).toBe(START_BALANCE);

    const second = await settleRun(run.runId, settleArgs, run.reservedCredits, run.reservationId);
    expect(second).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: 0, creditsRefunded: 5 });
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
    expect(debitRows()).toHaveLength(0);
  });

  it("retry: the failed attempt nets zero and the completed retry debits exactly once", async () => {
    const attempt1 = await reserveRun("req-retry-attempt-1", 5);
    await settleRun(
      attempt1.runId,
      { inputTokens: 400, outputTokens: 300, actualCredits: 3, status: "failed", error: "judge failed" },
      attempt1.reservedCredits,
      attempt1.reservationId,
    );
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);

    const attempt2 = await reserveRun("req-retry-attempt-2", 5);
    const retried = await settleRun(
      attempt2.runId,
      { inputTokens: 400, outputTokens: 300, actualCredits: 3, status: "completed" },
      attempt2.reservedCredits,
      attempt2.reservationId,
    );
    expect(retried).toMatchObject({ ok: true, creditsCharged: 3 });
    expect(wallet.state.balance).toBe(START_BALANCE - 3);
    expect(debitRows()).toHaveLength(1);
    expect(rpcNames().filter((n) => n === "settle_bits")).toHaveLength(1);
  });

  it("idempotent resend: re-reserving the same request creates no second hold", async () => {
    const first = await reserveCredits(ctx("req-resend"), 5);
    expect(first.ok).toBe(true);
    expect(wallet.available()).toBe(START_BALANCE - 5);

    // Same clientRequestId resent (retry of the send itself): the
    // reservation is reused, not doubled — the wallet sees one hold.
    const second = await reserveCredits(ctx("req-resend"), 5);
    expect(wallet.state.reservations.size).toBe(1);
    expect(wallet.available()).toBe(START_BALANCE - 5);
    expect(second.reservationId).toBe(first.reservationId);

    if (!first.runId || !first.reservationId) throw new Error("expected a run");
    const result = await settleRun(
      first.runId,
      { inputTokens: 10, outputTokens: 10, actualCredits: 2, status: "failed", error: "judge failed" },
      first.reservedCredits,
      first.reservationId,
    );
    expect(result).toMatchObject({ ok: true, creditsCharged: 0, creditsRefunded: 5 });
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
  });

  it("cancellation: a user-cancelled run releases the hold in full and debits nothing", async () => {
    const run = await reserveRun("req-cancelled", 5);

    // The route's cancel/error settle site passes zeroed amounts.
    const result = await settleRun(
      run.runId,
      { inputTokens: 0, outputTokens: 0, actualCredits: 0, status: "cancelled" },
      run.reservedCredits,
      run.reservationId,
    );

    expect(result).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: 0, creditsRefunded: 5 });
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
    expect(debitRows()).toHaveLength(0);
    expect(rpcNames()).not.toContain("settle_bits");
  });

  it("interrupted run: the hold expires out of the available balance and a late settle cannot debit", async () => {
    const run = await reserveRun("req-interrupted", 5);
    expect(wallet.available()).toBe(START_BALANCE - 5);

    // The process dies mid-run: no settle call ever arrives. Time
    // passes beyond the reservation TTL (RESERVATION_TTL_SECONDS).
    const reservation = wallet.state.reservations.get(run.reservationId);
    if (!reservation) throw new Error("expected a reservation");
    reservation.expires_at = Date.now() - 1000;

    // get_available_balance counts only unexpired 'reserved' holds, so
    // the funds are NOT stranded: the displayed balance is whole again
    // even though the reservation row was never settled or released.
    expect(wallet.available()).toBe(START_BALANCE);
    expect(wallet.state.balance).toBe(START_BALANCE);

    // A zombie finalizer arriving after expiry cannot convert the
    // interrupted run into a debit: settle_bits rejects the expired
    // reservation and settleRun fails closed into reconciliation.
    const late = await settleRun(
      run.runId,
      { inputTokens: 10, outputTokens: 10, actualCredits: 3, status: "completed" },
      run.reservedCredits,
      run.reservationId,
    );
    expect(late).toMatchObject({ billingStatus: "failed", creditsCharged: 0, creditsRefunded: 0 });
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(debitRows()).toHaveLength(0);
    expect(wallet.state.reconciliations.length).toBeGreaterThan(0);
  });

  it("released hold: the full reserved amount returns to the available balance, no partial leakage", async () => {
    const run = await reserveRun("req-full-release", 7);
    expect(wallet.available()).toBe(START_BALANCE - 7);

    const result = await settleRun(
      run.runId,
      { inputTokens: 100, outputTokens: 100, actualCredits: 4, status: "failed", error: "judge failed" },
      run.reservedCredits,
      run.reservationId,
    );

    expect(result.creditsRefunded).toBe(7);
    expect(result.creditsCharged).toBe(0);
    expect(wallet.state.balance).toBe(START_BALANCE);
    expect(wallet.available()).toBe(START_BALANCE);
  });
});
