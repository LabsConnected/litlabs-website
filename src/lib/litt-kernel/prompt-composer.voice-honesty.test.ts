import { describe, expect, it } from "vitest";
import { routeKernel } from "./kernel";
import { composeSystemPrompt } from "./prompt-composer";

/**
 * Packet (Larry, 2026-12-17) FAIL 2 — asked "hey can you hear me now" on a
 * voice turn, LiTT replied "Got the transcript. The microphone isn't
 * actively listening right now, but the voice system is ready for output."
 * That string is not a template anywhere in the codebase (confirmed) — the
 * model free-generated it because no system prompt told it how to handle a
 * voice-connectivity check, so its default instinct was to disclose its
 * own input/output mechanics instead of just answering. composeSystemPrompt
 * is the one place shared by every mode (always-included Constitution), so
 * the fix belongs there, not in a mode-specific block.
 */
const NO_CAPS: Parameters<typeof routeKernel>[0]["capabilities"] = [];

describe("system prompt — never narrate microphone/voice-session mechanics", () => {
  it("instructs LiTT not to describe mic/listening/voice-system state, and to answer a hearing check plainly", () => {
    const result = routeKernel({
      message: "can you hear me now",
      userId: "user_1",
      conversationId: "conv_1",
      projectId: null,
      missionId: null,
      canvasId: null,
      capabilities: NO_CAPS,
    });
    const prompt = composeSystemPrompt(result.decision, NO_CAPS);
    expect(prompt).toMatch(/never describe.*(microphone|listening|voice.system) state/i);
    expect(prompt).toMatch(/already proves you heard/i);
  });
});
