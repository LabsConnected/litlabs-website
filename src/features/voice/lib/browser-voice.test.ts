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
});

describe("pickBrowserVoice", () => {
  const voice = (name: string, lang: string) =>
    ({ name, lang }) as SpeechSynthesisVoice;

  it("returns null with no voices loaded", () => {
    expect(pickBrowserVoice([], "litt")).toBeNull();
  });

  it("prefers an English voice over the first loaded voice", () => {
    const voices = [voice("Deutsch", "de-DE"), voice("Google US English", "en-US")];
    expect(pickBrowserVoice(voices, "litt")?.name).toBe("Google US English");
  });

  it("prefers a feminine voice for spark, masculine otherwise", () => {
    const voices = [
      voice("Microsoft David", "en-US"),
      voice("Microsoft Zira", "en-US"),
    ];
    expect(pickBrowserVoice(voices, "spark")?.name).toBe("Microsoft Zira");
    expect(pickBrowserVoice(voices, "litt")?.name).toBe("Microsoft David");
  });
});

describe("voice selection — chosen, never arbitrary default", () => {
  const voice = (name: string, lang: string, isDefault = false) =>
    ({ name, lang, default: isDefault }) as SpeechSynthesisVoice;

  it("male-first: generic en-US default beats female Google US English", () => {
    // Larry 2026-12-11 22:38 ET: the approved sample was a man;
    // Google US English is a woman and must not win by default.
    const voices = [
      voice("English United States", "en-US", true),
      voice("Google US English", "en-US"),
    ];
    expect(pickBrowserVoice(voices, "litt")?.name).toBe("English United States");
  });

  it("prefers a natural male en-US voice over Google US English", () => {
    const voices = [
      voice("Google US English", "en-US"),
      voice("Microsoft Guy Online (Natural)", "en-US"),
      voice("Microsoft Aria Online (Natural)", "en-US"),
    ];
    expect(pickBrowserVoice(voices, "litt")?.name)
      .toBe("Microsoft Guy Online (Natural)");
  });

  it("male with another accent beats female en-US", () => {
    const voices = [
      voice("Google US English", "en-US"),
      voice("Google UK English Female", "en-GB"),
      voice("Google UK English Male", "en-GB"),
    ];
    expect(pickBrowserVoice(voices, "litt")?.name).toBe("Google UK English Male");
  });

  it("Android locale voices (en_US) rank US first", () => {
    const voices = [
      voice("English United Kingdom", "en_GB"),
      voice("English United States", "en_US", true),
      voice("English Australia", "en_AU"),
    ];
    expect(pickBrowserVoice(voices, "litt")?.name).toBe("English United States");
    expect(listPickableVoices(voices)[0].name).toBe("English United States");
  });

  it("voiceGender labels man/woman/unknown plainly", () => {
    expect(voiceGender("Google UK English Male")).toBe("man");
    expect(voiceGender("Microsoft David")).toBe("man");
    expect(voiceGender("Google UK English Female")).toBe("woman");
    expect(voiceGender("Google US English")).toBe("woman");
    expect(voiceGender("Microsoft Zira")).toBe("woman");
    expect(voiceGender("English United States")).toBeNull();
  });

  it("pitch lowers woman/unnamed voices toward a male register", () => {
    expect(voicePitchFor(voice("Microsoft David", "en-US"), "litt")).toBe(1);
    expect(voicePitchFor(voice("Google US English", "en-US"), "litt")).toBe(0.85);
    expect(voicePitchFor(voice("English United States", "en_US"), "litt")).toBe(0.85);
    expect(voicePitchFor(voice("Microsoft Zira", "en-US"), "spark")).toBe(1.05);
    expect(voicePitchFor(null, "litt")).toBe(0.85);
  });

  it("persisted pick wins over ranking", () => {
    const voices = [
      voice("Google US English", "en-US"),
      voice("Microsoft Aria Online (Natural)", "en-US"),
    ];
    expect(pickBrowserVoice(voices, "litt", "Microsoft Aria Online (Natural)")?.name)
      .toBe("Microsoft Aria Online (Natural)");
  });

  it("stale persisted pick falls back to best natural", () => {
    const voices = [voice("Google US English", "en-US")];
    expect(pickBrowserVoice(voices, "litt", "Gone Voice")?.name)
      .toBe("Google US English");
  });

  it("picker list is English, best first, bounded", () => {
    const voices = [
      voice("Deutsch", "de-DE"),
      voice("English United States", "en-US", true),
      voice("Google US English", "en-US"),
    ];
    const pickable = listPickableVoices(voices);
    // Male-first ranking: generic en-US ahead of female Google voice.
    expect(pickable[0].name).toBe("English United States");
    expect(pickable.every((v) => v.lang.startsWith("en"))).toBe(true);
  });
});
