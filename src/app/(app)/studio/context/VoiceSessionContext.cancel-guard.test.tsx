import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React from "react";
import { createInitialTimingMetrics } from "@/features/voice/types";
import { installMockRecognition } from "./mock-recognition";

/**
 * Voice cancel guard mirror (voice round 3, Dec 22): the conversation
 * hook's cancel guard reads its voice-liveness from the module mirror
 * in lib/voice-cancel-guard, and VoiceSessionContext.setConversation
 * is the single writer. Pinned here:
 *  1. Starting a voice conversation marks the session live.
 *  2. An approval pause keeps it live (the session is suspended, not
 *     ended — the paused run still needs the guard's protection).
 *  3. Resuming keeps it live; exiting ends it.
 *  4. Unmounting the provider clears it, so a stale live flag can
 *     never outlive the session.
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
import {
  isVoiceSessionLiveForCancelGuard,
  resetVoiceCancelGuardForTests,
} from "../lib/voice-cancel-guard";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetVoiceCancelGuardForTests();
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
  resetVoiceCancelGuardForTests();
  vi.unstubAllGlobals();
});

function mountSession() {
  let session: VoiceSessionCtx | null = null;
  function Probe() {
    session = useVoiceSession();
    return null;
  }
  const view = render(
    <VoiceSessionProvider>
      <Probe />
    </VoiceSessionProvider>,
  );
  return { getSession: () => session!, unmount: view.unmount };
}

describe("voice cancel guard — liveness mirror", () => {
  it("tracks start, approval pause, resume, and exit", async () => {
    const { getSession } = mountSession();
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);

    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(getSession().conversationMode).toBe(true);
    expect(isVoiceSessionLiveForCancelGuard()).toBe(true);

    act(() => {
      getSession().pauseConversation?.("Waiting for your approval");
    });
    expect(getSession().conversationMode).toBe(false);
    // Suspended, not ended: the guard still treats the session as live.
    expect(isVoiceSessionLiveForCancelGuard()).toBe(true);

    await act(async () => {
      getSession().resumeConversation?.();
    });
    expect(isVoiceSessionLiveForCancelGuard()).toBe(true);

    act(() => {
      getSession().exitConversation?.();
    });
    expect(getSession().conversationMode).toBe(false);
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);
  });

  it("unmounting the provider clears the mirror", async () => {
    const { getSession, unmount } = mountSession();
    await act(async () => {
      await getSession().startVoice({ conversation: true });
    });
    expect(isVoiceSessionLiveForCancelGuard()).toBe(true);
    unmount();
    expect(isVoiceSessionLiveForCancelGuard()).toBe(false);
  });
});
