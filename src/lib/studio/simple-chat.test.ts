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
  it("names only the final lane's status, not a stack of every lane tried (Larry, 2026-12-16)", () => {
    const err = Object.assign(new Error("all failed"), {
      failures: [
        { provider: "groq", status: 429, message: "rate limited" },
        { provider: "gemini", status: 503, message: "unavailable" },
        { provider: "openrouter-free", status: 429, message: "free cap" },
      ],
    });
    const text = namedFreeLaneFailure(err);
    expect(text).toContain("openrouter-free 429: free cap");
    expect(text).not.toContain("groq 429: rate limited");
    expect(text).not.toContain("gemini 503: unavailable");
    expect(text).toContain("no paid lane used");
  });
});
