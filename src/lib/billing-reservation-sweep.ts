// Expired-hold sweep caller — DISABLED unless explicitly enabled.
//
// reserve_bits holds expire after RESERVATION_TTL_SECONDS (3600s).
// What expire_stale_reservations() DOES depends on which migration
// the database actually has, and the two definitions in this repo
// differ in kind, not degree:
//   - 20260814200000 (B2): marks overdue 'reserved' rows 'expired'.
//     Bookkeeping only; debits nothing.
//   - 20261022180000 (#684): redefines the same entry point to route
//     through sweep_expired_reservations(), which SETTLES (debits
//     accrued_bits via settle_bits) for Studio runs still in
//     'awaiting_approval' / 'settlement_claimed' whose paused run
//     expired, was rejected, or is pending past expiry — i.e. it
//     charges abandoned approvals, and its return value reports
//     only the expired count, hiding the settlements.
// PR #1397 wired this caller to run at startup and every 15 minutes
// on the B2 assumption ("moves no money"). If the October migration
// is applied to a database, that assumption charges customers for
// approvals they never gave. So the sweep now refuses to call the
// RPC at all unless BILLING_RESERVATION_SWEEP_ENABLED=1 — the same
// opt-in the October migration header names. Enable it only after
// verifying which definition the target database has and accepting
// that definition's charge policy. Default off is safe: available-
// balance math already ignores overdue holds, so a never-swept hold
// row is stale bookkeeping, not a money move.
//
// Mirrors startStaleRunSweeper (paused-run-store): idempotent per
// process, unref'd timer, failures logged and swallowed so billing
// maintenance can never take the app down.

import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";

export const RESERVATION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** Explicit opt-in; anything other than "1" keeps the sweep off. */
export function isReservationSweepEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.BILLING_RESERVATION_SWEEP_ENABLED === "1";
}

type RpcClient = {
  rpc: (
    fn: string,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

/** Run one sweep. Returns the expired count, or null when skipped/failed. */
export async function sweepExpiredReservations(
  client?: RpcClient,
  env: Record<string, string | undefined> = process.env,
): Promise<number | null> {
  // No opt-in, no RPC call — regardless of client. See header: the
  // RPC may settle abandoned approvals on an October-migration DB.
  if (!isReservationSweepEnabled(env)) return null;
  const sb = client ?? (isAdminSupabaseConfigured() ? getAdminSupabase() : null);
  if (!sb) return null;
  try {
    const { data, error } = await sb.rpc("expire_stale_reservations");
    if (error) {
      console.error("[billing-sweep] expire_stale_reservations failed:", error.message);
      return null;
    }
    const count = typeof data === "number" ? data : Number(data);
    if (Number.isFinite(count) && count > 0) {
      console.log(`[billing-sweep] expired ${count} stale reservation hold(s)`);
    }
    return Number.isFinite(count) ? count : null;
  } catch (e) {
    console.error("[billing-sweep] expire_stale_reservations error:", e);
    return null;
  }
}

const sweepGlobal = globalThis as typeof globalThis & {
  __littReservationSweeper?: ReturnType<typeof setInterval>;
};

/** Start the periodic sweep (once per process). Returns false if already running. */
export function startReservationSweeper(
  intervalMs: number = RESERVATION_SWEEP_INTERVAL_MS,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isReservationSweepEnabled(env)) return false;
  if (sweepGlobal.__littReservationSweeper) return false;
  // Sweep once at startup so holds orphaned by the previous process are
  // cleaned without waiting a full interval, then on the interval.
  void sweepExpiredReservations(undefined, env);
  const timer = setInterval(() => {
    void sweepExpiredReservations(undefined, env);
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  sweepGlobal.__littReservationSweeper = timer;
  return true;
}

/** Stop the sweep (tests / graceful shutdown). */
export function stopReservationSweeper(): void {
  if (sweepGlobal.__littReservationSweeper) {
    clearInterval(sweepGlobal.__littReservationSweeper);
    sweepGlobal.__littReservationSweeper = undefined;
  }
}
