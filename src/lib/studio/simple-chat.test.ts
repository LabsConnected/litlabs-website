import { describe, expect, it } from "vitest";
import {
  isSimpleChatEligible,
  isSimpleChatMessage,
  namedFreeLaneFailure,
  simpleChatPrompt,
} from "./simple-chat";

describe("isSimpleChatMessage", () => {
  it("matches Larry's live failures and bare greetings", () => {
    for (const m of [
      "What's up",
      "are you working yet",
      "hi",
      "hello!",
      "you there?",
      "good morning",
      "thanks",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never steals a task, question, or build request", () => {
    for (const m of [
      "are you working on the homepage yet",
      "what's up with my preview",
      "build me a website for a dog groomer",
      "is the terminal working",
      "change the hero text to Hello",
      "what is the capital of Michigan",
      "",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });
});

describe("isSimpleChatMessage — voice attention / transport checks (2026-12-18)", () => {
  it("matches bare mic / attention checks, spoken style included", () => {
    for (const m of [
      "can you hear me now",
      "Can you hear me?",
      "could you hear me",
      "can you see me",
      "could you see me now",
      "are you listening",
      "Are you hearing me?",
      "mic check",
      "Mike check!",
      "is this thing on",
      "is this thing on?",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never steals a polite command or a check-in with a task attached", () => {
    for (const m of [
      "can you make the header blue",
      "can you add a booking form",
      "can you hear me? now make the header blue",
      "can you hear me now make the header blue",
      "can you see my screen",
      "are you listening to the build logs",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  it("keeps bare affirmations on the continuation path, not the fast lane", () => {
    for (const m of ["yes", "yeah", "go ahead", "do it", "sounds good, do it"]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  it("stays eligible through isSimpleChatEligible on the Auto default", () => {
    expect(isSimpleChatEligible("can you hear me now", { category: "auto", model: "auto" })).toBe(true);
    expect(isSimpleChatEligible("can you hear me now", { category: "local" })).toBe(false);
  });
});

describe("simpleChatPrompt", () => {
  it("stays compact and does not overclaim status", () => {
    const prompt = simpleChatPrompt("are you working yet");
    expect(prompt.length).toBeLessThan(600);
    expect(prompt).toContain("do not claim builds");
    expect(prompt).toContain("User: are you working yet");
  });
});

describe("namedFreeLaneFailure", () => {
  it("names the free lanes and keeps the provider error", () => {
    const text = namedFreeLaneFailure(
      new Error("All LLM streaming providers failed. Tried: groq, gemini, openrouter-free. Last error: 429 rate limited"),
    );
    expect(text).toContain("Groq → Gemini → OpenRouter free");
    expect(text).toContain("no paid lane used");
    expect(text).toContain("429 rate limited");
  });
});

describe("isSimpleChatEligible", () => {
  it("Auto Best default (category auto + model field) stays eligible", () => {
    expect(isSimpleChatEligible("are you working yet", { category: "auto", model: "auto" })).toBe(true);
    expect(isSimpleChatEligible("what's up", { category: "auto", model: "litt-balanced" })).toBe(true);
    expect(isSimpleChatEligible("hi", {})).toBe(true);
  });
  it("explicit pin / local / byok keeps the normal path", () => {
    expect(isSimpleChatEligible("hi", { category: "advanced", provider: "gemini", model: "gemini-2.5-flash" })).toBe(false);
    expect(isSimpleChatEligible("hi", { category: "local" })).toBe(false);
    expect(isSimpleChatEligible("hi", { category: "byok" })).toBe(false);
    expect(isSimpleChatEligible("build a site", { category: "auto" })).toBe(false);
  });
});

describe("namedFreeLaneFailure — structured lanes", () => {
  it("names every lane with status, not just the last error", () => {
    const err = Object.assign(new Error("all failed"), {
      failures: [
        { provider: "groq", status: 429, message: "rate limited" },
        { provider: "gemini", status: 503, message: "unavailable" },
        { provider: "openrouter-free", status: 429, message: "free cap" },
      ],
    });
    const text = namedFreeLaneFailure(err);
    expect(text).toContain("groq 429: rate limited");
    expect(text).toContain("gemini 503: unavailable");
    expect(text).toContain("openrouter-free 429: free cap");
    expect(text).toContain("no paid lane used");
  });
});
