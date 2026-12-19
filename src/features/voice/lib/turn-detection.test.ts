import { describe, it, expect } from "vitest";
import {
  isIncompleteUtterance,
  isIncompleteQuestionFragment,
  normalizeTranscriptForDedup,
} from "./turn-detection";

/**
 * Transcript-aware end-of-turn detection (Larry, 2026-12-19): the
 * fragment "who made the" was sent as a whole message — and started a
 * job — because nothing checked whether his words were finished.
 * These cases pin the fragments from his live session and the
 * completed sentences that must never be held back.
 */
describe("isIncompleteUtterance", () => {
  it("holds Larry's exact cut-off fragment", () => {
    expect(isIncompleteUtterance("who made the")).toBe(true);
  });

  it("holds fragments trailing off on a conjunction or filler stem", () => {
    expect(isIncompleteUtterance("I want the header bigger and")).toBe(true);
    expect(isIncompleteUtterance("make the colors blue so")).toBe(true);
    expect(isIncompleteUtterance("change it because")).toBe(true);
    expect(isIncompleteUtterance("I was thinking um")).toBe(true);
  });

  it("holds fragments ending on a determiner, preposition, or auxiliary", () => {
    expect(isIncompleteUtterance("can you see the")).toBe(true);
    expect(isIncompleteUtterance("build me a page with")).toBe(true);
    expect(isIncompleteUtterance("the site is")).toBe(true);
    expect(isIncompleteUtterance("I want to")).toBe(true);
  });

  it("holds a fragment ending on a trailing comma", () => {
    expect(isIncompleteUtterance("add a gallery,")).toBe(true);
    expect(isIncompleteUtterance("first the header, then")).toBe(true);
  });

  it("holds short question openings that have not reached their object", () => {
    expect(isIncompleteUtterance("can you see")).toBe(true);
    expect(isIncompleteUtterance("who is the")).toBe(true);
  });

  it("delivers completed sentences, questions, and instructions", () => {
    expect(isIncompleteUtterance("who made the website")).toBe(false);
    expect(isIncompleteUtterance("can you see everything in my project yet")).toBe(false);
    expect(isIncompleteUtterance("make the header blue")).toBe(false);
    expect(isIncompleteUtterance("build me a landing page")).toBe(false);
    expect(isIncompleteUtterance("delete the file")).toBe(false);
    expect(isIncompleteUtterance("turn it off")).toBe(false);
    expect(isIncompleteUtterance("have you done it yet")).toBe(false);
    expect(isIncompleteUtterance("I said no")).toBe(false);
    expect(isIncompleteUtterance("now add a booking button")).toBe(false);
    expect(isIncompleteUtterance("can you hear me finally")).toBe(false);
  });

  it("treats terminal punctuation as complete", () => {
    expect(isIncompleteUtterance("who made the website?")).toBe(false);
    expect(isIncompleteUtterance("make it blue.")).toBe(false);
    expect(isIncompleteUtterance("stop!")).toBe(false);
  });

  it("empty text is not an unfinished sentence", () => {
    expect(isIncompleteUtterance("")).toBe(false);
    expect(isIncompleteUtterance("   ")).toBe(false);
  });
});

describe("isIncompleteQuestionFragment — the server routing guard", () => {
  it("flags incomplete question fragments", () => {
    expect(isIncompleteQuestionFragment("who made the")).toBe(true);
    expect(isIncompleteQuestionFragment("can you see")).toBe(true);
    expect(isIncompleteQuestionFragment("who is the")).toBe(true);
  });

  it("never flags complete questions", () => {
    expect(isIncompleteQuestionFragment("who made the website")).toBe(false);
    expect(isIncompleteQuestionFragment("can you see everything in my project yet")).toBe(false);
    expect(isIncompleteQuestionFragment("what can you do")).toBe(false);
  });

  it("never flags imperative work requests, complete or cut", () => {
    expect(isIncompleteQuestionFragment("make the header blue")).toBe(false);
    expect(isIncompleteQuestionFragment("build me a page with")).toBe(false);
    expect(isIncompleteQuestionFragment("delete the")).toBe(false);
  });
});

describe("normalizeTranscriptForDedup", () => {
  it("collapses case, punctuation, and whitespace differences", () => {
    expect(normalizeTranscriptForDedup("Who made the Website?")).toBe(
      normalizeTranscriptForDedup("  who  made the website "),
    );
    expect(normalizeTranscriptForDedup("Hello, LiTT!")).toBe("hello litt");
  });
});
