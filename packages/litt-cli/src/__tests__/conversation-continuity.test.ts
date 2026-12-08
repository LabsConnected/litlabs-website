/**
 * P1 — CONVERSATION CONTINUITY for model-calling lanes.
 *
 * The read lane's synthesis call used to be built from the current query
 * and tool results alone, so a follow-up ("and the other one?") reached the
 * model with no antecedent. The helper carries the last settled turns as
 * compact context.
 */

import { describe, it, expect } from "vitest";
import { formatPriorConversationContext } from "../lib/conversation-continuity.js";

describe("formatPriorConversationContext", () => {
  it("returns an empty string when there is no settled conversation", () => {
    expect(formatPriorConversationContext([])).toBe("");
  });

  it("formats user and assistant turns in order", () => {
    const text = formatPriorConversationContext([
      { role: "user", content: "what framework is this" },
      { role: "assistant", content: "It uses Next.js." },
      { role: "user", content: "and the other one?" },
    ]);
    expect(text).toMatch(/Recent conversation/);
    expect(text.indexOf("user: what framework is this")).toBeLessThan(
      text.indexOf("assistant: It uses Next.js."),
    );
    expect(text.indexOf("assistant: It uses Next.js.")).toBeLessThan(
      text.indexOf("user: and the other one?"),
    );
  });

  it("drops non-conversation roles and empty content", () => {
    const text = formatPriorConversationContext([
      { role: "system", content: "you are a bot" },
      { role: "tool", content: "raw output" },
      { role: "user", content: "   " },
      { role: "user", content: "hello" },
    ]);
    expect(text).not.toMatch(/system:/);
    expect(text).not.toMatch(/tool:/);
    expect(text).toMatch(/user: hello/);
  });

  it("caps the number of turns (most recent win)", () => {
    const prior = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${i}`,
    }));
    const text = formatPriorConversationContext(prior, { maxTurns: 2 });
    expect(text).toMatch(/turn 8/);
    expect(text).toMatch(/turn 9/);
    expect(text).not.toMatch(/turn 7/);
  });

  it("truncates long messages instead of flooding the context", () => {
    const long = "x".repeat(2000);
    const text = formatPriorConversationContext([{ role: "user", content: long }], {
      maxCharsPerMessage: 20,
    });
    expect(text).toMatch(/user: x{19}…/);
    expect(text.length).toBeLessThan(400);
  });

  it("normalizes whitespace to a single line per turn", () => {
    const text = formatPriorConversationContext([
      { role: "user", content: "line one\n\nline two\t end" },
    ]);
    expect(text).toMatch(/user: line one line two end/);
  });
});
