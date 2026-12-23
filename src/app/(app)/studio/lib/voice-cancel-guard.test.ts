import { describe, it, expect, afterEach } from "vitest";
import {
  isDeliberateCancelSource,
  shouldBlockCancelDuringVoiceSession,
  setVoiceSessionLiveForCancelGuard,
  isVoiceSessionLiveForCancelGuard,
  resetVoiceCancelGuardForTests,
  type ConversationCancelSource,
} from "./voice-cancel-guard";

/**
 * Voice cancel guard (voice round 3, Dec 22): while a voice session is
 * live, only a deliberate press on a visible Stop control may cancel
 * the in-flight turn. These tests pin the source taxonomy and the
 * block matrix the conversation hook enforces.
 */

const DELIBERATE: ConversationCancelSource[] = [
  "composer_stop",
  "status_header_stop",
  "operator_stop",
  "litt_live_stop",
];

const NON_DELIBERATE: ConversationCancelSource[] = [
  "untagged",
  "programmatic:voice_watchdog",
  "programmatic:session_cleanup",
];

afterEach(() => {
  resetVoiceCancelGuardForTests();
});

describe("cancel source taxonomy", () => {
  it.each(DELIBERATE)("%s is a deliberate Stop source", (source) => {
    expect(isDeliberateCancelSource(source)).toBe(true);
  });

  it.each(NON_DELIBERATE)("%s is not a deliberate Stop source", (source) => {
    expect(isDeliberateCancelSource(source)).toBe(false);
  });

  it("unknown strings are never deliberate", () => {
    expect(isDeliberateCancelSource("")).toBe(false);
    expect(isDeliberateCancelSource("stop")).toBe(false);
    expect(isDeliberateCancelSource("programmatic")).toBe(false);
  });
});

describe("shouldBlockCancelDuringVoiceSession", () => {
  it.each(DELIBERATE)(
    "deliberate source %s is never blocked, voice live or not",
    (source) => {
      expect(shouldBlockCancelDuringVoiceSession(source, true)).toBe(false);
      expect(shouldBlockCancelDuringVoiceSession(source, false)).toBe(false);
    },
  );

  it.each(NON_DELIBERATE)(
    "non-deliberate source %s is blocked only while a voice session is live",
    (source) => {
      expect(shouldBlockCancelDuringVoiceSession(source, true)).toBe(true);
      expect(shouldBlockCancelDuringVoiceSession(source, false)).toBe(false);
    },
  );
});

describe("voice liveness mirror", () => {
  it("defaults to not live, follows the setter, and resets", () => {
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);
    setVoiceSessionLiveForCancelGuard(true);
    expect(isVoiceSessionLiveForCancelGuard()).toBe(true);
    setVoiceSessionLiveForCancelGuard(false);
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);
    setVoiceSessionLiveForCancelGuard(true);
    resetVoiceCancelGuardForTests();
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);
  });
});
