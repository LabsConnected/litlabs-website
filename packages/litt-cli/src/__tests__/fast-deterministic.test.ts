import { describe, it, expect } from "vitest";
import { isFastDeterministicQuestion, tryFastAnswer } from "../lib/fast-deterministic.js";

describe("fast deterministic entrypoint classifier", () => {
  it("recognises arithmetic, including word operators", () => {
    for (const q of ["2+2", "15 times 12", "what is 18% of 240", "(3+4)/2", "what's 7 x 8", "calculate 12/4"]) {
      expect(isFastDeterministicQuestion(q), q).toBe(true);
    }
  });

  it("recognises clock and date questions", () => {
    for (const q of ["what time is it", "what is the time", "today's date", "what day is it today", "current date"]) {
      expect(isFastDeterministicQuestion(q), q).toBe(true);
    }
  });

  it("recognises the authoritative capability questions", () => {
    for (const q of ["what can you do", "What are your capabilities?", "list your capabilities", "features"]) {
      expect(isFastDeterministicQuestion(q), q).toBe(true);
    }
  });

  it("does NOT classify code-generation requests that mention arithmetic", () => {
    for (const q of [
      "write a calculator",
      "create a function that adds 2+2",
      "build an app that computes 15 times 12",
      "fix the bug in calculator.py",
    ]) {
      expect(isFastDeterministicQuestion(q), q).toBe(false);
    }
  });

  it("computes the same values as the authoritative calculator", () => {
    expect(tryFastAnswer("2+2")).toBe("4");
    expect(tryFastAnswer("15 times 12")).toBe("180");
    expect(tryFastAnswer("18% of 240")).toBe("43.2");
    expect(tryFastAnswer("(3+4)/2")).toBe("3.5");
    expect(tryFastAnswer("2+3*4")).toBe("14");
    expect(tryFastAnswer("what is 7 x 8")).toBe("56");
  });

  it("declines code generation and unparseable arithmetic", () => {
    expect(tryFastAnswer("write a calculator")).toBeNull();
    expect(tryFastAnswer("2 +")).toBeNull();
    expect(tryFastAnswer("1/0")).toBeNull();
  });

  it("leaves ordinary conversation and project work alone", () => {
    for (const q of ["hello", "what is the weather", "run the tests", "explain this repo", "2 factor authentication"]) {
      expect(isFastDeterministicQuestion(q), q).toBe(false);
    }
  });
});
