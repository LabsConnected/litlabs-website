import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  PLAIN_CHAT_SILENCE_TIMEOUT_MS,
  EXECUTION_SILENCE_TIMEOUT_MS,
  turnSilenceTimeoutMs,
  silenceTimeoutError,
  isTimeoutAbort,
  abortKind,
  TURN_TIMEOUT_MESSAGE,
  timeoutSettlementContent,
  isTimeoutSettlementContent,
  startSilenceWatchdog,
} from "./turn-deadline";

/**
 * Silence bound (Larry, 2026-12-23): "if it's not able to respond,
 * I'm sick of it where I have to stop it". A turn that produces
 * nothing must settle ITSELF honestly instead of sitting in
 * Thinking until Larry presses Stop. The bound is on silence —
 * visible progress resets it, so a genuinely working build is
 * never killed by it; the existing total caps stay the outer bound.
 */

describe("turnSilenceTimeoutMs", () => {
  it("plain chat gets a shorter silence bound than execution", () => {
    expect(turnSilenceTimeoutMs(false)).toBe(PLAIN_CHAT_SILENCE_TIMEOUT_MS);
    expect(turnSilenceTimeoutMs(true)).toBe(EXECUTION_SILENCE_TIMEOUT_MS);
    expect(PLAIN_CHAT_SILENCE_TIMEOUT_MS).toBeLessThan(EXECUTION_SILENCE_TIMEOUT_MS);
    // Silence bound fires before the plain-chat total cap (90s).
    expect(PLAIN_CHAT_SILENCE_TIMEOUT_MS).toBeLessThan(90_000);
  });

  it("a silence abort classifies as timeout, never as a user stop", () => {
    const controller = new AbortController();
    controller.abort(silenceTimeoutError(45_000));
    expect(isTimeoutAbort(controller.signal)).toBe(true);
    expect(abortKind(controller.signal)).toBe("timeout");
  });

  it("timeout settlement content is honest and keeps partial output", () => {
    expect(timeoutSettlementContent("")).toBe(TURN_TIMEOUT_MESSAGE);
    expect(TURN_TIMEOUT_MESSAGE).toContain("could not get an answer");
    expect(timeoutSettlementContent("Partial reply")).toContain("Partial reply");
    expect(timeoutSettlementContent("Partial reply")).toContain("could not get an answer");
  });

  it("claim 7: timeout settlement is recognized with or without partial text", () => {
    // The banner-suppression checks key on settlement kind via this
    // one predicate — a prefix test missed the partial shape, where
    // the honest line is appended AFTER the partial reply.
    expect(isTimeoutSettlementContent(timeoutSettlementContent(""))).toBe(true);
    expect(
      isTimeoutSettlementContent(
        timeoutSettlementContent("Here is part of the answer"),
      ),
    ).toBe(true);
    // Genuine failures keep their banner: no shape of theirs matches.
    expect(isTimeoutSettlementContent("The provider failed to answer.")).toBe(false);
    expect(
      isTimeoutSettlementContent(
        "Partial reply\n\nThe run failed: provider unavailable",
      ),
    ).toBe(false);
    expect(isTimeoutSettlementContent("")).toBe(false);
    expect(
      isTimeoutSettlementContent(
        "I could not get an answer that time is what the model said.",
      ),
    ).toBe(false);
  });
});

describe("startSilenceWatchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires when nothing progresses within the bound — no user Stop needed", () => {
    const onSilence = vi.fn();
    const watchdog = startSilenceWatchdog({ silenceMs: 45_000, onSilence });
    vi.advanceTimersByTime(44_000);
    expect(onSilence).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(onSilence).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("visible progress resets the bound — a working turn is not killed", () => {
    const onSilence = vi.fn();
    const watchdog = startSilenceWatchdog({ silenceMs: 45_000, onSilence });
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(30_000);
      watchdog.progress();
    }
    expect(onSilence).not.toHaveBeenCalled();
    // Then silence: it settles itself.
    vi.advanceTimersByTime(51_000);
    expect(onSilence).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("stop() disarms it and it never fires twice", () => {
    const onSilence = vi.fn();
    const watchdog = startSilenceWatchdog({ silenceMs: 10_000, onSilence });
    watchdog.stop();
    vi.advanceTimersByTime(60_000);
    expect(onSilence).not.toHaveBeenCalled();

    const onSilence2 = vi.fn();
    const watchdog2 = startSilenceWatchdog({ silenceMs: 10_000, onSilence: onSilence2 });
    vi.advanceTimersByTime(120_000);
    expect(onSilence2).toHaveBeenCalledTimes(1);
    watchdog2.stop();
  });
});
