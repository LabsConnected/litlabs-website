import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Mobile voice failure scenarios (Larry's Android Chrome report: tapping
 * the Studio mic failed silently), on the free browser-voice path
 * (2026-12-11). These pin the session-state contract the composer
 * renders from:
 *
 *  2. Permission denial lands in the dedicated permission_denied state
 *     carrying the exact recovery message — not the generic error state.
 *  3. Permission recovery: after a denial, the next tap (permission now
 *     granted) reaches listening on the SAME mounted session.
 *  4. A recognition failure surfaces an honest message — never silence,
 *     never a fabricated transcript.
 *  5. Repeated start/stop cycles never wedge the state machine.
 *  6. A browser without recognition lands in the unsupported state with
 *     a plain message — never a silent dead button, never cloud fallback.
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

describe("scenario 2 — permission denial is a named state with the recovery message", () => {
  it("lands in permission_denied (not generic error) with the Android Chrome recovery steps", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitError("not-allowed");
    });

    expect(getSession().voiceState).toBe("permission_denied");
    expect(getSession().errorMessage).toMatch(/Microphone permission denied/);
    expect(getSession().errorMessage).toMatch(/address bar/);
    expect(getSession().errorMessage).toMatch(/Permissions/);
    expect(getSession().errorMessage).toMatch(/reload the page/);
    expect(mocks.inworld.startListening).not.toHaveBeenCalled();
  });
});

describe("scenario 3 — permission recovery without a page reload", () => {
  it("denial then grant: the next tap on the same session reaches listening and clears the error", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitError("not-allowed");
    });
    expect(getSession().voiceState).toBe("permission_denied");

    await act(async () => {
      await getSession().startVoice();
    });

    expect(getSession().voiceState).toBe("listening");
    expect(getSession().errorMessage).toBeNull();
  });
});

describe("scenario 4 — recognition failure is honest, never silent, never fake", () => {
  it("a network failure surfaces the check-your-connection message in the error state", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitError("network");
    });

    expect(getSession().voiceState).toBe("error");
    expect(getSession().errorMessage).toMatch(/connection/i);
  });

  it("a mid-session recognition error writes nothing to the composer", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });
    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");

    act(() => {
      MockRecognition.latest().emitError("network");
    });

    expect(getSession().voiceState).toBe("error");
    expect(composer).not.toHaveBeenCalled();
  });
});

describe("scenario 5 — repeated cycles never wedge", () => {
  it("start → stop-with-no-speech → start → transcript → start: state stays live and errors don't stack", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    act(() => {
      getSession().setOnTranscriptComplete(composer);
    });

    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    act(() => {
      getSession().stopVoice();
    });
    expect(getSession().voiceState).toBe("idle");
    expect(getSession().errorMessage).toMatch(/didn't hear/i);

    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    expect(getSession().errorMessage).toBeNull();

    act(() => {
      MockRecognition.latest().emitFinal("build me a bakery site");
    });
    act(() => {
      getSession().stopVoice();
    });
    expect(composer).toHaveBeenCalledWith("build me a bakery site");
    expect(getSession().voiceState).toBe("idle");

    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    expect(getSession().errorMessage).toBeNull();
  });

  it("two failures in a row leave the latest message, and a later success still starts", async () => {
    const getSession = mountSession();

    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitError("not-allowed");
    });
    expect(getSession().voiceState).toBe("permission_denied");

    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitError("network");
    });
    expect(getSession().voiceState).toBe("error");
    expect(getSession().errorMessage).toMatch(/connection/i);

    await act(async () => {
      await getSession().startVoice();
    });
    expect(getSession().voiceState).toBe("listening");
    expect(getSession().errorMessage).toBeNull();
  });
});

describe("unsupported browser — the dedicated state is reachable", () => {
  it("no speech recognition → unsupported state with a plain message, no cloud fallback", async () => {
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    vi.stubGlobal("SpeechRecognition", undefined);
    const getSession = mountSession();

    await act(async () => {
      await getSession().startVoice();
    });

    expect(getSession().voiceState).toBe("unsupported");
    expect(getSession().errorMessage).toMatch(/isn't supported/i);
    expect(mocks.inworld.startListening).not.toHaveBeenCalled();
  });
});

describe("mic tap while a transcript waits — never a silent dead button", () => {
  it("sets a visible notice instead of swallowing the tap", async () => {
    const getSession = mountSession();
    // No setOnTranscriptComplete: dictation falls back to the
    // transcript_ready draft.
    await act(async () => {
      await getSession().startVoice();
    });
    act(() => {
      MockRecognition.latest().emitFinal("a real sentence here");
    });
    act(() => {
      getSession().stopVoice();
    });
    expect(getSession().voiceState).toBe("transcript_ready");

    await act(async () => {
      await getSession().startVoice();
    });

    expect(getSession().errorMessage).toMatch(/transcript/i);
    expect(getSession().voiceState).toBe("transcript_ready");
  });
});
