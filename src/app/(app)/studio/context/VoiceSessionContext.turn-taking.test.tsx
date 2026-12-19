import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Transcript-aware turn-taking (Larry, 2026-12-19): his spoken
 * question was cut mid-sentence — the fragment "who made the" was
 * sent as a whole message and started a job — and two spoken turns
 * each appeared TWICE in the thread. The guarantees pinned here:
 *  1. A fragment that reads unfinished is never delivered in a voice
 *     conversation: the mic reopens for the SAME turn and the
 *     continuation merges into one delivery.
 *  2. A mid-sentence pause gets the longer silence window when the
 *     words so far read unfinished.
 *  3. Both end-of-turn triggers firing still delivers exactly once.
 *  4. Larry's explicit Stop flushes whatever exists, fragment or not.
 *  5. The restart cap bounds the hold: after it, the merged words
 *     deliver as they stand.
 *  6. One-shot dictation is unchanged: words land in the composer,
 *     never held.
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

describe("voice turn-taking — fragments are not turns", () => {
  it("holds a fragment trailing off on 'and': longer silence window, then ONE merged delivery", async () => {
    vi.useFakeTimers();
    try {
      const getSession = mountSession();
      const composer = vi.fn();
      act(() => {
        getSession().setOnTranscriptComplete(composer);
      });
      await act(async () => {
        await getSession().startVoice({ conversation: true });
      });
      const first = MockRecognition.latest();

      act(() => {
        first.emitFinal("I want the header bigger and");
      });
      // The normal 2.2s silence must NOT end a turn whose words read
      // unfinished — the window extends while he thinks.
      await act(async () => {
        vi.advanceTimersByTime(2_200);
      });
      expect(first.stop).not.toHaveBeenCalled();
      expect(composer).not.toHaveBeenCalled();

      // At the extended window the recognizer stops — and the fragment
      // is STILL not delivered: the mic reopens for the same turn.
      await act(async () => {
        vi.advanceTimersByTime(1_800);
      });
      expect(first.stop).toHaveBeenCalled();
      expect(composer).not.toHaveBeenCalled();
      const second = MockRecognition.latest();
      expect(second).not.toBe(first);
      expect(getSession().transcript).toContain("bigger and");

      // The continuation merges into the same turn — one delivery.
      act(() => {
        second.emitFinal("the footer smaller too");
      });
      await act(async () => {
        vi.advanceTimersByTime(2_200);
      });
      expect(composer).toHaveBeenCalledTimes(1);
      expect(composer).toHaveBeenCalledWith(
        "I want the header bigger and the footer smaller too",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("Android shape: the engine ends mid-question — fragments merge, nothing sends early", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    const first = MockRecognition.latest();

    // Android's recognizer endpoints the session itself: onend with
    // only the front half of his question captured.
    act(() => {
      first.emitFinal("who made the");
    });
    await act(async () => {
      first.onend?.();
    });
    expect(composer).not.toHaveBeenCalled();
    const second = MockRecognition.latest();
    expect(second).not.toBe(first);

    act(() => {
      second.emitFinal("website");
    });
    await act(async () => {
      second.onend?.();
    });
    expect(composer).toHaveBeenCalledTimes(1);
    expect(composer).toHaveBeenCalledWith("who made the website");
  });

  it("both end-of-turn triggers firing still delivers exactly once", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    const recognition = MockRecognition.latest();
    act(() => {
      recognition.emitFinal("make the colors blue");
    });
    // The silence-stop catch invokes onend manually; the browser then
    // fires the real onend. Two runs, one delivery, one message.
    await act(async () => {
      recognition.onend?.();
      recognition.onend?.();
    });
    expect(composer).toHaveBeenCalledTimes(1);
    expect(composer).toHaveBeenCalledWith("make the colors blue");
  });

  it("explicit Stop flushes a fragment immediately — the hold never applies to Larry's tap", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    act(() => {
      MockRecognition.latest().emitFinal("who made the");
    });
    act(() => {
      getSession().stopVoice();
    });
    expect(composer).toHaveBeenCalledTimes(1);
    expect(composer).toHaveBeenCalledWith("who made the");
  });

  it("the restart cap bounds the hold: the fifth fragment delivers the merged words as they stand", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    const fragments = ["one and", "two and", "three and", "four and"];
    for (const fragment of fragments) {
      const recognition = MockRecognition.latest();
      act(() => {
        recognition.emitFinal(fragment);
      });
      await act(async () => {
        recognition.onend?.();
      });
      expect(composer).not.toHaveBeenCalled();
    }
    const fifth = MockRecognition.latest();
    act(() => {
      fifth.emitFinal("five and");
    });
    await act(async () => {
      fifth.onend?.();
    });
    expect(composer).toHaveBeenCalledTimes(1);
    expect(composer).toHaveBeenCalledWith(
      "one and two and three and four and five and",
    );
  });

  it("one-shot dictation is NOT held: a fragment lands in the composer as before", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitFinal("who made the");
    });
    act(() => {
      getSession().stopVoice();
    });
    expect(composer).toHaveBeenCalledTimes(1);
    expect(composer).toHaveBeenCalledWith("who made the");
  });
});
