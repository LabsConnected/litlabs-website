import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Conversation silence bound (Larry, 2026-12-21): his voice session
 * "paused itself" before he had a fair chance to speak — the loop
 * used to give up on the third consecutive silent recognizer
 * session, and Android burns a no-speech session in a few seconds,
 * so three sessions could pass in well under half a minute.
 *
 * The pause now requires BOTH the old turn bound (>2 silent turns)
 * AND 45 seconds of wall-clock silence (with a hard ceiling of 8
 * silent turns). Pinned here:
 *  1. Three quick silent sessions (30s) do NOT pause the
 *     conversation — it keeps listening.
 *  2. Once 45s of silence has genuinely passed, the conversation
 *     pauses with the soft status line, never an error.
 */

const mocks = vi.hoisted(() => {
  const state = {
    activeAgent: "litt",
    audioLevel: 0,
    setTiming: vi.fn(),
    timing: null as unknown,
  };
  const useVoiceStore = (sel?: (s: typeof state) => unknown) =>
    sel ? sel(state) : state;
  (useVoiceStore as { getState?: () => typeof state }).getState = () => state;
  return { state, useVoiceStore };
});

vi.mock("@/features/voice/store/useVoiceStore", () => ({
  useVoiceStore: mocks.useVoiceStore,
}));

import { VoiceSessionProvider, useVoiceSession, type VoiceSessionCtx } from "./VoiceSessionContext";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.state.timing = createInitialTimingMetrics();
  installMockRecognition();
  vi.stubGlobal(
    "navigator",
    Object.defineProperty({}, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [],
          getAudioTracks: () => [],
        })),
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountSession() {
  let session: VoiceSessionCtx | null = null;
  function Probe() {
    session = useVoiceSession();
    return null;
  }
  render(
    <VoiceSessionProvider>
      <Probe />
    </VoiceSessionProvider>,
  );
  return () => session!;
}

/** Let one recognizer session run out its 10s no-speech clock. */
async function burnOneSilentSession() {
  await act(async () => {
    vi.advanceTimersByTime(10_000);
  });
}

describe("voice conversation — silence must earn the pause", () => {
  it("three quick silent sessions do not pause; 45s of silence does", async () => {
    vi.useFakeTimers();
    try {
      const getSession = mountSession();
      await act(async () => {
        await getSession().startVoice({ conversation: true });
      });
      expect(MockRecognition.instances.length).toBe(1);

      // Three silent sessions in 30 seconds — the OLD bound paused
      // the conversation right here.
      await burnOneSilentSession();
      await burnOneSilentSession();
      await burnOneSilentSession();
      expect(getSession().conversationMode).toBe(true);
      expect(getSession().micStatus).not.toContain("paused the conversation");
      // It genuinely kept listening: a fourth session opened.
      expect(MockRecognition.instances.length).toBe(4);

      // The silence clock starts when the first silent session
      // lands, so the fifth session ends at ~40s of accumulated
      // silence — still short of the floor, still listening.
      await burnOneSilentSession();
      await burnOneSilentSession();
      expect(getSession().conversationMode).toBe(true);
      expect(MockRecognition.instances.length).toBe(6);

      // The sixth session ends past 45s of accumulated silence:
      // now the conversation pauses, softly.
      await burnOneSilentSession();
      expect(getSession().conversationMode).toBe(false);
      expect(getSession().micStatus).toContain("paused the conversation");
      // And it stopped reopening the mic.
      expect(MockRecognition.instances.length).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});
