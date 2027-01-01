import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";

/**
 * Spoken form of a long reply. Larry, 2026-12-31 (voice bar): speak
 * the FULL answer, then listen again. This supersedes the
 * 2026-12-21 opening-sentences-plus-sign-off form ("The rest is on
 * your screen.") — with nothing truncated, that sign-off would be
 * false, so it must NOT be spoken. Chunking handles long replies;
 * every chunk is read, including the tail.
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

  vi.stubGlobal("speechSynthesis", {
    cancel: vi.fn(),
    speak: vi.fn(),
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

const STORY = [
  "Marcus had been spinning records since he was fifteen, playing house parties and school dances in Grand Haven.",
  "Every weekend he told himself the same thing: one day his name would be up on the club flyer in bright lights.",
  "He practiced in his garage every night after his shift, headphones on, learning every transition by heart.",
  "Then one Friday the club owner finally called and offered him the opening slot he had always dreamed about.",
  "He packed his records, took a breath, and walked in ready to prove that all those years had been worth it.",
].join(" ");

describe("speakText — long replies are spoken in full, never truncated", () => {
  it("speaks the whole story, tail included, with no truncation sign-off", async () => {
    const getSession = mountSession();
    await act(async () => {
      void getSession().speakText(STORY, { userInitiated: true });
    });
    const speak = vi.mocked(window.speechSynthesis.speak);
    expect(speak).toHaveBeenCalled();

    // Drive the chunk loop: each utterance's end releases the next.
    for (let i = 0; i < 20 && i < speak.mock.calls.length; i++) {
      const utterance = speak.mock.calls[i][0] as unknown as {
        onend: (() => void) | null;
      };
      await act(async () => {
        utterance.onend?.();
      });
    }

    const spoken = speak.mock.calls
      .map((call) => (call[0] as unknown as { text: string }).text)
      .join(" ");
    // The opening is spoken…
    expect(spoken).toContain("Marcus had been spinning records");
    // …and so is the long tail — the full answer, not a summary.
    expect(spoken).toContain("club owner finally called");
    expect(spoken).toContain("packed his records");
    // Nothing was truncated, so no sign-off claiming otherwise.
    expect(spoken).not.toContain("The rest is on your screen.");
  });

  it("a short reply is spoken as-is, with no sign-off tacked on", async () => {
    const getSession = mountSession();
    await act(async () => {
      void getSession().speakText("Your site is ready.", { userInitiated: true });
    });
    const speak = vi.mocked(window.speechSynthesis.speak);
    expect(speak).toHaveBeenCalledTimes(1);
    const utterance = speak.mock.calls[0][0] as unknown as { text: string };
    expect(utterance.text).toBe("Your site is ready.");
  });
});
