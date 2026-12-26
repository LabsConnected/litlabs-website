import { describe, it, expect } from "vitest";
import {
  LIVE_CHECK_RETENTION_MS,
  freshnessLine,
  freshnessTimestamp,
  getLatestLiveCheck,
  mostRecentPerCapabilityTarget,
  pruneLiveChecks,
  withFreshnessStamp,
  type LiveCheckRecord,
} from "../live-check";

describe("live-check discipline — this-turn freshness stamp", () => {
  it("stamps a fresh live answer with a UTC this-turn timestamp", () => {
    const line = freshnessLine("2026-12-25T13:10:00.000Z");
    expect(line).toContain("checked this turn");
    expect(line).toContain("2026-12-25 13:10 UTC");
  });

  it("says plainly when an answer was last checked instead of pretending it is fresh", () => {
    const line = freshnessLine("2026-12-25T12:00:00.000Z", { fresh: false });
    expect(line).toContain("not checked this turn");
    expect(line).toContain("last checked 2026-12-25 12:00 UTC");
  });

  it("appends the stamp once and is idempotent", () => {
    const once = withFreshnessStamp("Weather for Grand Haven: 22F", "2026-12-25T13:10:00.000Z");
    expect(once).toContain("checked this turn");
    expect(withFreshnessStamp(once, "2026-12-25T13:10:00.000Z")).toBe(once);
  });

  it("formats timestamps consistently", () => {
    expect(freshnessTimestamp("2026-12-25T13:10:59.000Z")).toBe("2026-12-25 13:10 UTC");
  });
});

describe("live-check retention — 30 days rolling, most recent per capability+target", () => {
  const now = "2026-12-25T12:00:00.000Z";
  const records: LiveCheckRecord[] = [
    { capability: "weather.forecast", target: "Grand Haven", checkedAt: "2026-11-20T12:00:00.000Z" }, // 35d old
    { capability: "weather.forecast", target: "Grand Haven", checkedAt: "2026-12-24T12:00:00.000Z" },
    { capability: "weather.forecast", target: "Grand Haven", checkedAt: "2026-12-25T11:00:00.000Z" },
    { capability: "web.search", target: "Best Buy hours", checkedAt: "2026-12-20T12:00:00.000Z" },
    { capability: "hours", target: "Best Buy", checkedAt: "2026-12-25T10:00:00.000Z" },
  ];

  it("prunes anything older than 30 days", () => {
    const kept = pruneLiveChecks(records, now);
    expect(kept.some((r) => r.checkedAt === "2026-11-20T12:00:00.000Z")).toBe(false);
    expect(kept).toHaveLength(4);
    expect(LIVE_CHECK_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("keeps only the most recent record per (capability, target)", () => {
    const recent = mostRecentPerCapabilityTarget(pruneLiveChecks(records, now));
    const weather = recent.filter((r) => r.capability === "weather.forecast" && r.target === "Grand Haven");
    expect(weather).toHaveLength(1);
    expect(weather[0].checkedAt).toBe("2026-12-25T11:00:00.000Z");
    expect(recent).toHaveLength(3);
  });

  it("is directly queryable by claim verification (capability + target)", () => {
    const latest = getLatestLiveCheck(records, "hours", "Best Buy");
    expect(latest?.checkedAt).toBe("2026-12-25T10:00:00.000Z");
    expect(getLatestLiveCheck(records, "hours", "Target")).toBeNull();
  });
});
