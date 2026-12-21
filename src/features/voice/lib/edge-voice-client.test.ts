import { describe, it, expect } from "vitest";
import { speechChunkBudgetMs } from "./edge-voice-client";

/**
 * The session speech watchdog re-arms per chunk with this budget
 * (Dec 21 voice-cutoff lane). The budget must always cover the two
 * real costs a chunk can incur on the Edge route — the bounded
 * fetch and the playback allowance — or the watchdog becomes the
 * thing that cuts speech off.
 */
describe("speechChunkBudgetMs", () => {
  it("covers the fetch bound plus the playback base for an empty chunk", () => {
    // 15s fetch bound + 15s playback base + 2s slack.
    expect(speechChunkBudgetMs("")).toBe(32_000);
  });

  it("grows with chunk length at the playback rate", () => {
    // 220 chars: 15s fetch + (15s + 220 × 120ms) play + 2s slack.
    expect(speechChunkBudgetMs("x".repeat(220))).toBe(58_400);
  });

  it("never shrinks as chunks grow", () => {
    expect(speechChunkBudgetMs("x".repeat(200))).toBeGreaterThan(
      speechChunkBudgetMs("x".repeat(50)),
    );
  });
});
