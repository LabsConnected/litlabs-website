import { describe, expect, it } from "vitest";
import {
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
