/**
 * Contextual routing + runtime responsiveness — P0 2026-12-11.
 *
 * Two observed defects:
 *   1. On a phone the execution clock advanced only every five seconds
 *      (reduced motion was stretching the clock, not just animations), so a
 *      long tool call looked frozen.
 *   2. "what's the weather in 49456" followed by "and tomorrow?" reached
 *      the model as a brand-new, context-free question and got an
 *      unrelated reply.
 */

import { describe, it, expect } from "vitest";
import { clockIntervalMs, isReducedMotion, REDUCED_CLOCK_MS } from "../ink/motion.js";
import { classifyUtilityWithContext, classifyUtilityIntent } from "../lib/utility-lane.js";

const termux = { TERMUX_VERSION: "0.118.3" };

describe("execution timer cadence", () => {
  it("ticks once a second on a phone, never once per five", () => {
    expect(isReducedMotion(termux)).toBe(true); // animations still stop
    expect(clockIntervalMs(1000, termux)).toBe(1000);
    expect(REDUCED_CLOCK_MS).toBe(1000);
  });

  it("still slows the fast thinking clock instead of leaving it at 5 Hz", () => {
    expect(clockIntervalMs(200, termux)).toBe(1000);
    expect(clockIntervalMs(200, {})).toBe(200);
  });

  it("leaves desktop cadence untouched", () => {
    expect(clockIntervalMs(1000, {})).toBe(1000);
    expect(isReducedMotion({})).toBe(false);
  });
});

describe("follow-up resolution against the previous turn", () => {
  it("inherits the ZIP for 'and tomorrow?'", () => {
    const match = classifyUtilityWithContext("and tomorrow?", [
      "what's the weather in 49456",
    ]);
    expect(match?.kind).toBe("weather");
    expect(match).toMatchObject({ zip: "49456" });
    expect((match as { targetDate: string | null }).targetDate).toBeTruthy();
  });

  it("inherits the ZIP when a later weather question omits it", () => {
    const match = classifyUtilityWithContext("is it raining?", [
      "weather in 90210",
    ]);
    expect(match).toMatchObject({ kind: "weather", zip: "90210" });
  });

  it("does not contaminate a self-contained question", () => {
    const match = classifyUtilityWithContext("weather in 10001", [
      "what's the weather in 49456",
    ]);
    expect(match).toMatchObject({ kind: "weather", zip: "10001" });
  });

  it("does not bend a new topic into the previous one", () => {
    expect(classifyUtilityWithContext("explain merge conflicts", [
      "what's the weather in 49456",
    ])).toBeNull();
  });

  it("does not inherit from a non-stable kind", () => {
    expect(classifyUtilityWithContext("and tomorrow?", [
      "what is 18% of 240",
    ])).toBeNull();
  });

  it("keeps direct classification when there is no prior turn", () => {
    expect(classifyUtilityWithContext("what is 2+2", [])?.kind).toBe("calculator");
    expect(classifyUtilityWithContext("and tomorrow?", [])).toBeNull();
  });

  it("resolves a place from the earlier time question", () => {
    const direct = classifyUtilityIntent("what time is it in Tokyo");
    expect(direct).toEqual({ kind: "time", timeZone: "Asia/Tokyo", place: "Tokyo" });
    const followUp = classifyUtilityWithContext("and in London?", [
      "what time is it in Tokyo",
    ]);
    expect(followUp).toMatchObject({ kind: "time", place: "London" });
  });
});
