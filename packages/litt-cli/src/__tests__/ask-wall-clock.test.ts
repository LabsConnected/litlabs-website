/**
 * Diagnostic instrumentation — not a fix. Larry observed "23.354s total,
 * 2.816s reported agent execution" with no known cause yet. This exposes
 * process-start-to-finish wall clock (performance.now(), which measures
 * from Node's actual process start — no manual early capture needed)
 * alongside the existing loop-internal durationMs, so the next live
 * measurement can show exactly which stage the gap is in.
 */
import { describe, it, expect } from "vitest";
import { withWallClock } from "../commands/ask.js";

describe("withWallClock", () => {
  it("adds a wallClockMs field >= the existing durationMs", () => {
    const result = withWallClock({ content: "x", durationMs: 5, toolCalls: [], rounds: 1, usage: { total_tokens: 0 }, termination: "complete" as const });
    expect(typeof result.wallClockMs).toBe("number");
    expect(result.wallClockMs).toBeGreaterThanOrEqual(result.durationMs);
  });
});
