import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { MockRecognition, installMockRecognition } from "./mock-recognition";

/**
 * Approval-pause resume (voice round 2, Dec 21): a voice turn that
 * pauses for approval calls pauseConversation, which clears the
 * conversation flag — and resumeConversation used to no-op whenever
 * that flag was false, so after ANY approval pause the loop could
 * never restart when the gated run settled. Larry's retest: he
 * denied by tap, the correct denial text landed on screen, and the
 * conversation stayed dead.
 *
 * Pinned here:
 *  1. pauseConversation then resumeConversation restores the
 *     conversation (flag back on, listening status shown).
 *  2. exitConversation then resumeConversation does NOT restore —
 *     a conversation the user ended stays ended.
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

describe("voice conversation — resume after an approval pause", () => {
  it("resumeConversation restores a conversation suspended by pauseConversation", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(getSession().conversationMode).toBe(true);

    act(() => {
      getSession().pauseConversation?.("Waiting for your approval — tap Review approval in the little window.");
    });
    expect(getSession().conversationMode).toBe(false);

    await act(async () => {
      getSession().resumeConversation?.();
    });
    expect(getSession().conversationMode).toBe(true);
    expect(getSession().micStatus).toContain("listening again");
  });

  it("resumeConversation does not resurrect a conversation the user ended", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(getSession().conversationMode).toBe(true);

    act(() => {
      getSession().exitConversation?.();
    });
    expect(getSession().conversationMode).toBe(false);

    await act(async () => {
      getSession().resumeConversation?.();
    });
    expect(getSession().conversationMode).toBe(false);
  });

  it("a pause followed by an exit stays ended even if resume is called", async () => {
    const getSession = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    act(() => {
      getSession().pauseConversation?.("Waiting for your approval — tap Review approval in the little window.");
    });
    act(() => {
      getSession().exitConversation?.();
    });
    await act(async () => {
      getSession().resumeConversation?.();
    });
    expect(getSession().conversationMode).toBe(false);
    expect(MockRecognition.instances.length).toBeGreaterThan(0);
  });
});
