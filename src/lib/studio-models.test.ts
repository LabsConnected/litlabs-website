import { describe, it, expect } from "vitest";
import { CHAT_MODELS, CODE_MODELS } from "./studio-models";

// Display-name truth for the model catalog. Regression coverage for the
// 2026-11-11 audit: the picker advertised "Gemini 3.6 Flash" (an entry that
// actually serves gemini-2.5-flash; no 3.6 model exists in the registry or
// any route) and "Groq Llama 70B" (retired from Groq's catalog; the entry
// serves openai/gpt-oss-120b).

const all = [...CHAT_MODELS, ...CODE_MODELS];

describe("studio model catalog names match what the entries serve", () => {
  it("no entry advertises a Gemini 3.6 that does not exist", () => {
    for (const m of all) {
      expect(m.name, m.id).not.toMatch(/3\.6/);
    }
  });

  it("the raw gemini pick names the serving alias it routes to", () => {
    // (LiTT alias entries like "LiTT Auto" also route here — an alias name
    // is honest for those; the RAW provider pick must name the real model.)
    // Run 11 fix (2026-12-21): the raw pick previously named the pinned
    // gemini-2.5-flash, which is model_unavailable on the production key —
    // the pick now names the serving alias, honestly.
    const entry = CHAT_MODELS.find((m) => m.id === "gemini-flash-latest");
    expect(entry?.apiModel).toBe("gemini-flash-latest");
    expect(entry?.name).toBe("Gemini Flash (Latest)");
  });

  it("run11 regression: no picker entry emits the unavailable gemini-2.5-flash hint", () => {
    // Every apiModel a Studio turn can send as its model hint must be a
    // model that actually serves: the pinned 2.5 IDs 404 model_unavailable
    // on the production key, so a hint naming one costs the turn its first
    // attempt and a mid-run model switch (Run 11 edit turn, 2026-12-21).
    for (const m of all) {
      expect(m.apiModel, m.id).not.toBe("gemini-2.5-flash");
      expect(m.apiModel, m.id).not.toBe("gemini-2.5-flash-lite");
      expect(m.apiModel, m.id).not.toBe("gemini-2.5-pro");
    }
    // The Gemini picks that remain all name the serving alias.
    for (const m of all) {
      if (m.provider === "gemini" && m.apiModel) {
        expect(m.apiModel, m.id).toBe("gemini-flash-latest");
      }
    }
  });

  it("no entry advertises the retired Groq Llama 70B", () => {
    for (const m of all) {
      expect(m.name, m.id).not.toMatch(/Llama 70B/i);
    }
  });

  it("the raw Groq pick serving openai/gpt-oss-120b says so", () => {
    for (const m of all) {
      if (m.provider === "groq" && m.apiModel === "openai/gpt-oss-120b") {
        expect(m.name, m.id).toContain("GPT-OSS 120B");
      }
    }
    const code = CODE_MODELS.find((m) => m.id === "groq-llama");
    expect(code?.name).toContain("GPT-OSS 120B");
  });
});
