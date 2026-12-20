import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Voice fix lane 2 (2026-12-20) — the audit's top two OPEN items:
 *
 *  DEFECT 1, "Mute does not mute" (audit 5.6): toggleMute used to
 *  flip a flag and a label while the recognizer kept transcribing,
 *  and its silence-stop still delivered the turn. Unmuting set a
 *  "listening" state over a dead mic. Pinned here: muting aborts
 *  the recognizer and discards its undelivered words; a result
 *  arriving while muted is dropped before any send path; unmuting
 *  restores listening only by really starting recognition, and
 *  only inside a conversation.
 *
 *  DEFECT 2, the speak/listen cycle (audit 1.8 + Larry's live
 *  report, 2026-12-20 09:28 ET: spoken replies "chop off
 *  mid-sentence and the mic cuts back in before LiTT finishes"):
 *  the loop's links were unguarded single callbacks — a routine
 *  speechSynthesis cancel landing on the PREVIOUS reply tore down
 *  the new reply's state, a missing onend wedged the session on
 *  "speaking" forever, and any speech failure ended the whole
 *  conversation. Pinned here: the mic never starts while speech is
 *  playing; speech finishes before listening resumes; stale
 *  utterance events are no-ops; a watchdog finishes a turn whose
 *  end event never arrives; speech failures surface an error but
 *  the conversation survives; End resets everything.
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

type MockUtteranceInstance = {
  text: string;
  voice: unknown;
  lang: string;
  rate: number;
  pitch: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};

let utterances: MockUtteranceInstance[] = [];

function installSpeechSynthesis(voices: Array<{ name: string; lang: string }>) {
  utterances = [];
  class MockUtterance {
    voice: unknown = null;
    lang = "";
    rate = 1;
    pitch = 1;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(public text: string) {}
  }
  vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);
  vi.stubGlobal("speechSynthesis", {
    cancel: vi.fn(),
    resume: vi.fn(),
    getVoices: vi.fn(() => voices),
    speak: vi.fn((u: MockUtteranceInstance) => {
      utterances.push(u);
      // Real browsers fire onstart when playback begins. The session now
      // stays in "connecting" until that event (truthful audio state), so
      // the mock must deliver it for these speak/listen-cycle tests.
      u.onstart?.();
    }),
  });
}

const ANDREW = [{ name: "Microsoft Andrew Online (Natural)", lang: "en-US" }];

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.state.activeAgent = "litt";
  mocks.state.timing = createInitialTimingMetrics();
  installMockRecognition();
  installSpeechSynthesis(ANDREW);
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

/** Start a conversation, speak one turn, and land in "processing". */
async function startConversationWithDeliveredTurn(
  getSession: () => VoiceSessionCtx,
  composer: ReturnType<typeof vi.fn>,
) {
  act(() => {
    getSession().setOnTranscriptComplete(composer);
  });
  await act(async () => {
    await getSession().startVoice({ conversation: true });
  });
  act(() => {
    MockRecognition.latest().emitFinal("make the header blue");
  });
  act(() => {
    getSession().stopVoice();
  });
  expect(composer).toHaveBeenCalledWith("make the header blue");
  expect(getSession().voiceState).toBe("processing");
}

describe("mute — the microphone really turns off (audit 5.6)", () => {
  it("muting aborts the recognizer and drops its words — nothing is delivered or sent", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    const onTurn = vi.fn(async () => {});
    act(() => {
      getSession().setOnTranscriptComplete(composer);
      getSession().setOnTurn(onTurn);
    });
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    const recognition = MockRecognition.latest();
    act(() => {
      recognition.emitFinal("words before mute");
    });
    expect(getSession().transcript).toContain("words before mute");

    act(() => {
      getSession().toggleMute();
    });
    expect(recognition.abort).toHaveBeenCalled();
    expect(getSession().isMuted).toBe(true);
    expect(getSession().voiceState).toBe("muted");
    // The undelivered words are gone, not held for a later send.
    expect(getSession().transcript).toBe("");

    // A result already in flight when the abort landed is dropped
    // by the muted guard — it cannot accumulate or deliver.
    act(() => {
      recognition.emitFinal("words after mute");
    });
    expect(getSession().transcript).toBe("");
    // A late onend changes nothing either.
    act(() => {
      recognition.onend?.();
    });
    expect(composer).not.toHaveBeenCalled();
    expect(onTurn).not.toHaveBeenCalled();
    expect(getSession().voiceState).toBe("muted");
  });

  it("unmuting inside a conversation really restarts recognition", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    const first = MockRecognition.latest();
    act(() => {
      getSession().toggleMute();
    });
    expect(getSession().voiceState).toBe("muted");

    act(() => {
      getSession().toggleMute();
    });
    expect(getSession().isMuted).toBe(false);
    const second = MockRecognition.latest();
    expect(second).not.toBe(first);
    expect(second.start).toHaveBeenCalled();
    expect(getSession().voiceState).toBe("listening");
  });

  it("unmuting after one-shot dictation returns to truthful idle — no fabricated listening", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice();
    });
    expect(MockRecognition.instances).toHaveLength(1);
    act(() => {
      getSession().toggleMute();
    });
    expect(getSession().voiceState).toBe("muted");

    act(() => {
      getSession().toggleMute();
    });
    // The old code set voiceState "listening" here over a dead mic
    // (and ran the recording timer against it). The capture ended
    // at mute; unmute fabricates nothing and starts nothing.
    expect(getSession().voiceState).toBe("idle");
    expect(getSession().isMuted).toBe(false);
    expect(MockRecognition.instances).toHaveLength(1);
  });

  it("muted while a reply speaks: speech ending does not reopen the mic", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("Blue it is.", { voiceTurn: true });
    });
    expect(getSession().voiceState).toBe("assistant_speaking");
    expect(utterances).toHaveLength(1);

    act(() => {
      getSession().toggleMute();
    });
    expect(getSession().isMuted).toBe(true);
    // Mute is about the mic: it does not clobber the speaking state.
    expect(getSession().voiceState).toBe("assistant_speaking");

    await act(async () => {
      utterances[0].onend?.();
    });
    expect(getSession().voiceState).toBe("idle");
    expect(getSession().micStatus).toMatch(/Muted/);
    // No new recognizer: the loop stayed closed while muted.
    expect(MockRecognition.instances).toHaveLength(instanceCount);

    // Unmute reopens it for real.
    act(() => {
      getSession().toggleMute();
    });
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
    expect(getSession().voiceState).toBe("listening");
  });
});

describe("speak/listen cycle — speech finishes before the mic reopens (audit 1.8)", () => {
  it("the mic cannot start while speech is playing; it reopens only after the reply ends", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("Working on it now.", { voiceTurn: true });
    });
    expect(getSession().voiceState).toBe("assistant_speaking");

    // A mic start requested mid-reply is refused — the recognizer
    // never opens over LiTT's own voice.
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(MockRecognition.instances).toHaveLength(instanceCount);
    expect(getSession().voiceState).toBe("assistant_speaking");

    // The reply's natural end is what reopens the mic.
    await act(async () => {
      utterances[0].onend?.();
    });
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
    expect(getSession().voiceState).toBe("listening");
  });

  it("a routine cancel landing on the PREVIOUS reply cannot kill the new reply's loop", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("First reply.", { voiceTurn: true });
    });
    expect(utterances).toHaveLength(1);
    // A second reply supersedes the first (its speakText opens with
    // speechSynthesis.cancel(), like production).
    await act(async () => {
      void getSession().speakText("Second reply.", { voiceTurn: true });
    });
    expect(utterances).toHaveLength(2);
    expect(getSession().voiceState).toBe("assistant_speaking");

    // Chrome now delivers the first reply's canceled error — the
    // cross-turn race from the audit. It must be a no-op.
    await act(async () => {
      utterances[0].onerror?.({ error: "canceled" });
    });
    await act(async () => {
      utterances[0].onend?.();
    });
    expect(getSession().voiceState).toBe("assistant_speaking");
    expect(getSession().conversationMode).toBe(true);
    expect(getSession().errorMessage).toBeNull();

    // The current reply ends naturally and the loop reopens.
    await act(async () => {
      utterances[1].onend?.();
    });
    expect(getSession().voiceState).toBe("listening");
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
  });

  it("watchdog: when the end event never arrives, the turn still finishes and the mic reopens", async () => {
    vi.useFakeTimers();
    try {
      const getSession = mountSession();
      const composer = vi.fn();
      await startConversationWithDeliveredTurn(getSession, composer);
      const instanceCount = MockRecognition.instances.length;

      await act(async () => {
        void getSession().speakText("Short reply.", { voiceTurn: true });
      });
      expect(getSession().voiceState).toBe("assistant_speaking");
      expect(utterances).toHaveLength(1);
      // The Android failure: the utterance's onend NEVER fires.
      await act(async () => {
        vi.advanceTimersByTime(14_000);
      });
      expect(vi.mocked(window.speechSynthesis.cancel)).toHaveBeenCalled();
      expect(getSession().voiceState).toBe("listening");
      expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
      expect(getSession().conversationMode).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a speech failure surfaces an error but no longer ends the conversation", async () => {
    // No installed Andrew voice → the preset takes the Edge route;
    // the fetch fails outright (the old code ended the whole
    // conversation on exactly this).
    installSpeechSynthesis([]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const getSession = mountSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      await getSession().speakText("Blue it is.", { voiceTurn: true });
    });
    expect(getSession().errorMessage).toMatch(/could not speak that reply/i);
    expect(getSession().conversationMode).toBe(true);
    // The mic reopened — Larry can keep talking.
    expect(getSession().voiceState).toBe("listening");
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
  });

  it("End during speech resets everything, and the reply's late end event changes nothing", async () => {
    const getSession = mountSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("A longer reply.", { voiceTurn: true });
    });
    expect(getSession().voiceState).toBe("assistant_speaking");

    // Mute is also live when End lands — it must not leak into the
    // next conversation (the old End never touched it).
    act(() => {
      getSession().toggleMute();
    });
    expect(getSession().isMuted).toBe(true);

    act(() => {
      getSession().exitConversation?.();
    });
    expect(getSession().voiceState).toBe("idle");
    expect(getSession().conversationMode).toBe(false);
    expect(getSession().errorMessage).toBeNull();
    expect(getSession().isMuted).toBe(false);

    await act(async () => {
      utterances[0].onend?.();
    });
    expect(getSession().voiceState).toBe("idle");
    expect(MockRecognition.instances).toHaveLength(instanceCount);
  });

  it("a recognizer that never fires onend after Stop still delivers its words (end backstop)", async () => {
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
      const recognition = MockRecognition.latest();
      act(() => {
        recognition.emitFinal("land these words");
      });
      // This recognizer's stop() succeeds but its onend never comes.
      recognition.stop = vi.fn(() => {});
      act(() => {
        getSession().stopVoice();
      });
      expect(composer).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(composer).toHaveBeenCalledWith("land these words");
      expect(getSession().voiceState).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("raw browser-voice path — canceled is an ending, not a failure", () => {
  function mountRawPickSession() {
    // Spark still uses the raw browser-voice path; LiTT uses the Settings
    // preset (preset authoritative, 2026-12-20). Stored raw pick remains.
    mocks.state.activeAgent = "spark";
    localStorage.setItem("litt:voice:voiceName", "Some Raw Voice");
    return mountSession();
  }

  it("a canceled utterance ends the turn quietly — no error, conversation alive, mic reopens", async () => {
    const getSession = mountRawPickSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("Raw path reply.", { voiceTurn: true });
    });
    expect(utterances).toHaveLength(1);
    await act(async () => {
      utterances[0].onerror?.({ error: "canceled" });
    });
    expect(getSession().errorMessage).toBeNull();
    expect(getSession().conversationMode).toBe(true);
    expect(getSession().voiceState).toBe("listening");
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
  });

  it("a real speech error still reopens the mic instead of ending the conversation", async () => {
    const getSession = mountRawPickSession();
    const composer = vi.fn();
    await startConversationWithDeliveredTurn(getSession, composer);
    const instanceCount = MockRecognition.instances.length;

    await act(async () => {
      void getSession().speakText("Raw path reply.", { voiceTurn: true });
    });
    await act(async () => {
      utterances[0].onerror?.({ error: "synthesis-failed" });
    });
    expect(getSession().errorMessage).toMatch(/could not speak that reply aloud/i);
    expect(getSession().conversationMode).toBe(true);
    expect(getSession().voiceState).toBe("listening");
    expect(MockRecognition.instances.length).toBeGreaterThan(instanceCount);
  });
});
