import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Playback interruption recovery (voice round 2, Dec 21). Larry's
 * retest showed the Edge media element PAUSED mid-clip (~46%) with
 * a play button in Chrome's media controls: something outside the
 * client paused it and nothing noticed — no pause handler, no
 * progress check — so the play promise hung until a backstop
 * silently ended the turn. Pinned here:
 *  1. An external pause triggers a resume attempt; the clip then
 *     finishes and the promise resolves.
 *  2. Pauses that keep recurring exhaust the bounded recoveries and
 *     REJECT, so the caller can say honestly that speech failed.
 *  3. A frozen currentTime (element "playing" but its clock stuck,
 *     the routed-AudioContext freeze shape) triggers a resume too.
 *  4. A deliberate stopEdgeVoice() settles quietly — resolved, no
 *     recovery attempt, no rejection.
 */

vi.mock("./browser-voice", () => ({
  loadBrowserVoices: async () => [],
  resolveVoicePreset: () => ({ source: "edge" }),
  voicePresetById: (id: string) => ({ id, label: "Natasha", pitch: 1, rate: 1 }),
}));

class FakeAudio {
  static instances: FakeAudio[] = [];
  src: string;
  currentTime = 0;
  duration = 100;
  paused = true;
  ended = false;
  playCalls = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  onpause: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  constructor(src: string) {
    this.src = src;
    FakeAudio.instances.push(this);
  }
  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    queueMicrotask(() => {
      if (!this.paused) this.onplaying?.();
    });
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
    this.onpause?.();
  }
  /** Something outside the client paused the element mid-clip. */
  externalPause(): void {
    this.paused = true;
    this.onpause?.();
  }
  /** The clip reaches its natural end. */
  finish(): void {
    this.ended = true;
    this.paused = true;
    this.onended?.();
  }
}

import { speakVoicePreset, stopEdgeVoice, MAX_PLAYBACK_RECOVERIES } from "./edge-voice-client";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startSpeech(text = "Here is the reply.") {
  const promise = speakVoicePreset(text, "natasha" as never);
  // Let the mocked fetch + object URL + element creation land.
  for (let i = 0; i < 20 && FakeAudio.instances.length === 0; i++) {
    await Promise.resolve();
  }
  const audio = FakeAudio.instances[FakeAudio.instances.length - 1];
  expect(audio).toBeTruthy();
  return { promise, audio };
}

beforeEach(() => {
  FakeAudio.instances = [];
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => new Blob(["audio-bytes"]),
    })),
  );
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(
    () => "blob:fake-url",
  );
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
});

afterEach(() => {
  stopEdgeVoice();
  vi.unstubAllGlobals();
});

describe("Edge playback interruption recovery", () => {
  it("an external pause resumes playback and the clip completes", async () => {
    const { promise, audio } = await startSpeech();
    await tick(10);
    expect(audio.playCalls).toBe(1);

    audio.externalPause();
    // Past the pause-check grace period, a resume was attempted.
    await tick(600);
    expect(audio.playCalls).toBe(2);
    expect(audio.paused).toBe(false);

    audio.finish();
    await expect(promise).resolves.toBeUndefined();
  });

  it("pauses that keep recurring reject after the bounded recoveries", async () => {
    const { promise, audio } = await startSpeech();
    await tick(10);
    const rejection = expect(promise).rejects.toThrow(/interrupted/);

    for (let i = 0; i <= MAX_PLAYBACK_RECOVERIES; i++) {
      audio.externalPause();
      await tick(600);
    }
    await rejection;
    // Initial play + exactly MAX_PLAYBACK_RECOVERIES resume attempts.
    expect(audio.playCalls).toBe(1 + MAX_PLAYBACK_RECOVERIES);
  });

  it("a deliberate stop settles quietly — no recovery, no rejection", async () => {
    const { promise, audio } = await startSpeech();
    await tick(10);
    stopEdgeVoice();
    await expect(promise).resolves.toBeUndefined();
    await tick(600);
    expect(audio.playCalls).toBe(1);
  });

  it("a frozen currentTime triggers a resume attempt", async () => {
    vi.useFakeTimers();
    try {
      const { promise, audio } = await startSpeech();
      // Flush the play() microtask so playback has "started".
      await vi.advanceTimersByTimeAsync(0);
      expect(audio.playCalls).toBe(1);
      // The element claims to be playing but its clock never moves:
      // past the stall limit, a resume is attempted.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(audio.playCalls).toBe(2);
      audio.finish();
      await expect(promise).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
