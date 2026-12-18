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

/**
 * Speak one chunk in a named preset. Woman and exact installed quality
 * voices use the browser; Aria/Jenny/Guy/Sonia/Natasha without an exact
 * installed voice use the free Edge neural server route. There is no
 * wrong-gender fallback: failure throws so the UI can say so plainly.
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
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = browserVoice;
      utterance.lang = browserVoice.lang;
      utterance.pitch = preset.pitch;
      utterance.rate = preset.rate;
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
  await new Promise<void>((resolve, reject) => {
    if (!currentAudio) return resolve();
    currentAudio.onended = () => resolve();
    currentAudio.onerror = () => reject(new Error(`${preset.label} audio playback failed`));
    void currentAudio.play().catch(reject);
  });
}
