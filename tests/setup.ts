import { beforeEach, afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// Set test API keys before any module imports.
// In local dev these come from .env.local; in CI they must be set here
// so that llm.ts and env.ts don't reject them as missing.
// OPENAI_API_KEY must be explicitly unset so that llm.ts uses the
// no-OpenAI fallback chain (gemini → groq → openrouter-free) that the
// tests expect. Without this, a real key from .env.local leaks into
// the test environment and shifts the provider chain.
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_MODEL;
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "test-gemini-key";
process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? "test-openrouter-key";
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? "test-groq-key";
process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID ?? "test-aws-key";
process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY ?? "test-aws-secret";

// Enrichment's network budget: production default is 30s, but resume-loop
// tests legitimately await real-network enrichment per approved write and
// were calibrated against a ~3s deadline — 30s blows every vitest timeout.
// Pin the test-env default; individual tests override with vi.stubEnv.
process.env.ENRICH_TOTAL_TIMEOUT_MS = process.env.ENRICH_TOTAL_TIMEOUT_MS ?? "3000";

// Deploy verification budget: production retries over ~15s (bounded
// backoff while a fresh deployment becomes servable), but publish-path
// tests exercise the full retry ladder on purpose — pin near-zero
// delays so the ladder completes inside the test timeout. Individual
// tests override with vi.stubEnv.
process.env.LITT_DEPLOY_VERIFY_DELAYS_MS = process.env.LITT_DEPLOY_VERIFY_DELAYS_MS ?? "1,1,1,1";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
}

const localStorage = new MemoryStorage();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: localStorage,
  writable: true,
});

// jsdom does not implement window.matchMedia. Provide a minimal polyfill
// that evaluates simple min-width/max-width queries against a
// configurable virtual viewport width (default: desktop, 1440px), so
// hooks like useViewportTier work in tests without a real browser.
// Tests can override the width via `globalThis.__TEST_VIEWPORT_WIDTH__`.
declare global {
  var __TEST_VIEWPORT_WIDTH__: number | undefined;
}
globalThis.__TEST_VIEWPORT_WIDTH__ = globalThis.__TEST_VIEWPORT_WIDTH__ ?? 1440;

function evaluateMediaQuery(query: string): boolean {
  const minMatch = query.match(/min-width:\s*(\d+)px/);
  const maxMatch = query.match(/max-width:\s*(\d+)px/);
  // Only min-width/max-width queries are understood by this polyfill.
  // Anything else (prefers-reduced-motion, prefers-color-scheme, hover,
  // pointer, etc.) defaults to false — the same "feature not present"
  // behavior most components expect in a plain jsdom environment, and
  // the same effective default as when window.matchMedia didn't exist
  // at all before this polyfill was added.
  if (!minMatch && !maxMatch) return false;
  const width = globalThis.__TEST_VIEWPORT_WIDTH__ ?? 1440;
  if (minMatch && width < Number(minMatch[1])) return false;
  if (maxMatch && width > Number(maxMatch[1])) return false;
  return true;
}

if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = ((query: string) => {
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    const mql = {
      get matches() {
        return evaluateMediaQuery(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: (e: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (e: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      addListener: (listener: (e: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeListener: (listener: (e: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
    return mql;
  }) as typeof window.matchMedia;
}

// jsdom has no ResizeObserver. The <litt-voice-orb> element
// constructs one in its constructor (it is Larry's uploaded
// component, used as-is), and since the C+ layout finish the orb
// rides in the composer button — so any composer render needs the
// stub. Inert: observe/unobserve/disconnect do nothing, matching
// the local stub the single-orb test already carried.
if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
}

beforeEach(() => {
  localStorage.clear();
  globalThis.__TEST_VIEWPORT_WIDTH__ = 1440;
});

afterEach(() => {
  cleanup();
});
