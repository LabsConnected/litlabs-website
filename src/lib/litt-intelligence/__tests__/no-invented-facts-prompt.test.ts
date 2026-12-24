/**
 * FR-074 — the no-invention instruction must reach every free-hand
 * generation prompt path: the Studio agent loop's cloud lane
 * (applyOrchestratorPrompts — build AND edit, initial AND resume,
 * since both paths apply it), the loop's local small lane, and the
 * deterministic codegen lane's build AND edit system prompts.
 * One shared constant (NO_INVENTED_FACTS_PROMPT in the fabrication
 * guard) is the single source, so the paths can never drift.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../llm-tool-calling", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));

import { NO_INVENTED_FACTS_PROMPT } from "@/lib/publish/fabrication-guard";
import {
  applyOrchestratorPrompts,
  LOCAL_SMALL_LANE_PROMPT,
} from "../agent-loop-v2";
import {
  buildCodegenSystemPrompt,
  buildEditSystemPrompt,
} from "../deterministic-codegen";

describe("FR-074 no-invention prompt coverage", () => {
  it("the shared instruction bans invention and names the omission convention", () => {
    // Run 13 follow-up (2026-12-22): missing facts are omitted,
    // not bracketed — the build-settlement fabrication check fails
    // a stored page carrying "[Your phone number]" / "[Your opening
    // hours]" markers, so the prompt teaches omission (the one
    // surviving bracket is "[Your price]" for an unpriced item).
    expect(NO_INVENTED_FACTS_PROMPT).toContain("Never invent");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("leave it out entirely");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("[Your price]");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("testimonials");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("star ratings");
  });

  it("rides the cloud lane's assembled system prompt (build + edit, initial + resume)", () => {
    const cfg = { systemPrompt: "You are LiTT." };
    applyOrchestratorPrompts(cfg, "build me a roofing website");
    expect(cfg.systemPrompt).toContain(NO_INVENTED_FACTS_PROMPT);
    expect(cfg.systemPrompt).toContain("leave it out entirely");
  });

  it("rides the local small lane prompt", () => {
    expect(LOCAL_SMALL_LANE_PROMPT).toContain(NO_INVENTED_FACTS_PROMPT);
  });

  it("rides the deterministic codegen build prompt", () => {
    expect(buildCodegenSystemPrompt()).toContain(NO_INVENTED_FACTS_PROMPT);
  });

  it("rides the deterministic codegen edit prompt", () => {
    expect(buildEditSystemPrompt()).toContain(NO_INVENTED_FACTS_PROMPT);
  });
});
