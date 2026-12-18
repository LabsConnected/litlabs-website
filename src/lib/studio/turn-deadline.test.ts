// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  PLAIN_CHAT_TURN_TIMEOUT_MS,
  EXECUTION_TURN_TIMEOUT_MS,
  turnDeadlineMs,
  executionTurnTimeoutMs,
  hardTimeoutError,
  abortKind,
  isTimeoutAbort,
  cancelledRunActivity,
} from "./turn-deadline";

describe("turnDeadlineMs", () => {
  it("keeps plain chat on the 90-second lane", () => {
    expect(turnDeadlineMs(false, {})).toBe(PLAIN_CHAT_TURN_TIMEOUT_MS);
    expect(PLAIN_CHAT_TURN_TIMEOUT_MS).toBe(90_000);
  });

  it("gives execution turns the larger budget", () => {
    expect(turnDeadlineMs(true, {})).toBe(EXECUTION_TURN_TIMEOUT_MS);
    expect(EXECUTION_TURN_TIMEOUT_MS).toBeGreaterThan(PLAIN_CHAT_TURN_TIMEOUT_MS);
  });

  it("honors the env override inside the clamp", () => {
    expect(executionTurnTimeoutMs({ STUDIO_EXECUTION_TURN_TIMEOUT_MS: "300000" })).toBe(300_000);
    expect(executionTurnTimeoutMs({ STUDIO_EXECUTION_TURN_TIMEOUT_MS: "1000" })).toBe(90_000);
    expect(executionTurnTimeoutMs({ STUDIO_EXECUTION_TURN_TIMEOUT_MS: "99999999" })).toBe(1_800_000);
    expect(executionTurnTimeoutMs({ STUDIO_EXECUTION_TURN_TIMEOUT_MS: "junk" })).toBe(EXECUTION_TURN_TIMEOUT_MS);
  });
});

describe("abort classification", () => {
  it("classifies the deadline abort as a timeout, never a user stop", () => {
    const controller = new AbortController();
    controller.abort(hardTimeoutError(600_000));
    expect(abortKind(controller.signal)).toBe("timeout");
    expect(isTimeoutAbort(controller.signal)).toBe(true);
    expect(cancelledRunActivity(controller.signal)).toBe("Task timed out at the turn limit");
  });

  it("classifies a bare abort (cancel endpoint) as a user stop", () => {
    const controller = new AbortController();
    controller.abort();
    expect(abortKind(controller.signal)).toBe("user");
    expect(cancelledRunActivity(controller.signal)).toBe("Task cancelled by user");
  });

  it("treats a non-aborted signal as other", () => {
    const controller = new AbortController();
    expect(abortKind(controller.signal)).toBe("other");
    expect(isTimeoutAbort(controller.signal)).toBe(false);
    expect(abortKind(null)).toBe("other");
    expect(abortKind(undefined)).toBe("other");
  });
});
