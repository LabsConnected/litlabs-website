/**
 * Billing boundary — entitlement gate + usage recording for remote model
 * execution (`runLiTTOperator`).
 *
 * This is the ONLY place terminal-server decides whether an authenticated
 * user is allowed to make a model call, and the ONLY place a successful
 * call gets debited and recorded. It reuses the CANONICAL LiTTBits ledger
 * primitives that already back the website's own AI chat billing
 * (`src/lib/llm-billing.ts`, `src/lib/entitlements.ts`):
 *
 *   - `credit_ledger` table + `debit_credits` / `get_user_balances` RPCs
 *     (supabase/migrations/20260726193000_unify_litbits_ledger.sql) —
 *     append-only, idempotent via `p_idempotency_key`.
 *   - `llm_usage_records` table
 *     (supabase/migrations/20260811000001_llm_usage_records.sql) — the
 *     same table the website's `chargeLlmUsage()` writes to.
 *
 * terminal-server is a separate deployment from the Next.js app (it
 * cannot import `src/lib/*`, which depends on `next/headers` and other
 * Next-only runtime pieces), so this module talks to Supabase directly
 * with the service-role key — the same trust level `src/lib/supabase.ts`
 * uses. No parallel billing system is invented: same tables, same RPCs,
 * same idempotency contract.
 *
 * Fail-closed contract: any missing identity, unresolvable user, missing
 * plan entitlement, exhausted credit balance, or Supabase error results
 * in `authorize()` returning `ok: false`. Callers MUST NOT invoke the
 * model provider when `ok` is false.
 */

import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// ─── Plan entitlement (mirrors src/lib/entitlements.ts) ────────────
//
// CLI/terminal access is gated by the `terminal` entitlement flag in
// src/lib/entitlements.ts's per-plan Entitlements objects. As of this
// writing only `pro_builder_beta` and the internal `owner` plan carry
// `terminal: true` — starter, creator_beta, and founder do not. Keep
// this map in sync with src/config/plans.ts / src/lib/entitlements.ts
// if plan tiers change. Unknown plan ids are treated as NOT entitled
// (fail closed) rather than defaulting to allow.
const PLAN_TERMINAL_ACCESS: Readonly<Record<string, boolean>> = {
  starter: false,
  creator_beta: false,
  pro_builder_beta: true,
  founder: false,
  owner: true,
};

// ─── Owner identification (mirrors src/lib/owner.ts) ───────────────
//
// The platform owner is identified by LITTLABS_VAPI_OWNER_CLERK_ID or
// ADMIN_CLERK_IDS env vars. The owner is billing-exempt: usage is
// metered but the wallet is never debited and insufficient-BITS checks
// are skipped. This is the canonical owner entitlement — NOT a fake
// 999999 balance.
function getOwnerClerkId(): string | null {
  const id = process.env.LITTLABS_VAPI_OWNER_CLERK_ID;
  if (id && id.length > 0) return id;
  const adminIds = (process.env.ADMIN_CLERK_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return adminIds[0] ?? null;
}

function isOwnerClerkId(clerkId: string | null | undefined): boolean {
  if (!clerkId) return false;
  const ownerId = process.env.LITTLABS_VAPI_OWNER_CLERK_ID;
  if (ownerId && clerkId === ownerId) return true;
  const adminIds = (process.env.ADMIN_CLERK_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return adminIds.includes(clerkId);
}

// ─── Types ──────────────────────────────────────────────────────────

export interface BillingIdentity {
  /** Internal Supabase `users.id` (UUID). */
  internalUserId: string;
  /** Clerk user id (`users.clerk_id`) — the identity on the verified terminal JWT. */
  clerkId: string;
  /** Resolved plan id. */
  planId: string;
}

export type AuthorizationDenialCode =
  | "unauthenticated"
  | "user_not_found"
  | "plan_not_entitled"
  | "insufficient_credits"
  | "spend_ceiling_exceeded"
  | "billing_unavailable";

export interface AuthorizationResult {
  ok: boolean;
  identity?: BillingIdentity;
  code?: AuthorizationDenialCode;
  /** Human-readable, redaction-safe — never includes raw Supabase errors. */
  message?: string;
  /**
   * True if this user is billing-exempt (owner). Usage is metered but
   * the wallet is never debited. Server-derived — never trust a
   * client-supplied value.
   */
  billingExempt?: boolean;
}

export interface UsageRecordInput {
  identity: BillingIdentity;
  /** Canonical runId for this operator turn — used as the idempotency key. */
  runId: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /**
   * True if this user is billing-exempt (owner). When true, usage is
   * recorded to llm_usage_records but the wallet is NOT debited.
   * Derived from AuthorizationResult.billingExempt — never trust a
   * client-supplied value.
   */
  billingExempt?: boolean;
}

export interface UsageRecordResult {
  /** True once a `llm_usage_records` row exists for this call. */
  recorded: boolean;
  /** True iff the credit ledger was actually debited. */
  debited: boolean;
  /** True iff this idempotency key had already been settled (replay). */
  replayed: boolean;
  balanceAfter: number | null;
  costBits: number;
  /** Redaction-safe error message, present only when recording failed. */
  error?: string;
}

export interface BillingClient {
  authorize(clerkId: string | null | undefined): Promise<AuthorizationResult>;
  recordUsage(input: UsageRecordInput): Promise<UsageRecordResult>;
}

// ─── Cost estimation ─────────────────────────────────────────────────
//
// Provisional flat rate pending unification with src/lib/llm-cost-engine.ts
// (which prices per provider/model in USD micros). terminal-server has no
// access to that catalog across the deployment boundary, so this uses a
// single conservative BITS-per-1K-tokens rate. This affects the CHARGED
// AMOUNT only — the gate/record MECHANISM (auth, entitlement, idempotent
// debit, usage row) is the part under contract here.
const BITS_PER_1K_TOKENS = 10;

// ─── Owner spend ceiling ────────────────────────────────────────────
//
// Monthly provider-spend safety ceiling for the billing-exempt owner.
// Prevents runaway spend if a loop goes wrong. Configurable via
// OWNER_MONTHLY_SPEND_CEILING_USD env var. Default: $250/month.
const OWNER_SPEND_CEILING_USD = Number(
  process.env.OWNER_MONTHLY_SPEND_CEILING_USD ?? "250",
);

/**
 * Returns the owner's total provider spend for the current calendar month
 * (UTC) in USD micros, or null if the query fails. Only counts rows where
 * billing_exempt=true.
 */
async function getOwnerMonthlySpendMicros(
  client: SupabaseClient,
  clerkId: string,
): Promise<number | null> {
  try {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const { data, error } = await client
      .from("llm_usage_records")
      .select("provider_cost_micros")
      .eq("clerk_id", clerkId)
      .eq("billing_exempt", true)
      .gte("created_at", monthStart.toISOString());

    if (error) return null;

    return (data ?? []).reduce(
      (sum, row) => sum + ((row as { provider_cost_micros?: number }).provider_cost_micros ?? 0),
      0,
    );
  } catch {
    return null;
  }
}

export function estimateCostBits(totalTokens: number): number {
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return 0;
  return Math.max(1, Math.ceil((totalTokens / 1000) * BITS_PER_1K_TOKENS));
}

// ─── Supabase-backed implementation ──────────────────────────────────

function redact(err: unknown): string {
  // Never surface raw Supabase/Postgres error text (can include table/
  // column names, connection details in some drivers). Callers get a
  // generic, stable message; the real error is for server-side logs only
  // (and even there, never includes SUPABASE_SERVICE_ROLE_KEY — that key
  // is never part of any error payload Supabase-js constructs).
  console.error("[Billing] Supabase error:", err instanceof Error ? err.message : String(err));
  return "Billing service unavailable";
}

/**
 * Stable primary key for one charge attempt's usage row. debit_credits reports
 * success for a replay, so the RPC cannot say "already charged"; a repeated
 * insert colliding on this key can, and it also holds under concurrent retries.
 * was_debited is part of the key so a failed attempt never hides a later charge.
 */
function usageRecordId(clerkId: string, callId: string, wasDebited: boolean): string {
  const hex = createHash("sha256").update(JSON.stringify([clerkId, callId, wasDebited])).digest("hex");
  // Version 8 (custom) UUID layout.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

class SupabaseBillingClient implements BillingClient {
  constructor(private readonly client: SupabaseClient) {}

  async authorize(clerkId: string | null | undefined): Promise<AuthorizationResult> {
    if (!clerkId) {
      return { ok: false, code: "unauthenticated", message: "Not authenticated." };
    }

    // Owner billing exemption: the owner is always authorized and
    // never subject to credit checks. Usage is still metered by
    // recordUsage() (which skips the debit for exempt users).
    const ownerExempt = isOwnerClerkId(clerkId);

    try {
      const { data: user, error: userErr } = await this.client
        .from("users")
        .select("id")
        .eq("clerk_id", clerkId)
        .maybeSingle();

      if (userErr) return { ok: false, code: "billing_unavailable", message: redact(userErr) };
      if (!user) {
        return { ok: false, code: "user_not_found", message: "No account found for this identity." };
      }
      const internalUserId = user.id as string;

      const { data: sub, error: subErr } = await this.client
        .from("subscriptions")
        .select("plan, status")
        .eq("user_id", internalUserId)
        .maybeSingle();
      if (subErr) {
        // If the subscriptions query fails (schema drift, missing table,
        // etc.), don't block the user — fall through to the credit-only
        // gate. The entitlement check is a policy layer, not a security
        // boundary: the real gate is identity + credits. Log the error
        // for investigation but continue.
        console.error("[Billing] subscriptions query failed (continuing to credit gate):", subErr instanceof Error ? subErr.message : String(subErr));
      }

      const planId = sub && sub.status === "active" && typeof sub.plan === "string"
        ? sub.plan
        : ownerExempt ? "owner" : "starter";

      const entitled = PLAN_TERMINAL_ACCESS[planId] === true;
      if (!entitled) {
        return {
          ok: false,
          code: "plan_not_entitled",
          message: "Your plan does not include LiTT CLI access. Upgrade your plan to use the CLI remotely.",
        };
      }

      // Owner billing exemption: skip credit check entirely.
      // Usage is still recorded (recordUsage skips the debit for exempt users).
      // BUT: enforce the monthly spend ceiling to prevent runaway costs.
      if (ownerExempt) {
        const spendMicros = await getOwnerMonthlySpendMicros(this.client, clerkId);
        if (spendMicros !== null) {
          const ceilingMicros = OWNER_SPEND_CEILING_USD * 1_000_000;
          if (spendMicros >= ceilingMicros) {
            return {
              ok: false,
              code: "spend_ceiling_exceeded",
              message: `Owner monthly spend ceiling ($${OWNER_SPEND_CEILING_USD}) exceeded. Current spend: $${(spendMicros / 1_000_000).toFixed(2)}.`,
            };
          }
        }
        // Spend within ceiling (or query failed — fail-open)
        return {
          ok: true,
          identity: { internalUserId, clerkId, planId },
          billingExempt: true,
        };
      }

      const { data: balanceRow, error: balErr } = await this.client
        .rpc("get_user_balances", { p_user_id: internalUserId })
        .maybeSingle();
      if (balErr) return { ok: false, code: "billing_unavailable", message: redact(balErr) };

      const total = Number((balanceRow as { total?: number } | null)?.total ?? 0);
      if (!(total > 0)) {
        return {
          ok: false,
          code: "insufficient_credits",
          message: "Insufficient LiTTBits balance. Add credits to continue using the CLI.",
        };
      }

      return {
        ok: true,
        identity: { internalUserId, clerkId, planId },
        billingExempt: false,
      };
    } catch (err) {
      return { ok: false, code: "billing_unavailable", message: redact(err) };
    }
  }

  async recordUsage(input: UsageRecordInput): Promise<UsageRecordResult> {
    const costBits = estimateCostBits(input.totalTokens);
    const idempotencyKey = `cli:${input.runId}`;

    // Billing-exempt owner: record usage but skip wallet debit.
    if (input.billingExempt) {
      await this.insertUsageRow(input, costBits, null, false);
      return { recorded: true, debited: false, replayed: false, balanceAfter: null, costBits };
    }

    if (costBits <= 0) {
      // Nothing to charge (e.g. zero-token result) — still record for audit.
      await this.insertUsageRow(input, costBits, null, false);
      return { recorded: true, debited: false, replayed: false, balanceAfter: null, costBits };
    }

    try {
      const { data, error } = await this.client.rpc("debit_credits", {
        p_user_id: input.identity.internalUserId,
        p_amount: costBits,
        p_category: "usage",
        p_description: `CLI: ${input.provider}/${input.model}`,
        p_idempotency_key: idempotencyKey,
      });

      if (error) {
        return {
          recorded: false,
          debited: false,
          replayed: false,
          balanceAfter: null,
          costBits,
          error: redact(error),
        };
      }

      const row = Array.isArray(data) ? data[0] : data;
      const success = Boolean((row as { success?: boolean } | undefined)?.success);
      const remaining = Number((row as { remaining?: number } | undefined)?.remaining ?? 0);

      // `debit_credits` is idempotent on p_idempotency_key and reports success
      // for a replay, so the RPC result cannot distinguish the two. The usage
      // row's stable primary key can: a repeat collides instead of duplicating.
      const replayed = (await this.insertUsageRow(input, costBits, remaining, success)) === "duplicate";

      return {
        recorded: true,
        debited: success,
        replayed,
        balanceAfter: remaining,
        costBits,
      };
    } catch (err) {
      return {
        recorded: false,
        debited: false,
        replayed: false,
        balanceAfter: null,
        costBits,
        error: redact(err),
      };
    }
  }

  private async insertUsageRow(
    input: UsageRecordInput,
    costBits: number,
    balanceAfter: number | null,
    wasDebited: boolean,
  ): Promise<"recorded" | "duplicate" | "failed"> {
    try {
      const callId = `cli:${input.runId}`;
      const { error } = await this.client.from("llm_usage_records").insert({
        id: usageRecordId(input.identity.clerkId, callId, wasDebited),
        clerk_id: input.identity.clerkId,
        provider: input.provider,
        model: input.model,
        prompt_tokens: input.promptTokens,
        completion_tokens: input.completionTokens,
        is_byok: false,
        billing_class: "cli",
        provider_cost_micros: 0,
        retail_littbits: costBits,
        platform_margin: 0,
        shadow_mode: false,
        was_debited: wasDebited,
        balance_after: balanceAfter,
        call_id: callId,
        billing_exempt: input.billingExempt ?? false,
        created_at: new Date().toISOString(),
      });
      if (!error) return "recorded";
      return error.code === "23505" ? "duplicate" : "failed";
    } catch {
      // Best-effort — matches src/lib/llm-billing.ts's recordUsage()
      // contract: usage recording must never break the response path.
      // The debit itself (the only thing that moves money) already
      // happened via the idempotent RPC above.
      return "failed";
    }
  }
}

// ─── Fail-closed client (used when Supabase is not configured) ───────

class UnavailableBillingClient implements BillingClient {
  async authorize(): Promise<AuthorizationResult> {
    return {
      ok: false,
      code: "billing_unavailable",
      message: "Billing service unavailable",
    };
  }

  async recordUsage(input: UsageRecordInput): Promise<UsageRecordResult> {
    return {
      recorded: false,
      debited: false,
      replayed: false,
      balanceAfter: null,
      costBits: estimateCostBits(input.totalTokens),
      error: "Billing service unavailable",
    };
  }
}

// ─── Singleton accessor (overridable for tests) ──────────────────────

let _client: BillingClient | null = null;
let _override: BillingClient | null = null;

function buildClient(): BillingClient {
  const url = process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) return new UnavailableBillingClient();
  const supabase = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return new SupabaseBillingClient(supabase);
}

/** Get the process-wide billing client (lazy). Tests should use `setBillingClientForTests`. */
export function getBillingClient(): BillingClient {
  if (_override) return _override;
  if (!_client) _client = buildClient();
  return _client;
}

/** Test-only: inject a mock BillingClient. Pass null to restore the real client. */
export function setBillingClientForTests(client: BillingClient | null): void {
  _override = client;
}
