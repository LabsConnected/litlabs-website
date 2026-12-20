import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { readAutoSendEnabled } from "@/features/voice/lib/voice-prefs";
import { VOICE_GATE_CONFIG } from "@/features/voice/lib/voice-gate-config";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Voice-truth regressions, on the free browser-voice path (Larry,
 * 2026-12-11 — browser speech replaces the paid cloud transport):
 *
 *  B-01 — session, voice-prefs, and Settings must agree on the auto-send
 *         default; a stored pref always wins. Browser dictation itself
 *         always lands in the composer for review (the user sends it),
 *         regardless of the auto-send pref.
 *  B-02 — the "sending" state must exit when the turn handler settles —
 *         resolve OR reject — independent of TTS, and a rejection must
 *         surface an error.
 *  B-04 — a mid-session recognition failure must reach the voice
 *         context: the UI must not sit on "Listening" over a dead mic.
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

/** A promise that rejects but is pre-handled so vitest doesn't flag it
 *  as an unhandled rejection when the code under test ignores it. */
function handledRejection(message: string): Promise<never> {
  const p = Promise.reject(new Error(message));
  p.catch(() => {});
  return p;
}

describe("B-01 — auto-send default: session, prefs, and Settings agree", () => {
  it("defaults to the config default (ON) when nothing is stored", () => {
    const getSession = mountSession();
    expect(VOICE_GATE_CONFIG.ptt.autoSendDefault).toBe(true);
    expect(getSession().autoSendEnabled).toBe(readAutoSendEnabled());
    expect(getSession().autoSendEnabled).toBe(true);
  });

  it("a stored OFF pref wins over the config default", () => {
    localStorage.setItem("litt:voice:autoSendEnabled", "0");
    const getSession = mountSession();
    expect(getSession().autoSendEnabled).toBe(false);
    expect(getSession().autoSendEnabled).toBe(readAutoSendEnabled());
  });

  it("a stored ON pref wins", () => {
    localStorage.setItem("litt:voice:autoSendEnabled", "1");
    const getSession = mountSession();
    expect(getSession().autoSendEnabled).toBe(true);
    expect(getSession().autoSendEnabled).toBe(readAutoSendEnabled());
  });

  it("browser dictation lands in the composer for review even with auto-send ON", async () => {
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
    act(() => {
      MockRecognition.latest().emitFinal("build me a landing page");
    });
    act(() => {
      getSession().stopVoice();
    });

    expect(composer).toHaveBeenCalledWith("build me a landing page");
    expect(onTurn).not.toHaveBeenCalled();
    expect(mocks.inworld.startListening).not.toHaveBeenCalled();
  });

  it("stays connecting until recognition.onstart confirms the microphone is ready", async () => {
    let instance: { onstart?: (() => void) | null } | null = null;
    class PendingRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      onstart: (() => void) | null = null;
      start = vi.fn(() => {
        void this;
      });
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instance = this;
      }
    }
    vi.stubGlobal("webkitSpeechRecognition", PendingRecognition);

    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("connecting");
    expect(getSession().voiceInputState).toBe("connecting");

    act(() => {
      instance?.onstart?.();
    });
    expect(getSession().voiceState).toBe("listening");
    expect(getSession().voiceInputState).toBe("listening");
  });
});

describe("B-02 — the sending state always exits", () => {
  it("submitTranscript exits sending with a surfaced error when the handler rejects", async () => {
    const getSession = mountSession();
    act(() => {
      getSession().setOnTurn(() => handledRejection("network down"));
      getSession().setPendingTranscript("build me a landing page");
    });

    act(() => {
      getSession().submitTranscript();
    });
    expect(getSession().voiceState).toBe("sending");

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getSession().voiceState).toBe("idle");
    expect(getSession().errorMessage).toMatch(/couldn't be sent/i);
  });

  it("exits to idle when TTS is off (speakText early-return cannot wedge it)", async () => {
    localStorage.setItem("litt:voice:ttsEnabled", "0");
    const getSession = mountSession();
    act(() => {
      getSession().setOnTurn((text: string) =>
        Promise.resolve({ reply: `Reply to: ${text}` }).then((result) =>
          getSession().speakText(result.reply),
        ),
      );
      getSession().setPendingTranscript("build me a landing page");
    });

    act(() => {
      getSession().submitTranscript();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getSession().voiceState).toBe("idle");
  });
});

describe("B-04 — mid-session recognition failure reaches the voice context", () => {
  it("moves a listening session to a surfaced error state on recognition error", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    // Browser voice has no cloud transport to claim as connected.
    expect(getSession().voiceTransportConnected).toBe(false);

    act(() => {
      MockRecognition.latest().emitError("network");
    });

    expect(getSession().voiceState).toBe("error");
    expect(getSession().errorMessage).toMatch(/connection/i);
  });
});
