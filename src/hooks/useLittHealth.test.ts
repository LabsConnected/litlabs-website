import { renderHook } from "@testing-library/react";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  useLittHealth,
  computeHealthCheckDelayMs,
  deriveFailureStatus,
  HEALTH_RETRY_THRESHOLD,
} from "./useLittHealth";

// 2026-12-03 Studio reliability audit: a single missed health check (e.g.
// a local dev Turbopack recompile pausing the server for a moment) must
// not read as a full outage — bounded quick retries first, "offline"
// only once the retry window is exhausted.
describe("computeHealthCheckDelayMs / deriveFailureStatus — pure bounded-retry logic", () => {
  it("stays in the quick-retry window below the threshold", () => {
    expect(deriveFailureStatus(1)).toBe("connecting");
    expect(deriveFailureStatus(HEALTH_RETRY_THRESHOLD - 1)).toBe("connecting");
    expect(computeHealthCheckDelayMs(1)).toBeLessThan(computeHealthCheckDelayMs(0));
  });

  it("declares offline only once the retry window is exhausted", () => {
    expect(deriveFailureStatus(HEALTH_RETRY_THRESHOLD)).toBe("offline");
    expect(deriveFailureStatus(HEALTH_RETRY_THRESHOLD + 5)).toBe("offline");
  });

  it("the post-offline retry delay is still bounded and non-zero (keeps trying, without hammering)", () => {
    const offlineDelay = computeHealthCheckDelayMs(HEALTH_RETRY_THRESHOLD);
    expect(offlineDelay).toBeGreaterThan(0);
  });
});

// Real timers deliberately — fake timers + RTL's internal setTimeout-based
// polling is a known-fragile combination. Production delays are seconds,
// so this test genuinely takes several seconds of real wall time; that is
// the accepted cost of exercising the actual scheduling wiring rather than
// just the pure delay function (covered above).
describe("useLittHealth — a single failed check does not read as offline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 25_000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for: ${label}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it(
    "stays 'connecting' through the bounded retry window, then 'offline' once exhausted, then recovers to 'verified' on the next success",
    async () => {
      let callCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          callCount += 1;
          if (callCount <= HEALTH_RETRY_THRESHOLD) {
            return Promise.reject(new Error("network blip"));
          }
          return Promise.resolve({ ok: true, json: async () => ({ status: "ok" }) });
        }),
      );

      const { result } = renderHook(() => useLittHealth());

      await waitUntil(() => callCount === 1, "first check to fire");
      expect(result.current.status).toBe("connecting");

      await waitUntil(() => callCount === HEALTH_RETRY_THRESHOLD, "retry window to exhaust");
      await waitUntil(() => result.current.status === "offline", "status to become offline");

      await waitUntil(() => callCount === HEALTH_RETRY_THRESHOLD + 1, "post-offline retry to fire");
      await waitUntil(() => result.current.status === "verified", "recovery to verified");
    },
    40_000,
  );
});
