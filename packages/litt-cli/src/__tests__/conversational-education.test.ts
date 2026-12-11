/**
 * Conversation vs engineering mission.
 *
 * Physical acceptance showed educational prompts containing engineering
 * vocabulary (\"build\", \"test\", \"code\") being routed to the tool-enabled
 * mission path, where they can attract verification framing and
 * unsupported \"done\" language. A pure lesson stays conversational; a
 * prompt about THIS workspace's failure or files keeps tools.
 */

import { describe, it, expect } from "vitest";
import { isConversationalPrompt, isEducationalPrompt } from "../lib/conversational.js";

describe("isEducationalPrompt", () => {
  it("recognizes lessons that mention engineering concepts", () => {
    expect(isEducationalPrompt("Explain how a build pipeline works")).toBe(true);
    expect(isEducationalPrompt("Describe how React reconciliation works")).toBe(true);
    expect(isEducationalPrompt("What is a monad in category theory?")).toBe(true);
    expect(isEducationalPrompt("Write an essay about the history of Roman aqueducts")).toBe(true);
  });

  it("rejects a lesson aimed at this workspace's failure or files", () => {
    expect(isEducationalPrompt("Explain the build error")).toBe(false);
    expect(isEducationalPrompt("Describe the failing test in src/app.test.ts")).toBe(false);
    expect(isEducationalPrompt("Explain our deployment pipeline")).toBe(false);
    expect(isEducationalPrompt("Explain how to fix the failing test")).toBe(false);
  });
});

describe("isConversationalPrompt — educational routing", () => {
  it("keeps a general engineering lesson on the chat lane", () => {
    expect(isConversationalPrompt("Explain how a build pipeline works")).toBe(true);
    expect(isConversationalPrompt("Teach me how HTTPS certificates are validated")).toBe(true);
  });

  it("keeps actionable workspace requests on the tool lane", () => {
    expect(isConversationalPrompt("Explain the build error")).toBe(false);
    expect(isConversationalPrompt("Inspect the project status")).toBe(false);
    expect(isConversationalPrompt("Write a function to parse CSV")).toBe(false);
  });
});
