// Expired-hold sweep caller.
//
// reserve_bits holds expire after RESERVATION_TTL_SECONDS (3600s), and the
// expire_stale_reservations() RPC (B2 migration) marks overdue 'reserved'
// rows 'expired' — but nothing ever called it, so a crashed/never-settled
// run's hold row stayed 'reserved' forever. Available-balance math already
// ignores overdue holds, so this is bookkeeping hygiene, not a money move:
// the RPC debits nothing and releases no ledger entries.
//
// Mirrors startStaleRunSweeper (paused-run-store): idempotent per process,
// unref'd timer, failures logged and swallowed so billing maintenance can
// never take the app down.

import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";

export const RESERVATION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

type RpcClient = {
  rpc: (
    fn: string,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

/** Run one sweep. Returns the expired count, or null when skipped/failed. */
export async function sweepExpiredReservations(
  client?: RpcClient,
): Promise<number | null> {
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
): boolean {
  if (sweepGlobal.__littReservationSweeper) return false;
  // Sweep once at startup so holds orphaned by the previous process are
  // cleaned without waiting a full interval, then on the interval.
  void sweepExpiredReservations();
  const timer = setInterval(() => {
    void sweepExpiredReservations();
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
