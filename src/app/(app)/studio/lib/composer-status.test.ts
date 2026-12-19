import { describe, expect, it } from "vitest";
import { deriveComposerStatus, type ComposerStatusInput } from "./composer-status";

const BASE: ComposerStatusInput = {
  sendError: null,
  voiceState: "idle",
  voiceSpeaking: false,
  conversationMode: false,
  micStatus: null,
  voiceErrorPresent: false,
  busy: false,
  runActive: false,
  runPhase: null,
  voicePhaseLabel: "",
};

const derive = (patch: Partial<ComposerStatusInput>) =>
  deriveComposerStatus({ ...BASE, ...patch });

describe("deriveComposerStatus — C+ one-status derivation (Larry, 2026-12-19)", () => {
  it("is idle when nothing is happening — the header hides", () => {
    expect(derive({})).toEqual({ kind: "idle" });
  });

  it("a rejected send outranks every other state — one error only", () => {
    const status = derive({
      sendError: "The AI provider couldn't complete this — try again.",
      voiceState: "listening",
      busy: true,
      runActive: true,
      runPhase: "editing",
    });
    expect(status).toEqual({
      kind: "failed",
      detail: "The AI provider couldn't complete this — try again.",
    });
  });

  it("listening and user_speaking are the listening state", () => {
    expect(derive({ voiceState: "listening" })).toEqual({ kind: "listening" });
    expect(derive({ voiceState: "user_speaking" })).toEqual({ kind: "listening" });
  });

  it("speaking wins over a live build — the user's Stop should stop the voice", () => {
    expect(
      derive({ voiceSpeaking: true, runActive: true, runPhase: "editing" }),
    ).toEqual({ kind: "speaking" });
    expect(derive({ voiceState: "assistant_speaking" })).toEqual({ kind: "speaking" });
  });

  it("build phases read as Building with the settled label", () => {
    for (const phase of ["inspecting", "creating", "editing", "running", "testing", "verifying", "deploying"]) {
      expect(derive({ runActive: true, runPhase: phase })).toEqual({
        kind: "building",
        label: "Building your site…",
      });
    }
  });

  it("non-build run phases and plain busy read as Thinking", () => {
    for (const phase of ["planning", "researching", "answering", "approval"]) {
      expect(derive({ runActive: true, runPhase: phase })).toEqual({
        kind: "thinking",
        label: "Thinking…",
      });
    }
    expect(derive({ busy: true })).toEqual({ kind: "thinking", label: "Thinking…" });
  });

  it("transitional voice states think with their own plain label", () => {
    expect(
      derive({ voiceState: "connecting", voicePhaseLabel: "Connecting…" }),
    ).toEqual({ kind: "thinking", label: "Connecting…" });
    expect(derive({ voiceState: "processing" })).toEqual({
      kind: "thinking",
      label: "Thinking…",
    });
  });

  it("a paused conversation surfaces its mic status line", () => {
    expect(
      derive({
        conversationMode: true,
        micStatus: "LiTT is still working — your words are in the box.",
      }),
    ).toEqual({
      kind: "paused",
      detail: "LiTT is still working — your words are in the box.",
    });
    // A voice error suppresses the paused row (the error line below
    // the composer carries it instead).
    expect(
      derive({ micStatus: "paused text", voiceErrorPresent: true }),
    ).toEqual({ kind: "idle" });
  });
});
