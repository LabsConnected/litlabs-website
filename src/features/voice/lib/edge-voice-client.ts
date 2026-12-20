import {
  loadBrowserVoices,
  resolveVoicePreset,
  voicePresetById,
  type VoicePresetId,
} from "./browser-voice";

let currentAudio: HTMLAudioElement | null = null;
let currentUrl: string | null = null;

export function stopEdgeVoice(): void {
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
  onStart?: () => void,
): Promise<void> {
  const preset = voicePresetById(presetId);
  let started = false;
  const markStarted = () => {
    if (started) return;
    started = true;
    onStart?.();
  };
  const voices = await loadBrowserVoices();
  const resolved = resolveVoicePreset(voices, presetId);
  const browserVoice = resolved.source === "browser" ? resolved.voice : null;
  if (browserVoice) {
    await new Promise<void>((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = browserVoice;
      utterance.lang = browserVoice.lang;
      utterance.pitch = preset.pitch;
      utterance.rate = preset.rate;
      utterance.onstart = () => markStarted();
      utterance.onend = () => resolve();
      utterance.onerror = (event) =>
        event.error === "canceled" || event.error === "interrupted"
          ? resolve()
          : reject(new Error(`Browser voice failed: ${event.error}`));
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    });
    return;
  }
  if (resolved.source !== "edge") {
    throw new Error(`${preset.label} voice is not available in this browser`);
  }
  const response = await fetch("/api/voice/edge-tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, preset: presetId }),
    credentials: "include",
  });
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
    audio.onplaying = () => markStarted();
    audio.onended = () => resolve();
    audio.onerror = () => reject(new Error(`${preset.label} audio playback failed`));
    audio.play().then(() => markStarted(), reject);
  });
}
