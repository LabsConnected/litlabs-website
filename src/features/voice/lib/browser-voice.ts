/**
 * browser-voice.ts — free, built-in browser speech for Studio chat.
 *
 * Larry's ruling (2026-12-11): Studio chat voice must not ride the paid
 * cloud path (Inworld STT/TTS over the voice-server proxy, OpenAI TTS
 * fallback, gpt-4o-mini spoken summaries — all billed per minute, plus
 * always-on voice servers). The browser already ships both halves:
 *
 *   - Input:  Web Speech API recognition (SpeechRecognition /
 *             webkitSpeechRecognition) — Chrome/Edge/Safari.
 *   - Output: speechSynthesis — every modern browser.
 *
 * $0, no servers, no API keys. The cloud voice infrastructure is left
 * untouched; Studio chat simply no longer uses it. Browsers without
 * recognition (Firefox) get a plain unsupported message at the composer
 * instead of a silent dead mic or a surprise cloud bill.
 *
 * No React dependencies — everything here is testable in jsdom.
 */

// ---------------------------------------------------------------------------
// Minimal Web Speech API typings (not in the standard TS DOM lib).
// ---------------------------------------------------------------------------

export interface BrowserRecognitionAlternative {
  transcript: string;
  confidence: number;
}

export interface BrowserRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: BrowserRecognitionAlternative;
}

export interface BrowserRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: BrowserRecognitionResult;
  };
}

export interface BrowserRecognitionErrorEvent {
  error: string;
  message?: string;
}

export interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((event: BrowserRecognitionEvent) => void) | null;
  onerror: ((event: BrowserRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  onaudiostart?: (() => void) | null;
  onsoundstart?: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

interface SpeechRecognitionWindow {
  SpeechRecognition?: BrowserSpeechRecognitionCtor;
  webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
}

/** The recognition constructor for this browser, or null when unsupported. */
export function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as SpeechRecognitionWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** True when the browser can turn speech into text for free. */
export function isBrowserVoiceInputSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

/** True when the browser can speak replies aloud for free. */
export function isBrowserVoiceOutputSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.SpeechSynthesisUtterance === "function"
  );
}

/** True when either half of browser voice is available. */
export function isBrowserVoiceSupported(): boolean {
  return isBrowserVoiceInputSupported() || isBrowserVoiceOutputSupported();
}

// ---------------------------------------------------------------------------
// Recognition error mapping — plain language, remedy named.
// ---------------------------------------------------------------------------

export type BrowserRecognitionFailureKind =
  | "permission_denied"
  | "no_speech"
  | "network"
  | "audio_capture"
  | "language_not_supported"
  | "aborted"
  | "unknown";

export function classifyRecognitionError(
  error: string,
): BrowserRecognitionFailureKind {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "permission_denied";
    case "no-speech":
      return "no_speech";
    case "network":
      return "network";
    case "audio-capture":
      return "audio_capture";
    case "language-not-supported":
      return "language_not_supported";
    case "aborted":
      return "aborted";
    default:
      return "unknown";
  }
}

// ---------------------------------------------------------------------------
// Spoken form — local only, no LLM summary fetch (that was a paid call).
// Short replies are spoken as-is; long ones speak their first sentences
// while the full text stays on screen.
// ---------------------------------------------------------------------------

/** First sentences of `text`, capped near `maxChars` without cutting a word. */
export function spokenForm(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const sentences = trimmed.match(/[^.!?]+[.!?]+["')\]]*\s*/g) ?? [];
  let out = "";
  for (const sentence of sentences) {
    if (out && out.length + sentence.length > maxChars) break;
    out += sentence;
    if (out.length >= maxChars) break;
  }
  if (!out) {
    // No sentence boundary inside the cap — cut at the last whole word.
    const cut = trimmed.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(" ");
    out = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  }
  return out.trim();
}

/**
 * Split spoken text into sentence-sized chunks. Chrome silently stops
 * long single utterances (~15s bug); a queue of short utterances plays
 * to the end.
 */
export function chunkForSpeech(text: string, maxChunkChars = 220): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const sentences = trimmed.match(/[^.!?]+[.!?]+["')\]]*\s*/g) ?? [trimmed];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > maxChunkChars) {
      chunks.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Voice choice (Larry, 2026-12-11 21:22: "mic works not the correct
 * voice"). The approved sample was generated audio; the phone's
 * built-in voices are a fixed set, so closest-available is the $0
 * ceiling — but it must be CHOSEN, never whatever arbitrary default
 * the browser happens to hold. Ranking, best first:
 *   1. Larry's persisted pick (by exact name) when still present.
 *   2. "Google US English" — the natural network voice Android
 *      Chrome ships; the closest built-in to the approved sample.
 *   3. Other natural/neural en-US voices (Microsoft Natural, Aria,
 *      Jenny, Samantha, Zira…).
 *   4. Any en-US, then any English, then the browser default.
 */
export const VOICE_CHOICE_PREF_KEY = "litt:voice:voiceName";

const NATURAL_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /google us english/i,
  /natural/i,
  /neural/i,
  /\b(aria|jenny|samantha|guy|christopher|eric|davis)\b/i,
  /google/i,
];

export function rankBrowserVoices(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice[] {
  const score = (v: SpeechSynthesisVoice): number => {
    let s = 0;
    if (v.lang === "en-US") s += 100;
    else if (v.lang.startsWith("en")) s += 40;
    NATURAL_VOICE_PATTERNS.forEach((re, i) => {
      if (re.test(v.name)) s += (NATURAL_VOICE_PATTERNS.length - i) * 10;
    });
    if (v.default) s += 1;
    return s;
  };
  return [...voices].sort((a, b) => score(b) - score(a));
}

/** Decent en-US voices worth offering in the picker, best first. */
export function listPickableVoices(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice[] {
  const ranked = rankBrowserVoices(voices);
  const english = ranked.filter((v) => v.lang.startsWith("en"));
  return (english.length > 0 ? english : ranked).slice(0, 8);
}

export function pickBrowserVoice(
  voices: SpeechSynthesisVoice[],
  agentId?: string | null | undefined,
  chosenVoiceName?: string | null,
): SpeechSynthesisVoice | null {
  if (voices.length === 0) return null;
  if (chosenVoiceName) {
    const chosen = voices.find((v) => v.name === chosenVoiceName);
    if (chosen) return chosen;
  }
  const ranked = rankBrowserVoices(voices);
  // Spark keeps a feminine-leaning pick among the natural tier when
  // one exists; everyone else takes the top-ranked natural voice.
  if (agentId === "spark") {
    const feminine = ranked.find(
      (v) =>
        v.lang.startsWith("en") &&
        /female|zira|aria|jenny|samantha/i.test(v.name),
    );
    if (feminine) return feminine;
  }
  return ranked[0] ?? null;
}

/**
 * Resolve the voice list, waiting for the async voiceschanged load
 * some Android Chrome builds need. Resolves with whatever list exists
 * after `timeoutMs` — speech must never hang on voice enumeration.
 */
export function loadBrowserVoices(
  timeoutMs = 800,
): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !window.speechSynthesis) {
    return Promise.resolve([]);
  }
  const synth = window.speechSynthesis;
  const now = synth.getVoices();
  if (now.length > 0 || typeof synth.addEventListener !== "function") {
    return Promise.resolve(now);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      synth.removeEventListener?.("voiceschanged", finish);
      resolve(synth.getVoices());
    };
    synth.addEventListener?.("voiceschanged", finish);
    setTimeout(finish, timeoutMs);
  });
}
