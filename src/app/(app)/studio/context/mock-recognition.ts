/**
 * Shared mock for the Web Speech API recognition engine, used by the
 * VoiceSessionContext suites. The real engine is the browser's free
 * dictation (Larry, 2026-12-11); tests drive it by emitting results and
 * errors exactly as Chrome would.
 */
import { vi } from "vitest";

export class MockRecognition {
  static instances: MockRecognition[] = [];

  continuous = false;
  interimResults = false;
  lang = "";
  maxAlternatives = 1;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  onstart: (() => void) | null = null;

  start = vi.fn(() => {
    this.onstart?.();
  });
  stop = vi.fn(() => {
    this.onend?.();
  });
  abort = vi.fn(() => {
    this.onend?.();
  });

  constructor() {
    MockRecognition.instances.push(this);
  }

  static latest(): MockRecognition {
    const instance = MockRecognition.instances.at(-1);
    if (!instance) throw new Error("No MockRecognition was created");
    return instance;
  }

  static reset() {
    MockRecognition.instances = [];
  }

  emitInterim(text: string) {
    this.onresult?.({
      resultIndex: 0,
      results: {
        length: 1,
        0: {
          isFinal: false,
          length: 1,
          0: { transcript: text, confidence: 0 },
        },
      },
    });
  }

  emitFinal(text: string) {
    this.onresult?.({
      resultIndex: 0,
      results: {
        length: 1,
        0: {
          isFinal: true,
          length: 1,
          0: { transcript: text, confidence: 0.95 },
        },
      },
    });
  }

  emitError(error: string) {
    this.onerror?.({ error });
  }
}

/** Install the mock as window.webkitSpeechRecognition (Chrome/Android shape). */
export function installMockRecognition() {
  MockRecognition.reset();
  vi.stubGlobal("webkitSpeechRecognition", MockRecognition);
}
