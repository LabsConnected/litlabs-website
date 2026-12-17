import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Packet (Larry, 2026-12-17) FAIL 3 — in the continuous conversation loop,
 * a turn where recognition ends with nothing heard (a natural silence gap,
 * not an explicit Stop/exit) unconditionally called setConversation(false)
 * and surfaced the harsh "I didn't hear anything — check that the right
 * microphone is selected..." message, dead-ending the loop instead of
 * retrying. Root cause: the onend empty-transcript branch never checked
 * conversationModeRef, unlike every other exit path in this file
 * (finishUnspokenTurn, finishSpeaking, interrupt), which all check it and
 * reopen the mic gracefully.
 */

const mocks = vi.hoisted(() => {
  const inworld = {
    speakText: vi.fn(async () => {}),
    pauseMic: vi.fn(),
    resumeMic: vi.fn(),
    startListening: vi.fn(async () => {}),
    stopListening: vi.fn(),
    disconnect: vi.fn(),
    interrupt: vi.fn(),
    getVadState: vi.fn((): string => "idle"),
    getLastSpeechDurationMs: vi.fn(() => 0),
    getPeakLevel: vi.fn(() => 0),
    didLastTtsPlayAudio: vi.fn(() => false),
  };
  const state = {
    activeAgent: "litt",
    audioLevel: 0,
    setTiming: vi.fn(),
    timing: null as unknown,
  };
  const useVoiceStore = (sel?: (s: typeof state) => unknown) =>
    sel ? sel(state) : state;
  (useVoiceStore as { getState?: () => typeof state }).getState = () => state;
  return { inworld, state, useVoiceStore };
});

vi.mock("@/features/voice/hooks/useInworldSession", () => ({
  useInworldSession: () => mocks.inworld,
}));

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

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("conversation loop — a silence gap retries instead of dead-ending", () => {
  it("one silent end while in conversation mode reopens the mic, no harsh error, conversation stays open", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(getSession().conversationMode).toBe(true);
    const firstInstanceCount = MockRecognition.instances.length;

    act(() => {
      getSession().stopVoice(); // simulates the silence timer ending recognition with nothing heard
    });
    await flush();

    expect(getSession().conversationMode).toBe(true);
    expect(getSession().errorMessage ?? "").not.toMatch(/didn't hear anything/i);
    // The mic reopened: a new recognition session was started for the retry.
    expect(MockRecognition.instances.length).toBeGreaterThan(firstInstanceCount);
    expect(getSession().voiceState).toBe("listening");
  });

  it("after repeated consecutive silence the loop ends calmly, never the harsh dead-end message", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });

    // Exceed the bounded retry count with consecutive silent endings.
    for (let i = 0; i < 4; i++) {
      act(() => {
        getSession().stopVoice();
      });
      await flush();
    }

    expect(getSession().errorMessage ?? "").not.toMatch(/didn't hear anything/i);
  });

  it("a single push-to-talk silence (no conversation mode) still shows the honest error, unchanged", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().conversationMode).toBe(false);

    act(() => {
      getSession().stopVoice();
    });
    await flush();

    expect(getSession().errorMessage).toMatch(/didn't hear anything/i);
  });
});
