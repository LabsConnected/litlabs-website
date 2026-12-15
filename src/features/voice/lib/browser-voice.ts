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
export const VOICE_GENDER_PREF_KEY = "litt:voice:gender";

/**
 * Larry, 2026-12-11 22:38 ET: "That guy that you gave me it's a
 * different voice and I did hear the voice not the correct voice."
 * The approved sample was a MAN. Ranking therefore prefers a natural
 * male en-US voice first; a male English voice with another accent
 * (Google UK English Male) still beats a female en-US voice.
 *
 * Android Chrome reality: getVoices() there returns one entry per
 * locale with ICU display names ("English United States", lang
 * "en_US") and no gender in the name at all - the gender is whatever
 * the device TTS engine defaults to (Larry's is female). When no
 * male-named voice exists, voicePitchFor lowers the pitch so the
 * reply at least sits in a male register; the picker still lets
 * Larry choose by ear, and a persisted pick always wins.
 */
const MALE_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bmale\b/i,
  /\b(guy|christopher|eric|davis|david|mark|ryan|brian|matthew|james|daniel|alex|fred|tom|george|aaron|arthur|gordon)\b/i,
];

const FEMALE_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /female/i,
  /google us english/i,
  /\b(aria|jenny|samantha|zira|michelle|ana|emma|joanna|salli|ivy|kendra|kimberly|amy|nicole|hazel|susan|catherine|karen|moira|fiona|veena)\b/i,
];

/** "man" / "woman" when the voice name says so, else null. */
export function voiceGender(name: string): "man" | "woman" | null {
  // Female first: "Female" contains "male".
  if (FEMALE_VOICE_PATTERNS.some((re) => re.test(name))) return "woman";
  if (MALE_VOICE_PATTERNS.some((re) => re.test(name))) return "man";
  return null;
}

/**
 * Pitch for the chosen voice. A known man speaks at natural pitch.
 * A woman or an unnamed Android locale voice (gender hidden by the
 * platform, female on Larry's phone) is lowered toward a male
 * register. Spark keeps her brighter pitch.
 */
export function voicePitchFor(
  voice: SpeechSynthesisVoice | null,
  agentId?: string | null | undefined,
  preferredGender?: "man" | "woman" | null,
): number {
  // Larry 2026-12-15: "all these voices are the same". Android locale
  // voices share one engine/default gender, so Man/Woman must differ
  // audibly even when the same underlying voice is returned. Mild
  // separation only — deep lowering sounded robotic (2026-12-13).
  const want = preferredGender ?? (typeof window !== "undefined" ? (window.localStorage.getItem(VOICE_GENDER_PREF_KEY) as "man"|"woman"|null) : null);
  if (want === "man") return 0.88;
  if (want === "woman") return 1.08;
  void voice;
  return agentId === "spark" ? 1.05 : 0.95;
}
export function voiceRateFor(preferredGender?: "man" | "woman" | null): number {
  const want = preferredGender ?? (typeof window !== "undefined" ? (window.localStorage.getItem(VOICE_GENDER_PREF_KEY) as "man"|"woman"|null) : null);
  return want === "man" ? 0.94 : want === "woman" ? 1.02 : 0.98;
}

function normalizedLang(lang: string): string {
  // Android Chrome reports "en_US"; everyone else "en-US".
  return lang.replace(/_/g, "-");
}

export function rankBrowserVoices(
  voices: SpeechSynthesisVoice[],
  preferredGender?: "man" | "woman" | null,
): SpeechSynthesisVoice[] {
  const want = preferredGender ?? (typeof window !== "undefined" ? (window.localStorage.getItem(VOICE_GENDER_PREF_KEY) as "man" | "woman" | null) : null);
  const score = (v: SpeechSynthesisVoice): number => {
    let s = 0;
    const lang = normalizedLang(v.lang);
    if (lang === "en-US") s += 100;
    else if (lang.startsWith("en")) s += 40;
    const gender = voiceGender(v.name);
    if (want && gender === want) s += 70;
    else if (want && gender && gender !== want) s -= 70;
    else if (!want && gender === "man") s += 70;
    else if (!want && gender === "woman") s -= 70;
    if (/natural|neural/i.test(v.name)) s += 30;
    if (/google/i.test(v.name)) s += 10;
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
  const english = ranked.filter((v) => normalizedLang(v.lang).startsWith("en"));
  const pool = english.length > 0 ? english : ranked;
  const seen = new Set<string>(); const distinct: SpeechSynthesisVoice[] = [];
  for (const v of pool) { const k = normalizedLang(v.lang); if (!seen.has(k)) { seen.add(k); distinct.push(v); } }
  return distinct.slice(0, 8);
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
