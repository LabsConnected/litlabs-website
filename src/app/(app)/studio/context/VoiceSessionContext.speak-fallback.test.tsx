import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";

/**
 * Browser-voice contract (Larry, 2026-12-11): Studio chat voice is free
 * browser speech. speakText must use speechSynthesis directly — never
 * the Inworld transport, never /api/voice/tts, never a health probe —
 * and spoken replies default OFF so nothing talks uninvited.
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
    didLastTtsPlayAudio: vi.fn(() => false),
    getVadState: vi.fn(() => "idle"),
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

  vi.stubGlobal("speechSynthesis", {
    cancel: vi.fn(),
    speak: vi.fn(),
    getVoices: vi.fn(() => []),
  });
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      text: string;
      voice: unknown = null;
      lang = "";
      rate = 1;
      pitch = 1;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    },
  );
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

describe("speakText — free browser speech, no cloud path", () => {
  it("does not speak by default (spoken replies default OFF)", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("no network voice calls allowed");
    });
    vi.stubGlobal("fetch", fetchMock);

    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);
    await act(async () => {
      await getSession().speakText("Hello there");
    });

    expect(vi.mocked(window.speechSynthesis.speak)).not.toHaveBeenCalled();
    expect(mocks.inworld.speakText).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("voice-in speaks back when the pref was never set, and persists ON", async () => {
    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);
    await act(async () => {
      await getSession().speakText("Hey Larry, I hear you.", { voiceTurn: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(1);
    expect(getSession().ttsEnabled).toBe(true);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBe("1");
  });

  it("voice-in stays silent when spoken replies were explicitly turned off", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "0");
    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Hey Larry.", { voiceTurn: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).not.toHaveBeenCalled();
    expect(getSession().ttsEnabled).toBe(false);
  });

  it("speaks via speechSynthesis when enabled — no Inworld, no /api/voice fetch", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "1");
    const fetchMock = vi.fn(async () => {
      throw new Error("no network voice calls allowed");
    });
    vi.stubGlobal("fetch", fetchMock);

    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(true);
    await act(async () => {
      await getSession().speakText("Hello there");
    });

    expect(mocks.inworld.speakText).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(1);
    const utterance = vi.mocked(window.speechSynthesis.speak).mock
      .calls[0][0] as unknown as { text: string };
    expect(utterance.text).toContain("Hello there");
    expect(getSession().voiceOutputState).toBe("speaking");
  });

  it("toggleTts persists the choice in the shared pref key", async () => {
    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);

    act(() => {
      getSession().toggleTts();
    });
    expect(getSession().ttsEnabled).toBe(true);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBe("1");

    act(() => {
      getSession().toggleTts();
    });
    expect(getSession().ttsEnabled).toBe(false);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBe("0");
  });

  it("stopSpeaking cancels browser speech immediately", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "1");
    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Hello there");
    });
    expect(getSession().voiceOutputState).toBe("speaking");

    act(() => {
      getSession().stopSpeaking();
    });
    expect(vi.mocked(window.speechSynthesis.cancel)).toHaveBeenCalled();
    expect(getSession().voiceOutputState).toBe("idle");
  });
});
