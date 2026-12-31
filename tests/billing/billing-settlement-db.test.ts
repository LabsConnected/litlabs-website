// @vitest-environment node
/**
 * Runs the real billing code against the real SQL functions, for two defects:
 *
 *   A. A Studio reply that costs more than its hold was rejected by
 *      settle_bits (overage_rejected), so finished work was never charged.
 *   B. debit_credits answers success=true for a replay, so a retried charge
 *      wrote a second llm_usage_records row (and a second cost evidence row).
 *
 * Needs a disposable LOCAL Postgres with supabase/migrations applied. Skipped
 * otherwise, and refuses any host that is not loopback because it writes rows.
 * CI sets BILLING_DB_TESTS_REQUIRED=1 (scripts/ci-vitest-shard.mjs shard 1/8
 * provisions a disposable local Supabase stack): there a missing or
 * non-local database is a
 * failure, never a silent skip, so a green job proves these tests ran.
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:5544/litt \
 *     pnpm exec vitest run tests/billing/billing-settlement-db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
const dbTestsRequired = process.env.BILLING_DB_TESTS_REQUIRED === "1";
const isLocal = (() => {
  try {
    return !!databaseUrl && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname);
  } catch {
    return false;
  }
})();

type PgPool = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  end: () => Promise<void>;
};
const holder = vi.hoisted(() => ({ pool: null as unknown, failNextRpc: null as string | null }));

// The few PostgREST query shapes the billing modules use, on top of pg.
vi.mock("@/lib/supabase", () => {
  const pool = () => holder.pool as PgPool;
  const run = async (sql: string, values: unknown[]) => {
    try {
      return { data: (await pool().query(sql, values)).rows, error: null };
    } catch (e) {
      const err = e as { message: string; code?: string };
      return { data: null, error: { message: err.message, code: err.code } };
    }
  };
  const encode = (v: unknown) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v);
  const from = (table: string) => {
    let verb = "select";
    let row: Record<string, unknown> = {};
    let limit = "";
    let onConflict = "";
    const filters: [string, unknown][] = [];
    const exec = () => {
      const cols = Object.keys(row);
      const values: unknown[] = cols.map((c) => encode(row[c]));
      if (verb === "insert") {
        return run(
          `INSERT INTO public.${table} (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})
           ${onConflict ? `ON CONFLICT (${onConflict}) DO UPDATE SET ${onConflict}=EXCLUDED.${onConflict}` : ""} RETURNING *`,
          values,
        );
      }
      const where = filters.map(([c, v]) => { values.push(v); return `${c}=$${values.length}`; }).join(" AND ") || "true";
      if (verb === "update") {
        return run(`UPDATE public.${table} SET ${cols.map((c, i) => `${c}=$${i + 1}`).join(",")} WHERE ${where} RETURNING *`, values);
      }
      return run(`SELECT * FROM public.${table} WHERE ${where} ${limit}`, values);
    };
    const one = async () => {
      const r = await exec();
      return { data: r.data?.[0] ?? null, error: r.error };
    };
    const q = {
      select: () => q,
      insert: (v: Record<string, unknown>) => { verb = "insert"; row = v; return q; },
      upsert: (v: Record<string, unknown>, o: { onConflict: string }) => { verb = "insert"; row = v; onConflict = o.onConflict; return q; },
      update: (v: Record<string, unknown>) => { verb = "update"; row = v; return q; },
      eq: (c: string, v: unknown) => { filters.push([c, v]); return q; },
      or: () => { filters.push(["false", true]); return q; },
      order: () => q,
      limit: (n: number) => { limit = `LIMIT ${n}`; return q; },
      maybeSingle: one,
      single: one,
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => exec().then(ok, bad),
    };
    return q;
  };
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    const result = await run(
      `SELECT * FROM public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(",")})`,
      keys.map((k) => args[k]),
    );
    if (holder.failNextRpc === name) {
      // The transaction committed; only the response was lost.
      holder.failNextRpc = null;
      return { data: null, error: { message: "connection reset after commit" } };
    }
    return result;
  };
  const client = { from, rpc };
  return { supabaseAdmin: client, getSupabaseAdmin: () => client };
});
vi.mock("@/lib/owner", () => ({
  isBillingExempt: () => false,
  isOwnerClerkId: () => false,
  isOwnerWithinSpendCeiling: async () => ({ withinCeiling: true, spendMicros: 0 }),
  OWNER_SPEND_CEILING_USD: 250,
}));
vi.mock("@/lib/metering", () => ({ emitUsageEvent: vi.fn() }));

import { estimateCredits, reserveCredits, settleRun } from "@/lib/agent-billing";
import { chargeLlmUsage } from "@/lib/llm-billing";

const db = () => holder.pool as PgPool;

async function wallet(bits = 100) {
  const clerkId = `settle-db-${crypto.randomUUID()}`;
  const { rows } = await db().query(
    "INSERT INTO public.users (clerk_id,email) VALUES ($1,$2) RETURNING id",
    [clerkId, `${clerkId}@litt.test`],
  );
  const userId = rows[0].id as string;
  await db().query("SELECT * FROM public.grant_credits($1::uuid,$2,'subscription_grant','monthly','Test grant',$3)", [
    userId, bits, `grant-${clerkId}`,
  ]);
  return { clerkId, userId };
}
const balance = async (userId: string) =>
  (await db().query("SELECT * FROM public.get_available_balance($1::uuid)", [userId])).rows[0];
const count = async (sql: string, values: unknown[]) => Number((await db().query(sql, values)).rows[0].count);

/** Same sizing as the Studio messages route: prompt + 2,048 output tokens. */
async function hold(clerkId: string, promptTokens = 500) {
  const reserved = await reserveCredits(
    { clerkId, agentInstanceId: "builtin:litt", agentId: null, agentVersionId: null, idempotencyKey: crypto.randomUUID() },
    estimateCredits(promptTokens + 2048, 0, 1, 1),
  );
  expect(reserved).toMatchObject({ ok: true });
  return reserved;
}

if (dbTestsRequired && !isLocal) {
  throw new Error(
    "BILLING_DB_TESTS_REQUIRED=1 but no loopback DATABASE_URL/SUPABASE_DB_URL is set; " +
      "the billing database tests must run, not skip",
  );
}

describe.skipIf(!isLocal)("billing settlement against the real SQL functions", () => {
  beforeAll(async () => {
    const pgModule = "pg";
    const { Pool } = await import(pgModule);
    holder.pool = new Pool({ connectionString: databaseUrl, max: 8 });
  });
  afterAll(async () => { await db()?.end(); });

  it("A: charges the held amount when a long reply costs more than its hold", async () => {
    const { clerkId, userId } = await wallet();
    const r = await hold(clerkId);
    const actualCredits = estimateCredits(500, 6000, 1, 1);
    expect(actualCredits).toBeGreaterThan(r.reservedCredits);

    const settled = await settleRun(
      r.runId!, { inputTokens: 500, outputTokens: 6000, actualCredits, status: "completed" }, r.reservedCredits, r.reservationId,
    );

    expect(settled).toMatchObject({ ok: true, billingStatus: "confirmed", creditsCharged: r.reservedCredits, creditsRefunded: 0 });
    expect(await balance(userId)).toMatchObject({ ledger_total: 100 - r.reservedCredits, reserved_total: 0 });
  });

  it("A: settling the same over-hold run twice debits once and stays confirmed", async () => {
    const { clerkId, userId } = await wallet();
    const r = await hold(clerkId);
    const result = { inputTokens: 500, outputTokens: 6000, actualCredits: estimateCredits(500, 6000, 1, 1), status: "completed" as const };
    await settleRun(r.runId!, result, r.reservedCredits, r.reservationId);
    const again = await settleRun(r.runId!, result, r.reservedCredits, r.reservationId);
    expect(again).toMatchObject({ billingStatus: "confirmed", creditsCharged: r.reservedCredits });
    expect(await balance(userId)).toMatchObject({ ledger_total: 100 - r.reservedCredits });
  });

  it("A: a lost settle response is retried and confirmed without a second debit", async () => {
    const { clerkId, userId } = await wallet();
    const r = await hold(clerkId);
    holder.failNextRpc = "settle_bits";
    const settled = await settleRun(
      r.runId!, { inputTokens: 500, outputTokens: 400, actualCredits: 2, status: "completed" }, r.reservedCredits, r.reservationId,
    );
    expect(settled).toMatchObject({ billingStatus: "confirmed", creditsCharged: 2 });
    expect(await balance(userId)).toMatchObject({ ledger_total: 98, reserved_total: 0 });
  });

  it("A: a failed run still charges nothing and returns the whole hold", async () => {
    const { clerkId, userId } = await wallet();
    const r = await hold(clerkId);
    await settleRun(
      r.runId!, { inputTokens: 500, outputTokens: 6000, actualCredits: 8, status: "failed" }, r.reservedCredits, r.reservationId,
    );
    expect(await balance(userId)).toMatchObject({ ledger_total: 100, reserved_total: 0, available: 100 });
  });

  const llm = (clerkId: string, callId: string) => ({
    clerkId, callId, provider: "gemini", model: "gemini-2.5-flash", promptTokens: 1000, completionTokens: 500, isByok: false,
  });

  it.each(["sequential", "concurrent"])("B: a %s retry of one call debits and records usage once", async (mode) => {
    const { clerkId, userId } = await wallet();
    const input = llm(clerkId, crypto.randomUUID());
    const results = mode === "concurrent"
      ? await Promise.all([chargeLlmUsage(input), chargeLlmUsage(input)])
      : [await chargeLlmUsage(input), await chargeLlmUsage(input)];

    const bits = results[0].cost.retailLiTTBits;
    expect(await balance(userId)).toMatchObject({ ledger_total: 100 - bits });
    expect(await count("SELECT count(*) FROM public.llm_usage_records WHERE call_id=$1", [input.callId])).toBe(1);
    expect(await count(
      "SELECT count(*) FROM public.cost_events c JOIN public.usage_events u USING (usage_event_id) WHERE u.idempotency_key=$1",
      [`llm:${input.callId}`],
    )).toBe(1);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
  });

  it("B: two different calls are both charged and both recorded", async () => {
    const { clerkId } = await wallet();
    await chargeLlmUsage(llm(clerkId, crypto.randomUUID()));
    await chargeLlmUsage(llm(clerkId, crypto.randomUUID()));
    expect(await count("SELECT count(*) FROM public.llm_usage_records WHERE clerk_id=$1", [clerkId])).toBe(2);
  });
});
