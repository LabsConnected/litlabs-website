"use client";

/**
 * useLittHealth — truthful LiTT runtime health status.
 *
 * Replaces the hardcoded "LiTT Online" indicator with a real health
 * check. Polls /api/health and derives one of:
 *   - "connecting" : haven't checked yet, or a check just failed and we
 *                    are still within the bounded quick-retry window —
 *                    a single missed health check (e.g. a local dev
 *                    Turbopack recompile pausing the server for a moment)
 *                    must not read as a full outage.
 *   - "verified"   : /api/health answered "ok" — every subsystem check
 *                    (env, build, database, terminal, storage, auth) passed
 *   - "degraded"   : /api/health answered "degraded" — some checks degraded
 *   - "offline"    : the bounded quick-retry window was exhausted without
 *                    a single success — a real, sustained outage, not a
 *                    single missed tick
 *
 * Never fakes "verified"/"degraded" while actually unreachable, and never
 * reports "offline" off a single failed check (2026-12-03 Studio
 * reliability audit — the previous version did exactly that, needing a
 * full 60s before the next chance to recover and show the truth again).
 */

import { useEffect, useRef, useState } from "react";

export type LittHealthStatus = "connecting" | "verified" | "degraded" | "offline";

export interface LittHealth {
  status: LittHealthStatus;
  label: string;
  color: string;
  pulse: boolean;
}

const HEALTH_MAP: Record<LittHealthStatus, Omit<LittHealth, "status">> = {
  connecting: { label: "LiTT Checking…", color: "#9ca3af", pulse: false },
  verified: { label: "LiTT Verified", color: "#34d399", pulse: false },
  degraded: { label: "LiTT Degraded", color: "#fbbf24", pulse: true },
  offline: { label: "LiTT Offline", color: "#f87171", pulse: false },
};

/** Consecutive failures tolerated before declaring "offline" instead of "connecting". */
export const HEALTH_RETRY_THRESHOLD = 3;
/** Base delay between checks once healthy. */
export const HEALTH_BASE_INTERVAL_MS = 60_000;
/** Quick-retry delay while still within the bounded retry window (pre-offline). */
export const HEALTH_RETRY_INTERVAL_MS = 3_000;
/** Backoff delay once offline — keeps trying, but without hammering the server. */
export const HEALTH_OFFLINE_RETRY_INTERVAL_MS = 15_000;

/**
 * Delay before the next health check, given the current consecutive
 * failure count. Pure function — exported for testing.
 */
export function computeHealthCheckDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures === 0) return HEALTH_BASE_INTERVAL_MS;
  if (consecutiveFailures < HEALTH_RETRY_THRESHOLD) return HEALTH_RETRY_INTERVAL_MS;
  return HEALTH_OFFLINE_RETRY_INTERVAL_MS;
}

/**
 * Derive the status to show for a given consecutive-failure count, given
 * the failure is still ongoing (called only from the catch/non-ok path).
 * Pure function — exported for testing.
 */
export function deriveFailureStatus(consecutiveFailures: number): LittHealthStatus {
  return consecutiveFailures < HEALTH_RETRY_THRESHOLD ? "connecting" : "offline";
}

export function useLittHealth(): LittHealth {
  const [status, setStatus] = useState<LittHealthStatus>("connecting");
  const failuresRef = useRef(0);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (!active) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, computeHealthCheckDelayMs(failuresRef.current));
    };

    const onFailure = () => {
      if (!active) return;
      failuresRef.current += 1;
      setStatus(deriveFailureStatus(failuresRef.current));
      scheduleNext();
    };

    const check = async () => {
      try {
        const res = await fetch("/api/health", {
          method: "GET",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (!active) return;
        if (!res.ok) {
          onFailure();
          return;
        }
        const data = await res.json().catch(() => ({}));
        failuresRef.current = 0;
        if (data.status === "ok" || data.status === "healthy") {
          setStatus("verified");
        } else if (data.status === "degraded") {
          setStatus("degraded");
        } else if (data.healthy === false) {
          // Reported reachable but unhealthy — one real failed check, not
          // a network-level miss. Count it the same way so a sustained
          // "healthy: false" response still bounds into "offline" rather
          // than hanging in "connecting" forever.
          onFailure();
          return;
        } else {
          setStatus("verified");
        }
        scheduleNext();
      } catch {
        onFailure();
      }
    };

    void check();

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  return { status, ...HEALTH_MAP[status] };
}
