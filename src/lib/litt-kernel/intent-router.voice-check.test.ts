import { describe, expect, it } from "vitest";
import { classifyIntent } from "./intent-router";

/**
 * Packet (Larry, 2026-12-17) FAIL 1 — "hey can you hear me now" on
 * production routed into the builder (Thinking -> Reading your project ->
 * Planning the build) instead of staying a plain conversational reply.
 * Traced to main not yet carrying this branch's classification; on this
 * branch classifyIntent already falls through to non-execution "think"
 * for these phrasings. Pinned here so it can't silently regress before
 * this branch ships.
 */
describe("intent classification — voice connectivity checks stay conversational", () => {
  it.each([
    "can you hear me now",
    "hey can you hear me now",
    "can you hear me",
    "are you hearing me ok",
  ])("%s is never execution", (message) => {
    const intent = classifyIntent(message, { hasProject: false });
    expect(intent.requiresExecution).toBe(false);
    expect(intent.mode).not.toBe("build");
    expect(intent.mode).not.toBe("ship");
  });
});
