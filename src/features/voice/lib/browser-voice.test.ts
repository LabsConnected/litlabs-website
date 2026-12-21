/**
 * browser-voice.test.ts — free browser speech helpers (Larry, 2026-12-11).
 * Studio chat voice must never need the paid cloud path: recognition and
 * synthesis come from the browser, unsupported browsers say so plainly,
 * and the spoken form is computed locally (no paid summary call).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  chunkForSpeech,
  classifyRecognitionError,
  getSpeechRecognitionCtor,
  isBrowserVoiceInputSupported,
  isBrowserVoiceOutputSupported,
  isBrowserVoiceSupported,
  pickBrowserVoice,
  listPickableVoices,
  voiceGender,
  voicePitchFor,
  VOICE_PRESETS,
  defaultVoicePreset,
  dedupeBrowserVoices,
  resolveVoicePreset,
  spokenForm,
} from "./browser-voice";

const win = window as unknown as Record<string, unknown>;

afterEach(() => {
  delete win.SpeechRecognition;
  delete win.webkitSpeechRecognition;
  delete win.speechSynthesis;
  delete win.SpeechSynthesisUtterance;
});

describe("browser voice support detection", () => {
  it("reports unsupported when the browser ships neither half", () => {
    expect(getSpeechRecognitionCtor()).toBeNull();
    expect(isBrowserVoiceInputSupported()).toBe(false);
    expect(isBrowserVoiceOutputSupported()).toBe(false);
    expect(isBrowserVoiceSupported()).toBe(false);
  });

  it("finds the webkit-prefixed recognition constructor (Chrome/Android)", () => {
    class FakeRecognition {}
    win.webkitSpeechRecognition = FakeRecognition;
    expect(getSpeechRecognitionCtor()).toBe(FakeRecognition);
    expect(isBrowserVoiceInputSupported()).toBe(true);
    expect(isBrowserVoiceSupported()).toBe(true);
  });

  it("prefers the standard constructor when both exist", () => {
    class Standard {}
    class Webkit {}
    win.SpeechRecognition = Standard;
    win.webkitSpeechRecognition = Webkit;
    expect(getSpeechRecognitionCtor()).toBe(Standard);
  });

  it("detects speech synthesis output support", () => {
    win.speechSynthesis = { speak: () => {}, cancel: () => {} };
    win.SpeechSynthesisUtterance = class {};
    expect(isBrowserVoiceOutputSupported()).toBe(true);
    expect(isBrowserVoiceSupported()).toBe(true);
  });
});

describe("classifyRecognitionError", () => {
  it("maps permission errors to permission_denied", () => {
    expect(classifyRecognitionError("not-allowed")).toBe("permission_denied");
    expect(classifyRecognitionError("service-not-allowed")).toBe(
      "permission_denied",
    );
  });

  it("maps no-speech, network, and aborted distinctly", () => {
    expect(classifyRecognitionError("no-speech")).toBe("no_speech");
    expect(classifyRecognitionError("network")).toBe("network");
    expect(classifyRecognitionError("aborted")).toBe("aborted");
    expect(classifyRecognitionError("audio-capture")).toBe("audio_capture");
    expect(classifyRecognitionError("language-not-supported")).toBe(
      "language_not_supported",
    );
  });
});

describe("spokenForm (local, no paid summary)", () => {
  it("speaks short replies as-is", () => {
    expect(spokenForm("Done. Your site is live.", 320)).toBe(
      "Done. Your site is live.",
    );
  });

  it("keeps whole sentences under the cap for long replies", () => {
    const text =
      "First sentence here. Second sentence follows it. Third one would push past the cap for sure.";
    const out = spokenForm(text, 60);
    expect(out).toBe("First sentence here. Second sentence follows it.");
    expect(out.length).toBeLessThanOrEqual(60);
  });

  it("cuts at a word boundary when no sentence fits", () => {
    const out = spokenForm("word ".repeat(100).trim(), 50);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith("word")).toBe(true);
  });

  it("cuts boundary-less text at a clause boundary, not mid-thought (Dec 21 cutoff)", () => {
    // No sentence punctuation at all — a flattened list / run-on.
    // The old code cut at the last whole word inside the cap, which
    // is mid-thought; a comma is a natural breath and ends the
    // spoken form at a clause instead.
    const out = spokenForm(
      "alpha bravo charlie, delta echo foxtrot, golf hotel india juliet",
      40,
    );
    expect(out).toBe("alpha bravo charlie,");
  });

  it("speaks a long first sentence whole — a sentence is never chopped (Dec 21 cutoff)", () => {
    // A story's opening sentence runs past the 220-char spoken cap.
    // Whatever else is trimmed, the sentence itself must land whole:
    // stopping inside it is the "cut off mid-sentence" defect.
    const first =
      "Marcus had been spinning records since he was fifteen years old, playing house parties and school dances all over Grand Haven, and every weekend he told himself the same thing: one day his name would be on the club flyer in lights.";
    expect(first.length).toBeGreaterThan(220);
    const out = spokenForm(`${first} The crowd went wild.`, 220);
    expect(out).toBe(first);
  });
});

describe("chunkForSpeech", () => {
  it("returns no chunks for empty text", () => {
    expect(chunkForSpeech("")).toEqual([]);
    expect(chunkForSpeech("   ")).toEqual([]);
  });

  it("keeps short text in one chunk", () => {
    expect(chunkForSpeech("Hello Larry.")).toEqual(["Hello Larry."]);
  });

  it("splits long text into bounded chunks (Chrome long-utterance bug)", () => {
    const text = Array.from(
      { length: 12 },
      (_, i) => `Sentence number ${i + 1} carries some spoken words.`,
    ).join(" ");
    const chunks = chunkForSpeech(text, 120);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
    }
    expect(chunks.join(" ")).toBe(text);
  });

  it("splits one oversized sentence at clause boundaries — no chunk over the cap (Dec 21 cutoff)", () => {
    // One 700+ char sentence used to become ONE oversized utterance,
    // the exact shape Chrome's speechSynthesis silently stops
    // mid-way. Every chunk must now respect the cap, and the split
    // must be lossless under a single-space join.
    const sentence =
      Array.from({ length: 30 }, () => "alpha bravo charlie delta").join(", ") + ".";
    expect(sentence.length).toBeGreaterThan(700);
    const chunks = chunkForSpeech(sentence, 220);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(220);
    }
    expect(chunks.join(" ")).toBe(sentence);
  });
});

describe("pickBrowserVoice", () => {
  const voice = (name: string, lang: string) =>
    ({ name, lang }) as SpeechSynthesisVoice;

  it("returns null with no voices loaded", () => {
    expect(pickBrowserVoice([], "litt")).toBeNull();
  });

  it("never substitutes a woman's browser voice for LiTT's Andrew default — Edge speaks instead", () => {
    // Larry, 2026-12-18: the old "Woman" default is removed; LiTT's
    // default preset is Andrew (men's column). With only a woman's
    // browser voice installed, the picker returns null and the Edge
    // neural route speaks Andrew — no cross-gender substitution.
    const voices = [voice("Deutsch", "de-DE"), voice("Google US English", "en-US")];
    expect(pickBrowserVoice(voices, "litt")).toBeNull();
    expect(pickBrowserVoice(voices, "spark")?.name).toBe("Google US English");
  });

  it("keeps Andrew as LiTT's default, no generic Woman default", () => {
    const voices = [voice("Microsoft David", "en-US"), voice("Google US English", "en-US")];
    expect(defaultVoicePreset().id).toBe("andrew");
    expect(pickBrowserVoice(voices, "litt")).toBeNull();
    expect(pickBrowserVoice(voices, "spark")?.name).toBe("Google US English");
  });
});

describe("voice selection — chosen, never arbitrary default", () => {
  const voice = (name: string, lang: string, isDefault = false) =>
    ({ name, lang, default: isDefault }) as SpeechSynthesisVoice;

  it("with only women's voices installed, LiTT's picker stays silent (Edge speaks Andrew)", () => {
    const voices = [voice("English United States", "en-US", true), voice("Google US English", "en-US")];
    expect(pickBrowserVoice(voices, "litt")).toBeNull();
  });

  it("named presets resolve exact real voices", () => {
    const voices = [voice("Google US English", "en-US"), voice("Microsoft Andrew Online (Natural)", "en-US"), voice("Microsoft Christopher Online (Natural)", "en-US"), voice("Microsoft Aria Online (Natural)", "en-US"), voice("Microsoft Sonia Online (Natural)", "en-GB"), voice("Microsoft Natasha Online (Natural)", "en-AU")];
    expect(resolveVoicePreset(voices, "andrew")).toMatchObject({ exact: true, voice: { name: "Microsoft Andrew Online (Natural)" } });
    expect(resolveVoicePreset(voices, "christopher").voice?.name).toContain("Christopher");
    expect(resolveVoicePreset(voices, "aria").voice?.name).toContain("Aria");
    expect(resolveVoicePreset(voices, "sonia").voice?.name).toContain("Sonia");
    expect(resolveVoicePreset(voices, "natasha").voice?.name).toContain("Natasha");
    // Removed ids resolve to the Andrew default, never to a stale pick.
    expect(resolveVoicePreset(voices, "guy").preset.id).toBe("andrew");
    expect(resolveVoicePreset(voices, "woman").preset.id).toBe("andrew");
    expect(resolveVoicePreset(voices, "jenny").preset.id).toBe("andrew");
  });

  it("Andrew never falls back to a woman's voice; Edge neural speaks instead", () => {
    const voices = [voice("Google US English", "en-US"), voice("Microsoft David - English (United States)", "en-US")];
    const andrew = resolveVoicePreset(voices, "andrew");
    expect(andrew.voice).toBeNull();
    expect(andrew.source).toBe("edge");
    expect(andrew.preset.edgeVoice).toBe("en-US-AndrewNeural");
    const aria = resolveVoicePreset(voices, "aria");
    expect(aria.voice).toBeNull(); expect(aria.source).toBe("edge");
    expect(VOICE_PRESETS.map((p) => p.label)).toEqual(["Aria", "Sonia", "Natasha", "Andrew", "Christopher", "Ryan"]);
    expect(defaultVoicePreset().edgeVoice).toBe("en-US-AndrewNeural");
  });

  it("Microsoft David is deleted from picker and selection entirely", () => {
    const voices = [
      voice("Microsoft David - English (United States)", "en-US"),
      voice("Microsoft Zira - English (United States)", "en-US"),
      voice("Google US English", "en-US"),
      voice("Microsoft Guy Online (Natural)", "en-US"),
      voice("Microsoft Guy - English (United States)", "en-US"),
    ];
    expect(listPickableVoices(voices).map((v) => v.name)).toEqual([
      "Google US English",
      "Microsoft Guy Online (Natural)",
    ]);
    expect(pickBrowserVoice(voices, "litt", "Microsoft David - English (United States)")?.name)
      .toBe("Microsoft Guy Online (Natural)");
  });

  it("Sonia is en-GB and Natasha en-AU; missing named voice uses its own-locale Edge voice, never English Australia generic", () => {
    const voices = [
      voice("English United States", "en_US", true),
      voice("English Australia", "en_AU"),
      voice("English United Kingdom", "en_GB"),
    ];
    const sonia = resolveVoicePreset(voices, "sonia");
    expect(sonia.voice).toBeNull();
    expect(sonia.source).toBe("edge");
    expect(sonia.preset.edgeVoice).toBe("en-GB-SoniaNeural");
    const natasha = resolveVoicePreset(voices, "natasha");
    expect(natasha.voice).toBeNull();
    expect(natasha.source).toBe("edge");
    expect(natasha.preset.edgeVoice).toBe("en-AU-NatashaNeural");
    expect(VOICE_PRESETS.find((x) => x.id === "sonia")?.locale).toBe("en-GB");
    expect(VOICE_PRESETS.find((x) => x.id === "natasha")?.locale).toBe("en-AU");
  });

  it("generic Android locale duplicates are not offered as quality voices", () => {
    const voices = [
      voice("English United Kingdom", "en_GB"),
      voice("English United States", "en_US", true),
      voice("English Australia", "en_AU"),
    ];
    expect(listPickableVoices(voices)).toEqual([]);
  });

  it("voiceGender labels man/woman/unknown plainly", () => {
    expect(voiceGender("Google UK English Male")).toBe("man");
    expect(voiceGender("Microsoft Guy Online (Natural)")).toBe("man");
    expect(voiceGender("Google UK English Female")).toBe("woman");
    expect(voiceGender("Google US English")).toBe("woman");
    expect(voiceGender("Microsoft Zira")).toBe("woman");
    expect(voiceGender("English United States")).toBeNull();
  });

  it("man and woman sound distinct on the same Android locale voice", () => {
    const v = voice("English Nigeria", "en_NG");
    expect(voicePitchFor(v, "litt", "man")).toBeLessThan(voicePitchFor(v, "litt", "woman"));
    expect(pickBrowserVoice([voice("English United States","en_US"), v], "litt", "English Nigeria")).toBeNull();
  });

  it("persisted pick wins over ranking", () => {
    const voices = [
      voice("Google US English", "en-US"),
      voice("Microsoft Aria Online (Natural)", "en-US"),
    ];
    expect(pickBrowserVoice(voices, "litt", "Microsoft Aria Online (Natural)")?.name)
      .toBe("Microsoft Aria Online (Natural)");
  });

  it("stale persisted pick does not fall back to a woman's voice — Edge speaks Andrew", () => {
    const voices = [voice("Google US English", "en-US")];
    expect(pickBrowserVoice(voices, "litt", "Gone Voice")).toBeNull();
  });

  it("picker list is English, best first, bounded", () => {
    const voices = [
      voice("Deutsch", "de-DE"),
      voice("English United States", "en-US", true),
      voice("Google US English", "en-US"),
    ];
    const pickable = listPickableVoices(voices);
    expect(pickable[0].name).toBe("Google US English");
    expect(pickable.every((v) => v.lang.startsWith("en"))).toBe(true);
  });
  it("dedupes by voiceURI and keeps distinct same-language real names", () => {
    const v = (name: string, voiceURI: string) => ({ name, lang: "en-US", voiceURI }) as SpeechSynthesisVoice;
    const voices = [v("Microsoft Aria Online (Natural)", "aria"), v("Microsoft Aria Online (Natural)", "aria"), v("Microsoft Jenny Online (Natural)", "jenny"), v("Google US English", "google-us")];
    expect(dedupeBrowserVoices(voices).map((x) => x.name)).toEqual(["Microsoft Aria Online (Natural)", "Microsoft Jenny Online (Natural)", "Google US English"]);
    expect(listPickableVoices(voices).map((x) => x.name)).toContain("Microsoft Jenny Online (Natural)");
  });
});
