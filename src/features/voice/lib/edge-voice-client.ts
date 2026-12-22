import {
  loadBrowserVoices,
  resolveVoicePreset,
  voicePresetById,
  type VoicePresetId,
} from "./browser-voice";

let currentAudio: HTMLAudioElement | null = null;
let currentUrl: string | null = null;
/** The in-flight Edge fetch, so a stop can abort it (audit 1.8). */
let currentFetchAbort: AbortController | null = null;
/** Settles the in-flight playback promise, so a stop does not leave
 *  speakVoicePreset awaiting an onended that a pause() swallowed. */
let settleCurrentPlay: (() => void) | null = null;

// Speech backstops (audit 1.8, death path 3): the Edge route used to
// await its fetch and its play() with no timeout at all — a stalled
// network or a play() that never settles wedged the session on
// "speaking" forever. These are hang backstops, sized well past a
// ≤220-char chunk's real duration, not playback limits.
const EDGE_FETCH_TIMEOUT_MS = 15_000;
const EDGE_PLAY_BASE_MS = 15_000;
const EDGE_PLAY_PER_CHAR_MS = 120;
const EDGE_PLAY_MAX_MS = 60_000;

function playTimeoutMs(text: string): number {
  return Math.min(
    EDGE_PLAY_MAX_MS,
    EDGE_PLAY_BASE_MS + text.length * EDGE_PLAY_PER_CHAR_MS,
  );
}

/**
 * The full time one chunk may legitimately take from the session's
 * point of view: the Edge fetch (bounded by EDGE_FETCH_TIMEOUT_MS)
 * plus the playback allowance above, plus slack for the blob/object
 * URL setup. The session's speech watchdog re-arms with this budget
 * per chunk (Dec 21 voice-cutoff lane): a single whole-reply timer
 * sized on character count alone fired during healthy multi-chunk
 * playback — each chunk's fetch latency is real elapsed time the
 * character math never counted — and cut speech off mid-reply.
 */
export function speechChunkBudgetMs(text: string): number {
  return EDGE_FETCH_TIMEOUT_MS + playTimeoutMs(text) + 2_000;
}

/**
 * Playback interruption recovery bounds (voice round 2, Dec 21). A
 * pause that is not ours gets a short grace period (a natural end
 * also fires pause — onended owns that settle), then a bounded
 * number of resume attempts; a frozen currentTime is checked on an
 * interval against the last observed progress.
 */
export const MAX_PLAYBACK_RECOVERIES = 2;
export const PLAYBACK_PAUSE_CHECK_MS = 350;
export const PLAYBACK_STALL_CHECK_MS = 1_000;
export const PLAYBACK_STALL_LIMIT_MS = 3_500;

export function stopEdgeVoice(): void {
  currentFetchAbort?.abort();
  currentFetchAbort = null;
  settleCurrentPlay?.();
  settleCurrentPlay = null;
  currentAudio?.pause();
  currentAudio = null;
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = null;
}

// ---------------------------------------------------------------------------
// Speaking analyser — the Studio voice orb's speaking feed.
//
// The edge audio element is routed through a Web Audio AnalyserNode so
// the orb's waveform follows LiTT's actual voice (Larry's orb
// integration note, 2026-12-18). Defensive by design: the context is
// only used when it is actually running — a suspended context would
// silence the element — and any failure falls back to plain element
// playback with no analyser. speechSynthesis speech has no element to
// tap, so the analyser only ever carries Edge-route audio.
// ---------------------------------------------------------------------------

let speakingContext: AudioContext | null = null;
let speakingAnalyser: AnalyserNode | null = null;
let speakingSource: MediaElementAudioSourceNode | null = null;

/** The analyser carrying LiTT's Edge-route speech, or null. */
export function getSpeakingAnalyser(): AnalyserNode | null {
  return speakingAnalyser;
}

async function routeThroughAnalyser(audio: HTMLAudioElement): Promise<boolean> {
  try {
    if (typeof window === "undefined") return false;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return false;
    if (!speakingContext) {
      speakingContext = new Ctor();
      speakingAnalyser = speakingContext.createAnalyser();
      speakingAnalyser.fftSize = 1024;
      speakingAnalyser.smoothingTimeConstant = 0.65;
      speakingAnalyser.connect(speakingContext.destination);
    }
    if (speakingContext.state !== "running") {
      await speakingContext.resume().catch(() => undefined);
    }
    if (speakingContext.state !== "running" || !speakingAnalyser) return false;
    try {
      speakingSource?.disconnect();
    } catch { /* already disconnected */ }
    speakingSource = speakingContext.createMediaElementSource(audio);
    speakingSource.connect(speakingAnalyser);
    return true;
  } catch {
    return false;
  }
}

/**
 * Speak one chunk in a named preset. Exact installed quality voices
 * use the browser; presets without one (Aria / Sonia / Natasha /
 * Andrew / Christopher / Ryan) use the free Edge neural server route.
 * There is no wrong-gender fallback: failure throws so the UI can say
 * so plainly.
 */
export async function speakVoicePreset(
  text: string,
  presetId: VoicePresetId,
): Promise<void> {
  const preset = voicePresetById(presetId);
  const voices = await loadBrowserVoices();
  const resolved = resolveVoicePreset(voices, presetId);
  const browserVoice = resolved.source === "browser" ? resolved.voice : null;
  if (browserVoice) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      // Hang backstop: if neither onend nor onerror ever fires (the
      // Android missing-onend case), cancel and treat the chunk as
      // ended so the caller's loop can finish the turn.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        window.speechSynthesis.cancel();
        resolve();
      }, playTimeoutMs(text));
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = browserVoice;
      utterance.lang = browserVoice.lang;
      utterance.pitch = preset.pitch;
      utterance.rate = preset.rate;
      utterance.onend = () => settleResolve();
      utterance.onerror = (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // "canceled"/"interrupted" = a deliberate stop or a newer
        // reply superseding this one — the chunk is over, not failed.
        if (event.error === "canceled" || event.error === "interrupted") {
          resolve();
        } else {
          reject(new Error(`Browser voice failed: ${event.error}`));
        }
      };
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    });
    return;
  }
  if (resolved.source !== "edge") {
    throw new Error(`${preset.label} voice is not available in this browser`);
  }
  const fetchAbort = new AbortController();
  currentFetchAbort = fetchAbort;
  const fetchTimer = setTimeout(() => fetchAbort.abort(), EDGE_FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch("/api/voice/edge-tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, preset: presetId }),
      credentials: "include",
      signal: fetchAbort.signal,
    });
  } finally {
    clearTimeout(fetchTimer);
    if (currentFetchAbort === fetchAbort) currentFetchAbort = null;
  }
  if (!response.ok) {
    throw new Error(`${preset.label} neural voice failed (${response.status})`);
  }
  const blob = await response.blob();
  stopEdgeVoice();
  currentUrl = URL.createObjectURL(blob);
  currentAudio = new Audio(currentUrl);
  const audio = currentAudio;
  // Route through the speaking analyser when Web Audio is live, so
  // the Studio orb dances to the real voice. Playback never depends
  // on it: a false return means the element plays directly.
  await routeThroughAnalyser(audio);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    // Android audio-focus changes (the recognizer opening, a system
    // sound) can suspend the shared AudioContext mid-playback; an
    // element routed through it then goes silent while its clock
    // keeps running — speech that "cuts out" with no error anywhere.
    // Resume the context whenever it drops out from under a playing
    // element for the life of this playback.
    const onContextStateChange = () => {
      if (speakingContext && speakingContext.state !== "running") {
        void speakingContext.resume().catch(() => undefined);
      }
    };
    speakingContext?.addEventListener?.("statechange", onContextStateChange);
    // Playback interruption recovery (voice round 2, Dec 21): Larry's
    // retest showed the media element PAUSED mid-clip at ~46% with a
    // play button in Chrome's media controls — something outside
    // this client paused the element, and nothing noticed: there was
    // no pause handler and no progress check, so the promise hung
    // until the backstop below silently ended the turn (and the
    // statechange resume above never fires for an element-level
    // pause). Watch for both shapes — an element pause and a frozen
    // currentTime — and try to resume; if resuming is refused or
    // keeps failing, REJECT so the caller posts the honest "could
    // not speak that reply" line instead of swallowing the
    // interruption as success. Deliberate stops are unaffected:
    // stopEdgeVoice() settles this promise via settleCurrentPlay
    // BEFORE it pauses the element, so the pause handler always
    // sees the promise already settled.
    let recoveries = 0;
    let startedPlaying = false;
    let lastProgressAt = Date.now();
    let lastCurrentTime = 0;
    let pauseCheckTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimer: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (pauseCheckTimer !== null) clearTimeout(pauseCheckTimer);
      if (stallTimer !== null) clearInterval(stallTimer);
      speakingContext?.removeEventListener?.("statechange", onContextStateChange);
      if (settleCurrentPlay === settleFromStop) settleCurrentPlay = null;
    };
    const settleFromStop = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    // Hang backstop: a play() that never settles, or audio that
    // never ends, resolves as "chunk over" (after stopping the
    // element) instead of wedging the caller on "speaking".
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      stopEdgeVoice();
      resolve();
    }, playTimeoutMs(text));
    settleCurrentPlay = settleFromStop;
    const attemptRecovery = () => {
      if (settled) return;
      if (recoveries >= MAX_PLAYBACK_RECOVERIES) {
        settled = true;
        cleanup();
        reject(
          new Error(`${preset.label} audio playback was interrupted and could not resume`),
        );
        return;
      }
      recoveries += 1;
      onContextStateChange();
      lastProgressAt = Date.now();
      void audio.play().catch((err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    };
    audio.onplaying = () => {
      startedPlaying = true;
      lastProgressAt = Date.now();
    };
    audio.ontimeupdate = () => {
      if (audio.currentTime !== lastCurrentTime) {
        lastCurrentTime = audio.currentTime;
        lastProgressAt = Date.now();
      }
    };
    audio.onpause = () => {
      // A natural end fires pause too — onended owns that settle.
      if (settled || audio.ended || !startedPlaying) return;
      if (pauseCheckTimer !== null) clearTimeout(pauseCheckTimer);
      pauseCheckTimer = setTimeout(() => {
        if (!settled && audio.paused && !audio.ended) attemptRecovery();
      }, PLAYBACK_PAUSE_CHECK_MS);
    };
    stallTimer = setInterval(() => {
      if (settled || audio.paused || audio.ended) return;
      if (Date.now() - lastProgressAt > PLAYBACK_STALL_LIMIT_MS) attemptRecovery();
    }, PLAYBACK_STALL_CHECK_MS);
    audio.onended = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    audio.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${preset.label} audio playback failed`));
    };
    void audio.play().catch((err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}
