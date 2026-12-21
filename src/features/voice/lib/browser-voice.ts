/**
 * browser-voice.ts — free, built-in browser speech for Studio chat.
 *
 * Larry's ruling (2026-12-11): Studio chat voice must not ride the paid
 * cloud path (hosted STT/TTS over a separate voice proxy service,
 * OpenAI TTS fallback, gpt-4o-mini spoken summaries — all billed per
 * minute, plus always-on voice servers). The browser already ships
 * both halves:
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

/**
 * Plain note shown wherever spoken replies would be offered but this
 * browser cannot speak them — e.g. the Facebook / Instagram in-app
 * WebViews, which ship no speechSynthesis. Nothing broke, so this is
 * worded and styled as neutral info, never as an error (Larry,
 * 2026-12-18).
 */
export const SPOKEN_REPLIES_UNSUPPORTED_NOTE =
  "Spoken replies aren't available in this browser — try Chrome or the LiTT app.";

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

/**
 * First sentences of `text`, capped near `maxChars` without cutting a
 * word — and never cutting a sentence in half. A sentence is the
 * atomic unit of speech: when the first sentence alone overruns the
 * cap it is still spoken whole (the Dec 21 "it's cutting off" defect
 * was a spoken reply that stopped mid-thought — a word-boundary cut
 * of a boundary-less reply, or an ending so abrupt it read as a
 * failure). Only text with no sentence boundary at all falls back to
 * a clause-boundary cut, then a word-boundary cut.
 */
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
    // No complete sentence fits the cap because the text carries no
    // sentence punctuation at all (a flattened list, a run-on). Cut
    // at the last clause boundary inside the cap — a comma or
    // semicolon is a natural breath — before falling back to the
    // last whole word.
    const cut = trimmed.slice(0, maxChars);
    const clause = Math.max(
      cut.lastIndexOf(", "),
      cut.lastIndexOf("; "),
      cut.lastIndexOf(" — "),
    );
    if (clause > maxChars * 0.4) return cut.slice(0, clause + 1).trim();
    const lastSpace = cut.lastIndexOf(" ");
    out = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  }
  return out.trim();
}

/**
 * Split one oversized sentence into pieces of at most `maxChars`,
 * cutting at clause boundaries first, then word boundaries. Lossless
 * under a single-space join for any text whose boundaries are spaces.
 * A single sentence longer than the chunk cap used to become one
 * oversized utterance — exactly the shape Chrome's speechSynthesis
 * silently stops mid-way (~15s bug) on the raw browser-voice path.
 */
function splitOversizedSentence(sentence: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let rest = sentence.trim();
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const clause = Math.max(
      window.lastIndexOf(", "),
      window.lastIndexOf("; "),
      window.lastIndexOf(" — "),
    );
    let cut = clause > maxChars * 0.4 ? clause + 1 : window.lastIndexOf(" ");
    if (cut <= 0) cut = maxChars;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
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
  // No chunk may exceed the cap — an oversized single sentence is
  // split at clause/word boundaries first (splitOversizedSentence),
  // so the queue never holds an utterance long enough to trip
  // Chrome's silent-stop bug.
  const pieces = sentences.flatMap((sentence) =>
    sentence.length > maxChunkChars
      ? splitOversizedSentence(sentence, maxChunkChars)
      : [sentence],
  );
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    // Split pieces were trimmed, so a piece joined onto a chunk that
    // does not end in whitespace needs its separating space back.
    const separator = current && !/\s$/.test(current) ? " " : "";
    if (current && current.length + separator.length + piece.length > maxChunkChars) {
      chunks.push(current.trim());
      current = piece;
    } else {
      current += separator + piece;
    }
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
export const VOICE_PRESET_PREF_KEY = "litt:voice:preset";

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
  /\b(guy|andrew|christopher|eric|davis|mark|ryan|brian|matthew|james|daniel|alex|fred|tom|george|aaron|arthur|gordon)\b/i,
];

const FEMALE_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /female/i,
  /google us english/i,
  /\b(aria|jenny|samantha|zira|michelle|ana|emma|joanna|salli|ivy|kendra|kimberly|amy|nicole|hazel|susan|catherine|karen|moira|fiona|veena|sonia|natasha)\b/i,
];

/** "man" / "woman" when the voice name says so, else null. */
export function voiceGender(name: string): "man" | "woman" | null {
  // Female first: "Female" contains "male".
  if (FEMALE_VOICE_PATTERNS.some((re) => re.test(name))) return "woman";
  if (MALE_VOICE_PATTERNS.some((re) => re.test(name))) return "man";
  return null;
}

export type VoicePresetId = "aria" | "sonia" | "natasha" | "andrew" | "christopher" | "ryan";
export interface VoicePreset {
  id: VoicePresetId;
  label: string;
  match: RegExp;
  locale: string;
  pitch: number;
  rate: number;
  /** Real Microsoft Edge neural voice used by the free server route. */
  edgeVoice: string | null;
  gender: "man" | "woman";
}
/**
 * Larry's preset ruling, 2026-12-18 (supersedes 2026-12-16): "Woman"
 * (en-US) and "Guy" (en-US) are REMOVED — the old default sounded
 * robotic to him. The sheet is two columns of three: LEFT, three
 * professional women's voices (Aria, Sonia, Natasha); RIGHT, three
 * professional men's voices (Andrew, Christopher, Ryan). LiTT is
 * male: LiTT's own default voice is the top men's voice (Andrew).
 * A preset must NEVER fall back across gender with a pitch tweak
 * (that is exactly what he heard in 2026-12): when no exact quality
 * same-gender voice is installed, the free Edge neural route speaks
 * the named neural voice server-side. Microsoft David stays banned,
 * and robotic legacy duplicates are not offered. Stale stored ids
 * (woman / guy / jenny) resolve to the default below.
 */
export const VOICE_PRESETS: ReadonlyArray<VoicePreset> = [
  { id: "aria", locale: "en-US", label: "Aria", match: /\baria\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-US-AriaNeural", gender: "woman" },
  { id: "sonia", locale: "en-GB", label: "Sonia", match: /\bsonia\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-GB-SoniaNeural", gender: "woman" },
  { id: "natasha", locale: "en-AU", label: "Natasha", match: /\bnatasha\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-AU-NatashaNeural", gender: "woman" },
  { id: "andrew", locale: "en-US", label: "Andrew", match: /\bandrew\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-US-AndrewNeural", gender: "man" },
  { id: "christopher", locale: "en-US", label: "Christopher", match: /\bchristopher\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-US-ChristopherNeural", gender: "man" },
  { id: "ryan", locale: "en-GB", label: "Ryan", match: /\bryan\b/i, pitch: 1.0, rate: 1.0, edgeVoice: "en-GB-RyanNeural", gender: "man" },
];

/** LiTT's own voice: the top men's preset (Larry, 2026-12-18). */
export const DEFAULT_VOICE_PRESET_ID: VoicePresetId = "andrew";

export function defaultVoicePreset(): VoicePreset {
  return VOICE_PRESETS.find((p) => p.id === DEFAULT_VOICE_PRESET_ID) ?? VOICE_PRESETS[0];
}

/** Larry hates this voice; it is never offered or selected. */
export function isBannedVoice(name: string): boolean {
  return /microsoft\s+david|\bdavid\b.*english/i.test(name);
}

const QUALITY_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /google us english/i,
  /google uk english (female|male)/i,
  /natural|neural/i,
  /\b(aria|jenny|guy|sonia|natasha|christopher|eric|ryan|brian|matthew|michelle|emma|ava|andrew)\b/i,
];
const ROBOTIC_VOICE_PATTERNS: ReadonlyArray<RegExp> = [
  /microsoft\s+(david|zira|mark|hazel|susan|george|heera|ravi)\b/i,
  /desktop/i,
];

/** Decent distinct voices only: neural/natural or Google network voices. */
export function isQualityVoice(voice: SpeechSynthesisVoice): boolean {
  if (isBannedVoice(voice.name)) return false;
  if (ROBOTIC_VOICE_PATTERNS.some((re) => re.test(voice.name))) return false;
  if (!normalizedLang(voice.lang).startsWith("en")) return false;
  return QUALITY_VOICE_PATTERNS.some((re) => re.test(voice.name));
}

function qualityVoiceKey(voice: SpeechSynthesisVoice): string {
  const base = voice.name
    .toLowerCase()
    .replace(/microsoft|google|online|natural|neural|desktop|english|united states|united kingdom/g, " ")
    .replace(/[^a-z]+/g, " ")
    .trim();
  return `${base}|${normalizedLang(voice.lang).toLowerCase()}`;
}
export function voicePresetById(id?: string | null): VoicePreset {
  // Unknown or removed ids (woman / guy / jenny, pre-2026-12-18 picks)
  // resolve to LiTT's default — a man's voice — never to a stale pick.
  return VOICE_PRESETS.find((p) => p.id === id) ?? defaultVoicePreset();
}
export function storedVoicePreset(): VoicePreset {
  try {
    if (typeof window !== "undefined") return voicePresetById(window.localStorage.getItem(VOICE_PRESET_PREF_KEY));
  } catch { /* storage unavailable */ }
  return defaultVoicePreset();
}

/** Fired (window event) whenever any surface changes the voice preset,
 *  so every open surface re-reads the one stored selection. */
export const VOICE_PRESET_CHANGED_EVENT = "litt:voice:preset-changed";

/**
 * The one write path for a preset selection (Larry, 2026-12-18:
 * Settings → Voice is the single source of truth; the composer sheet
 * and the Settings card both write through here). Persists the preset
 * id + gender, clears any raw browser-voice pick so the preset is
 * authoritative, and notifies other surfaces in this tab.
 */
export function persistVoicePresetSelection(preset: VoicePreset): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(VOICE_PRESET_PREF_KEY, preset.id);
    window.localStorage.setItem(VOICE_GENDER_PREF_KEY, preset.gender);
    window.localStorage.removeItem(VOICE_CHOICE_PREF_KEY);
    window.dispatchEvent(new CustomEvent(VOICE_PRESET_CHANGED_EVENT, { detail: { presetId: preset.id } }));
  } catch { /* storage unavailable */ }
}
/** Dedupe by voiceURI (real identity); same-language distinct voices stay. */
export function dedupeBrowserVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  const seen = new Set<string>(); const out: SpeechSynthesisVoice[] = [];
  // Neural first so a robotic duplicate of the same person never wins.
  const ordered = [...voices].sort((a, b) =>
    Number(/natural|neural/i.test(b.name)) - Number(/natural|neural/i.test(a.name)));
  for (const v of ordered) {
    if (!isQualityVoice(v)) continue;
    const key = qualityVoiceKey(v);
    if (!seen.has(key)) { seen.add(key); out.push(v); }
  }
  return out;
}
export function resolveVoicePreset(
  voices: SpeechSynthesisVoice[],
  id?: string | null,
): { preset: VoicePreset; voice: SpeechSynthesisVoice | null; exact: boolean; source: "browser" | "edge" | null } {
  const preset = voicePresetById(id);
  const distinct = dedupeBrowserVoices(voices);
  const exactVoice = distinct.find((v) => preset.match.test(v.name));
  if (exactVoice) return { preset, voice: exactVoice, exact: true, source: "browser" };
  if (preset.gender === "man") {
    // The men's presets inherit the old Guy rule: another real
    // quality male voice is fine; a woman's voice is not.
    const male = distinct.find((v) => voiceGender(v.name) === "man");
    if (male) return { preset, voice: male, exact: false, source: "browser" };
  }
  if (preset.edgeVoice) return { preset, voice: null, exact: false, source: "edge" };
  return { preset, voice: null, exact: false, source: null };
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
  // separation only — deep lowering sounded robotic (2026-12-13). The
  // women's figure is the natural pitch every women's preset carries
  // (the removed "Woman" preset's 1.08 went with it, 2026-12-18).
  if (preferredGender === "man") return 0.92;
  if (preferredGender === "woman") return 1.0;
  void voice;
  if (agentId === "spark") return 1.05;
  return storedVoicePreset().pitch;
}
export function voiceRateFor(preferredGender?: "man" | "woman" | null): number {
  if (preferredGender === "man") return 0.96;
  if (preferredGender === "woman") return 1.0;
  return storedVoicePreset().rate;
}

function normalizedLang(lang: string): string {
  // Android Chrome reports "en_US"; everyone else "en-US".
  return lang.replace(/_/g, "-");
}

export function rankBrowserVoices(
  voices: SpeechSynthesisVoice[],
  preferredGender?: "man" | "woman" | null,
): SpeechSynthesisVoice[] {
  const want = preferredGender ?? "woman";
  const score = (v: SpeechSynthesisVoice): number => {
    let s = 0;
    const lang = normalizedLang(v.lang);
    if (lang === "en-US") s += 100;
    else if (lang.startsWith("en")) s += 40;
    const gender = voiceGender(v.name);
    if (want && gender === want) s += 70;
    else if (want && gender && gender !== want) s -= 70;
    if (/google us english/i.test(v.name)) s += 50;
    if (/natural|neural/i.test(v.name)) s += 30;
    if (/google/i.test(v.name)) s += 10;
    if (v.default) s += 1;
    return s;
  };
  return dedupeBrowserVoices(voices).sort((a, b) => score(b) - score(a));
}

/** Decent en-US voices worth offering in the picker, best first. */
export function listPickableVoices(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice[] {
  return rankBrowserVoices(voices).slice(0, 12);
}

export function pickBrowserVoice(
  voices: SpeechSynthesisVoice[],
  agentId?: string | null | undefined,
  chosenVoiceName?: string | null,
): SpeechSynthesisVoice | null {
  if (voices.length === 0) return null;
  if (chosenVoiceName && !isBannedVoice(chosenVoiceName)) {
    const chosen = dedupeBrowserVoices(voices).find((v) => v.name === chosenVoiceName);
    if (chosen) return chosen;
  }
  const resolvedPreset = resolveVoicePreset(voices, storedVoicePreset().id);
  if (resolvedPreset.voice && agentId !== "spark") return resolvedPreset.voice;
  // A preset with no exact/same-gender browser voice speaks through
  // the Edge neural route, never through a wrong-gender browser
  // fallback. Every current preset carries an Edge voice.
  if (agentId !== "spark" && resolvedPreset.source === "edge") return null;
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
