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
    // Real browsers fire utterance.onstart when playback begins.
    speak: vi.fn((utterance: unknown) => {
      (utterance as { onstart?: () => void }).onstart?.();
    }),
    // Larry, 2026-12-18: LiTT's default preset is Andrew (the Woman
    // default is removed). An installed Andrew voice is what resolves
    // the preset in-browser; with no matching voice the preset route
    // would take the free Edge route instead.
    getVoices: vi.fn(() => [
      { name: "Microsoft Andrew Online (Natural)", lang: "en-US" },
    ]),
  });
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      text: string;
      voice: unknown = null;
      lang = "";
      rate = 1;
      pitch = 1;
      onstart: (() => void) | null = null;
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
  it("does NOT speak by default — spoken replies default OFF when the pref was never set (walk2 D4)", async () => {
    // Larry's 2026-12-19 walk verdict supersedes the 2026-12-13
    // default-on: a typed turn with no stored preference stays
    // silent. (The voice-turn carve-out and the explicit speak
    // button keep their own paths — see the tests below.)
    const fetchMock = vi.fn(async () => {
      throw new Error("no network voice calls allowed");
    });
    vi.stubGlobal("fetch", fetchMock);

    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);
    await act(async () => {
      void getSession().speakText("Hello there");
    });

    expect(vi.mocked(window.speechSynthesis.speak)).not.toHaveBeenCalled();
    expect(mocks.inworld.speakText).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the explicit speak button speaks even with the pref off — and writes nothing (walk2 D4)", async () => {
    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);
    await act(async () => {
      void getSession().speakText("Read this one aloud", { userInitiated: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBeNull();

    // Also with an explicit stored "0": the deliberate tap wins for
    // that one message.
    localStorage.setItem("litt:voice:ttsEnabled", "0");
    const getSession2 = mountSession();
    await act(async () => {
      void getSession2().speakText("And this one", { userInitiated: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBe("0");
  });

  it("voice-in speaks back when the pref was never set — and writes NOTHING to the pref (2026-12-19)", async () => {
    // A voice turn used to flip the spoken-replies preference ON and
    // persist it, so every later TYPED reply was read aloud too. The
    // preference now changes only through the toggle / Settings.
    const getSession = mountSession();
    expect(getSession().ttsEnabled).toBe(false);
    await act(async () => {
      void getSession().speakText("Hey Larry, I hear you.", { voiceTurn: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBeNull();
  });

  it("voice-in does not re-enable spoken replies after the user turned them off and back on in a later session", async () => {
    // Session 1: user turns spoken replies off — persisted "0".
    localStorage.setItem("litt:voice:ttsEnabled", "0");
    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Hey Larry.", { voiceTurn: true });
    });
    expect(vi.mocked(window.speechSynthesis.speak)).not.toHaveBeenCalled();
    expect(localStorage.getItem("litt:voice:ttsEnabled")).toBe("0");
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
      void getSession().speakText("Hello there");
    });

    expect(mocks.inworld.speakText).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(window.speechSynthesis.speak)).toHaveBeenCalledTimes(1);
    const utterance = vi.mocked(window.speechSynthesis.speak).mock
      .calls[0][0] as unknown as { text: string };
    expect(utterance.text).toContain("Hello there");
    expect(getSession().voiceOutputState).toBe("speaking");
  });

  it("does not announce speaking until playback onstart fires (2026-12-20)", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "1");
    const utterances: Array<{ onstart?: (() => void) | null; onend?: (() => void) | null }> = [];
    vi.mocked(window.speechSynthesis.speak).mockImplementation((u: SpeechSynthesisUtterance) => {
      utterances.push(u as unknown as { onstart?: (() => void) | null; onend?: (() => void) | null });
    });

    const getSession = mountSession();
    await act(async () => {
      void getSession().speakText("Hello there");
    });
    expect(getSession().voiceOutputState).toBe("connecting");
    expect(getSession().voiceState).not.toBe("assistant_speaking");
    expect(utterances).toHaveLength(1);

    act(() => {
      utterances[0].onstart?.();
    });
    expect(getSession().voiceOutputState).toBe("speaking");
    expect(getSession().voiceState).toBe("assistant_speaking");

    await act(async () => {
      utterances[0].onend?.();
      await Promise.resolve();
    });
    expect(getSession().voiceOutputState).toBe("idle");
  });

  it("a stale raw browser-voice pick cannot override the Andrew preset (Andrew -> Natasha)", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "1");
    localStorage.setItem("litt:voice:voiceName", "Microsoft Natasha Online (Natural)");
    vi.mocked(window.speechSynthesis.getVoices).mockReturnValue([
      { name: "Microsoft Natasha Online (Natural)", lang: "en-US" },
      { name: "Google US English", lang: "en-US" },
    ] as SpeechSynthesisVoice[]);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      throw new Error("offline");
    });
    vi.stubGlobal("fetch", fetchMock);

    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Hello there");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/voice/edge-tts",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      preset?: string;
    };
    expect(body.preset).toBe("andrew");
    expect(vi.mocked(window.speechSynthesis.speak)).not.toHaveBeenCalled();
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
      void getSession().speakText("Hello there");
    });
    expect(getSession().voiceOutputState).toBe("speaking");

    act(() => {
      getSession().stopSpeaking();
    });
    expect(vi.mocked(window.speechSynthesis.cancel)).toHaveBeenCalled();
    expect(getSession().voiceOutputState).toBe("idle");
  });
});

describe("speakText — browser with no speechSynthesis (in-app WebView)", () => {
  beforeEach(() => {
    // Simulate a Facebook / Instagram in-app browser: no speech voice
    // at all. The shared beforeEach stubbed both globals; remove them
    // so isBrowserVoiceOutputSupported() sees the real absence.
    delete (window as { speechSynthesis?: unknown }).speechSynthesis;
    delete (window as { SpeechSynthesisUtterance?: unknown })
      .SpeechSynthesisUtterance;
    expect(
      "speechSynthesis" in window &&
        typeof window.SpeechSynthesisUtterance === "function",
    ).toBe(false);
  });

  it("a voice turn completes as text: plain note, no error state", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Your site is ready.", { voiceTurn: true });
    });
    const session = getSession();
    expect(session.errorMessage).toBeNull();
    expect(session.micStatus).toContain("aren't available in this browser");
    expect(session.micStatus).toContain("try Chrome or the LiTT app");
    expect(session.voiceState).toBe("idle");
    expect(session.voiceOutputState).toBe("idle");
  });

  it("a typed turn with spoken replies on gets the same plain note", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "1");
    const getSession = mountSession();
    await act(async () => {
      await getSession().speakText("Hello there");
    });
    expect(getSession().errorMessage).toBeNull();
    expect(getSession().micStatus).toContain("aren't available in this browser");
    expect(getSession().voiceState).toBe("idle");
  });
});
