/**
 * No canned project closing on creative/conversational replies
 * (Larry, Dec 21 voice lanes): asked for a story, LiTT told it and
 * then appended "Ready to build your site? What's the name of the
 * business?" — a build-pipeline closing stapled onto a conversation.
 * The instruction is scoped: it constrains ONLY creative /
 * conversational replies and explicitly leaves genuine project-work
 * closings alone. It rides applyOrchestratorPrompts, so it reaches
 * build AND edit, initial AND approval-resume runs alike.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../llm-tool-calling", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));

import {
  applyOrchestratorPrompts,
  NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT,
} from "../agent-loop-v2";

describe("no project next-step closing on creative replies", () => {
  it("the instruction names the banned closings", () => {
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain("story");
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain(
      "ready to build a site",
    );
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain(
      "what their business is called",
    );
  });

  it("the instruction is scoped to creative/conversational replies only", () => {
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain(
      "creative or conversational request",
    );
    // Project work keeps its normal closing — the rule must not
    // muzzle build/edit summaries.
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain(
      "reports actual project work",
    );
    expect(NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT).toContain(
      "normal closing and next step are fine",
    );
  });

  it("rides the assembled system prompt (initial + approval-resume path)", () => {
    const cfg = { systemPrompt: "You are LiTT." };
    applyOrchestratorPrompts(cfg, "tell me a story of something cool");
    expect(cfg.systemPrompt).toContain(
      NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT,
    );
  });
});
