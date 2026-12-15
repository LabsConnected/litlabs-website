import { describe, it, expect } from "vitest";
import {
  detectClearEditIntent,
  detectContinuationEditIntent,
  detectToollessRefusal,
  hasLooseEditSignal,
  isToolCapabilityQuestion,
} from "./edit-intent";

/**
 * FR-075: the kernel classifier false-negatives on plain-worded style
 * edits ("make the header blue" → create/think, requiresExecution
 * false), so those turns settled in the V1 text-only lane and the
 * model honestly refused — "I don't have file tools active on this
 * turn" — as a completed answer. detectClearEditIntent is the
 * conservative pre-lane reroute signal; detectToollessRefusal is the
 * output-side rescue detector. Both must leave genuine questions,
 * discussions, and narrative in the text lane (FR-040).
 */
describe("detectClearEditIntent — reroute cases", () => {
  const hits: Array<[string, string]> = [
    ["make the header blue", "make-turn-page-part"],
    ["Make the header blue.", "make-turn-page-part"],
    ["please make the header blue", "make-turn-page-part"],
    ["can you make the header blue?", "make-turn-page-part"],
    ["turn the hero green", "make-turn-page-part"],
    ["make the site dark", "make-turn-page-part"],
    ["set the background to dark", "set-paint-page-part"],
    ["paint the banner red", "set-paint-page-part"],
    ["color the header blue", "set-paint-page-part"],
    ["swap the hero image for the new one", "set-paint-page-part"],
    ["move the menu to the top", "set-paint-page-part"],
    ["make the colors blue", "change-style-value"],
    ["Yes please change the website's colors to blue now, in the project files.", "change-style-value"],
    ["update the site theme to dark", "change-style-value"],
    ["make it blue", "value-assignment-anaphoric"],
    ["change it to red", "value-assignment-anaphoric"],
    ["turn it dark", "value-assignment-anaphoric"],
    ["make this bigger", "value-assignment-anaphoric"],
    ["I want the header blue", "desire-page-part-value"],
    ["I need the background darker", "desire-page-part-value"],
    // A past-tense narrative sentence does not veto a later command.
    ["I edited the header yesterday. Make it blue now.", "value-assignment-anaphoric"],
  ];
  for (const [message, pattern] of hits) {
    it(`reroutes: ${JSON.stringify(message)}`, () => {
      expect(detectClearEditIntent(message)?.pattern).toBe(pattern);
    });
  }
});

describe("detectClearEditIntent — non-reroute cases", () => {
  const misses: string[] = [
    // The brief's pinned false positive: past-tense narrative.
    "I edited my profile yesterday",
    "I made the header blue yesterday",
    "I changed the header last week and it looks better now",
    // Genuine questions keep the text lane (FR-040).
    "What is the capital of France?",
    "how do I change the header color?",
    "How can I make the header blue?",
    "should I make the header blue or green?",
    "do you think I should make the header blue?",
    "what colour is the header?",
    "explain how the header is styled",
    // Capability questions are about the assistant, not the project.
    "can you edit files?",
    "do you have file tools?",
    "what tools do you have?",
    // Discussion / desire without a page-part + value pairing.
    "I want to change my career",
    "I want a website for my bakery",
    "the header looks great, thanks",
    // Idioms and non-project uses of the same verbs.
    "turn the page when you're done reading",
    "set the table for dinner",
    "make a note to call the client",
    "",
  ];
  for (const message of misses) {
    it(`does not reroute: ${JSON.stringify(message)}`, () => {
      expect(detectClearEditIntent(message)).toBeNull();
    });
  }
});

describe("isToolCapabilityQuestion", () => {
  it("matches bare capability questions", () => {
    expect(isToolCapabilityQuestion("can you edit files?")).toBe(true);
    expect(isToolCapabilityQuestion("do you have file tools?")).toBe(true);
    expect(isToolCapabilityQuestion("what tools do you have?")).toBe(true);
  });
  it("does not match polite commands with a concrete target", () => {
    expect(isToolCapabilityQuestion("can you make the header blue?")).toBe(false);
    expect(isToolCapabilityQuestion("make the header blue")).toBe(false);
  });
});

describe("hasLooseEditSignal — rescue gate signal", () => {
  it("accepts declarative edit requests the conservative signal misses", () => {
    expect(hasLooseEditSignal("the header should be blue")).toBe(true);
    expect(hasLooseEditSignal("the hero needs to be darker")).toBe(true);
    expect(hasLooseEditSignal("make the header blue")).toBe(true);
  });
  it("rejects questions and target-less chat", () => {
    expect(hasLooseEditSignal("What is the capital of France?")).toBe(false);
    expect(hasLooseEditSignal("tell me about the header")).toBe(false);
    expect(hasLooseEditSignal("thanks, that looks great")).toBe(false);
  });
});

describe("detectToollessRefusal", () => {
  const hits: Array<[string, string]> = [
    ["I don't have file tools active on this turn.", "dont-have-tools"],
    ["I don't have access to the workspace files right now.", "dont-have-access"],
    ["No tools are available in this chat, so I can't make that change.", "no-tools-available"],
    ["I can't edit files in this project from here.", "cant-access-files"],
    ["I'm unable to access the workspace in this turn.", "unable-to-use-files"],
  ];
  for (const [text, pattern] of hits) {
    it(`detects refusal: ${JSON.stringify(text)}`, () => {
      expect(detectToollessRefusal(text)?.pattern).toBe(pattern);
    });
  }

  it("detects a refusal that leads a longer reply", () => {
    const text =
      "I don't have file tools active on this turn. " +
      "You could open the theme settings and change the header colour there yourself, " +
      "or describe the shade you want and I can help you pick one.";
    expect(detectToollessRefusal(text)).not.toBeNull();
  });

  it("ignores a refusal buried deep in a substantive reply", () => {
    const filler = "The header is the top section of the page. ".repeat(20);
    const text = `${filler}I don't have file tools active on this turn.`;
    expect(text.length).toBeGreaterThan(700);
    expect(detectToollessRefusal(text)).toBeNull();
  });

  it("ignores substantive answers that mention tools without refusing", () => {
    expect(
      detectToollessRefusal("You can change the header colour in the theme settings — pick blue and save."),
    ).toBeNull();
    expect(detectToollessRefusal("The capital of France is Paris.")).toBeNull();
    expect(detectToollessRefusal("")).toBeNull();
  });
});

describe("detectContinuationEditIntent — follow-up turns inherit the edit", () => {
  const refusal = {
    role: "assistant",
    content: "I don't have file tools active on this turn, so I can't change that.",
  };
  const editAsk = {
    role: "user",
    content: "Yes please change the website's colors to blue now, in the project files.",
  };

  it("continuation after a dodge inherits execution", () => {
    expect(
      detectContinuationEditIntent("near me now", [editAsk, refusal])?.pattern,
    ).toBe("continuation-after-refusal");
    expect(detectContinuationEditIntent("yes do it", [editAsk, refusal])).not.toBeNull();
  });

  it("continuation after an unanswered edit ask inherits execution", () => {
    expect(
      detectContinuationEditIntent("do it now", [editAsk])?.pattern,
    ).toBe("continuation-after-edit-ask");
  });

  it("plain affirmation in ordinary chat does not reroute", () => {
    const history = [
      { role: "user", content: "What is the capital of France?" },
      { role: "assistant", content: "Paris." },
    ];
    expect(detectContinuationEditIntent("yes", history)).toBeNull();
    expect(detectContinuationEditIntent("ok thanks", history)).toBeNull();
  });

  it("questions and long messages never inherit", () => {
    expect(detectContinuationEditIntent("why not?", [editAsk, refusal])).toBeNull();
    expect(
      detectContinuationEditIntent(
        "yes and also tell me a long story about puppies please now",
        [editAsk, refusal],
      ),
    ).toBeNull();
  });
});
