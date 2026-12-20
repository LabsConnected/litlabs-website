import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Browser dictation delivery guarantees (Larry, 2026-12-11 — free browser
 * voice replaces the paid cloud path):
 *  1. Finalized words reach the composer callback exactly once; the
 *     composer then auto-sends or holds them for review by preference.
 *  2. Interim words show live while speaking.
 *  3. A stop that captured no speech tells the user nothing was heard
 *     instead of silently returning to idle (the 2026-11-10 report:
 *     "I say something, I hit Stop, nothing happens").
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

describe("browser dictation delivery — words land in the composer", () => {
  it("delivers the final transcript to the composer callback on Stop", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    const onTurn = vi.fn(async () => {});
    act(() => {
      getSession().setOnTranscriptComplete(composer);
      getSession().setOnTurn(onTurn);
    });
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    // The paid cloud transport is never touched.
    expect(mocks.inworld.startListening).not.toHaveBeenCalled();

    act(() => {
      MockRecognition.latest().emitFinal("build me a landing page");
    });
    act(() => {
      getSession().stopVoice();
    });

    expect(composer).toHaveBeenCalledWith("build me a landing page");
    expect(onTurn).not.toHaveBeenCalled();
    expect(getSession().voiceState).toBe("idle");
  });

  it("silence after speech stops recognition by itself and delivers the words", async () => {
    vi.useFakeTimers();
    try {
      const getSession = mountSession();
      const composer = vi.fn();
      act(() => {
        getSession().setOnTranscriptComplete(composer);
      });
      await act(async () => {
        await getSession().startVoice();
      });
      act(() => {
        MockRecognition.latest().emitFinal("can you hear me finally");
      });
      expect(composer).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(2_200);
      });
      expect(MockRecognition.latest().stop).toHaveBeenCalled();
      expect(composer).toHaveBeenCalledWith("can you hear me finally");
      expect(getSession().voiceState).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows interim words live while speaking", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });

    act(() => {
      MockRecognition.latest().emitInterim("build me a");
    });

    expect(getSession().transcript).toContain("build me a");
    expect(getSession().voiceState).toBe("user_speaking");
  });

  it("tells the user when a stop captured no speech at all", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");

    act(() => {
      getSession().stopVoice();
    });

    expect(getSession().voiceState).toBe("idle");
    expect(getSession().errorMessage).toMatch(/didn't hear/i);
  });

  it("cancel discards the dictation silently — nothing reaches the composer", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitFinal("never mind this");
    });
    act(() => {
      getSession().cancelRecording();
    });

    expect(composer).not.toHaveBeenCalled();
    expect(getSession().voiceState).toBe("idle");
    expect(getSession().errorMessage).toBeNull();
  });
});

describe("conversation loop — talk, silence sends, LiTT speaks, mic reopens", () => {
  it("runs two consecutive turns without another mic tap", async () => {
    vi.useFakeTimers();
    const utterances: Array<{ text: string; onstart: (() => void) | null; onend: (() => void) | null }> = [];
    class MockUtterance {
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      voice: unknown = null;
      lang = "";
      rate = 1;
      pitch = 1;
      constructor(public text: string) {}
    }
    vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      resume: vi.fn(),
      // Larry, 2026-12-18: LiTT's default preset is Andrew — an
      // installed Andrew voice is what takes the browser path now
      // (previously the Woman default spoke through any voice).
      getVoices: () => [
        { name: "Microsoft Andrew Online (Natural)", lang: "en-US" },
      ],
      speak: vi.fn((u: MockUtterance) => {
        u.onstart?.();
        utterances.push(u);
      }),
    });
    try {
      const getSession = mountSession();
      const composer = vi.fn();
      act(() => {
        getSession().setOnTranscriptComplete(composer);
      });
      await act(async () => {
        await getSession().startVoice({ conversation: true });
      });
      expect(getSession().conversationMode).toBe(true);
      expect(getSession().micStatus).toMatch(/Talk now/);

      // Turn 1: interim-only (the Android shape) still delivers.
      act(() => {
        MockRecognition.latest().emitInterim("make the colors blue");
      });
      expect(getSession().micStatus).toMatch(/Hearing you/);
      await act(async () => {
        vi.advanceTimersByTime(2_200);
      });
      expect(composer).toHaveBeenCalledWith("make the colors blue");
      expect(getSession().voiceState).toBe("processing");
      expect(getSession().micStatus).toMatch(/working on it/);

      // speakText now resolves when speech ENDS (the preset route is
      // awaited), so start it and flush: the utterance is in flight,
      // and the test fires its onend below — the old Woman-default
      // path queued synchronously and resolved immediately.
      await act(async () => {
        void getSession().speakText("Blue it is.", { voiceTurn: true });
      });
      expect(getSession().voiceState).toBe("assistant_speaking");
      expect(utterances).toHaveLength(1);
      const firstRecognition = MockRecognition.latest();
      await act(async () => {
        utterances[0].onend?.();
      });
      // Mic reopened by itself for turn 2.
      expect(MockRecognition.latest()).not.toBe(firstRecognition);
      expect(getSession().voiceState).toBe("listening");
      expect(getSession().conversationMode).toBe(true);

      act(() => {
        MockRecognition.latest().emitFinal("now add a booking button");
      });
      await act(async () => {
        vi.advanceTimersByTime(2_200);
      });
      expect(composer).toHaveBeenCalledWith("now add a booking button");
      await act(async () => {
        void getSession().speakText("Added.", { voiceTurn: true });
      });
      await act(async () => {
        utterances[1].onend?.();
      });
      expect(getSession().voiceState).toBe("listening");

      act(() => {
        getSession().exitConversation?.();
      });
      expect(getSession().conversationMode).toBe(false);
      expect(getSession().voiceState).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an audio-capture error shows plainly and exits the loop", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    act(() => {
      MockRecognition.latest().emitError("audio-capture");
    });
    expect(getSession().voiceState).toBe("error");
    expect(getSession().conversationMode).toBe(false);
    expect(getSession().errorMessage).toMatch(/could not capture sound/i);
    expect(getSession().micStatus).toMatch(/could not capture sound/i);
  });
});
