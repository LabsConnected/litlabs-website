import { describe, it, expect } from "vitest";
import { resolveAffirmationToolTarget, resolveTurn, type ConversationTurn } from "./turn-resolver";

describe("Turn Resolver", () => {
  it("returns non-ambiguous messages as-is with high confidence", () => {
    const result = resolveTurn("Build me a landing page with a hero section", []);
    expect(result.resolved).toBe("Build me a landing page with a hero section");
    expect(result.confidence).toBe(1.0);
  });

  it("expands 'why' questions using conversation context", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "Why aren't voice and text the same?" },
      { role: "assistant", content: "Voice uses Gemini Live, text uses LiTT Runtime." },
    ];
    const result = resolveTurn("why aint it the same as text", history);
    expect(result.resolved).toContain("why aint it the same as text");
    expect(result.resolved).toContain("Why aren't voice and text the same?");
    expect(result.confidence).toBeGreaterThan(0.8);
  });

  it("expands 'fix that' references", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "My mobile dashboard looks bad" },
      { role: "assistant", content: "I see the issue in `MobileDashboard.tsx`. The layout is broken." },
    ];
    const result = resolveTurn("fix that shit", history);
    expect(result.resolved).toContain("fix that shit");
    expect(result.resolved).toContain("MobileDashboard");
    expect(result.confidence).toBeGreaterThan(0.7);
  });

  it("expands 'no the other one' corrections", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "Make the button blue" },
      { role: "assistant", content: "I made the header button blue." },
    ];
    const result = resolveTurn("no the other one", history);
    expect(result.resolved).toContain("Make the button blue");
    expect(result.confidence).toBeGreaterThan(0.7);
  });

  it("expands 'same problem as before'", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "The build is failing with a type error" },
      { role: "assistant", content: "Fixed the type error in utils.ts." },
    ];
    const result = resolveTurn("same problem as before", history);
    expect(result.resolved).toContain("type error");
    expect(result.confidence).toBeGreaterThan(0.8);
  });

  it("returns low confidence when ambiguous but no history", () => {
    const result = resolveTurn("fix it", []);
    expect(result.confidence).toBeLessThan(0.5);
  });

  it("does not expand long, self-contained messages", () => {
    const longMsg = "Can you scan my repository and tell me what the architecture looks like? I want to understand the data flow.";
    const result = resolveTurn(longMsg, []);
    expect(result.resolved).toBe(longMsg);
    expect(result.confidence).toBe(1.0);
  });

  it("run 1da4c37c: a long conversational request containing 'that' is not annotated with a prior build brief", () => {
    // Production, 2026-12-21: this spoken story request (86 chars,
    // "that" only as a relative pronoun) matched no expansion
    // strategy, and the fallback prepended the project's build brief
    // as "[Context: …]" — the kernel then classified the turn as a
    // build and the deterministic composer produced a site.compose
    // approval card for a story request.
    const story = "yes sir can you tell me a full story in detail of anything that's going on latest topic";
    const history: ConversationTurn[] = [
      {
        role: "user",
        content:
          "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
      },
      { role: "assistant", content: "Done — I built your page and it is written in your project." },
    ];
    const result = resolveTurn(story, history);
    expect(result.resolved).toBe(story);
    expect(result.confidence).toBe(1.0);
  });

  it("expands 'make this better' with context", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "Create a hero section for my landing page" },
      { role: "assistant", content: "I created a hero section with a gradient background." },
    ];
    const result = resolveTurn("make this better", history);
    expect(result.resolved).toContain("hero section");
    expect(result.confidence).toBeGreaterThan(0.7);
  });

  it("ACC-05: never expands a deploy-only instruction — 'this project' is the project in context, not a reference to resolve", () => {
    // Acceptance Run 1 on 8935b2a9: "Deploy this project to a live
    // public URL" (the Code Deploy… draft) contains "this" and is under
    // 80 chars, so the generic rule appended the previous EDIT request
    // as its "topic" — and the agent loop's deploy-only classifier then
    // saw the edit's verbs and let the deploy run rewrite files. A
    // deploy instruction is self-contained: it goes to the loop
    // exactly as the user (or the product's own button) wrote it.
    const history: ConversationTurn[] = [
      { role: "user", content: "Rename the menu item 'Chocolate Chip Cookie' to 'Midnight Chocolate Croissant', keep the price and description the same" },
      { role: "assistant", content: "Renamed." },
    ];
    for (const draft of ["Deploy this project to a live public URL", "Deploy this project", "Deploy this project to production"]) {
      const result = resolveTurn(draft, history);
      expect(result.resolved).toBe(draft);
      expect(result.confidence).toBe(1.0);
    }
    // A mixed ask is NOT deploy-only, so it still resolves normally
    // (and the loop's classifier still sees its content verbs).
    const mixed = resolveTurn("Rename the cookie and deploy it", history);
    expect(mixed.resolved).toContain("Rename the cookie");
  });

  it("expands 'dont' corrections", () => {
    const history: ConversationTurn[] = [
      { role: "user", content: "Add a sidebar to the dashboard" },
      { role: "assistant", content: "I added a sidebar with navigation links." },
    ];
    const result = resolveTurn("dont open image just make it here", history);
    expect(result.resolved).toContain("sidebar");
    expect(result.confidence).toBeGreaterThan(0.7);
  });
});

describe("resolveAffirmationToolTarget (Defect A)", () => {
  const stalledHistory: ConversationTurn[] = [
    { role: "user", content: "What is the capital of France?" },
    {
      role: "assistant",
      content:
        "Sure, I'll look up the capital of France with a web search and include the sources. May I proceed?",
    },
  ];

  it("recovers the original question behind an affirmation after a stalled lookup", () => {
    expect(resolveAffirmationToolTarget("Yes, go ahead", stalledHistory)).toBe(
      "What is the capital of France?",
    );
    expect(resolveAffirmationToolTarget("yes", stalledHistory)).toBe(
      "What is the capital of France?",
    );
    expect(resolveAffirmationToolTarget("Sure", stalledHistory)).toBe(
      "What is the capital of France?",
    );
  });

  it("recovers the original question behind an affirmation after a 'find out' stall (FR-040)", () => {
    // The find-out narration was not a detected stall before the
    // prose-tool-intent extension, so this recovery returned null and
    // "Yes, go ahead" reached the lanes as a bare affirmation — the
    // model repeated its intent and the question was never answered.
    const findOutStall: ConversationTurn[] = [
      { role: "user", content: "What is the capital of France?" },
      { role: "assistant", content: "I'll find out for you. May I proceed?" },
    ];
    expect(resolveAffirmationToolTarget("Yes, go ahead", findOutStall)).toBe(
      "What is the capital of France?",
    );
    expect(resolveAffirmationToolTarget("yes", findOutStall)).toBe(
      "What is the capital of France?",
    );
  });

  it("returns null when the stall announced a generic action, not a search", () => {
    // No search was promised, so there is no announced search for the
    // affirmation to approve — it belongs to the agent lanes.
    const actionStall: ConversationTurn[] = [
      { role: "user", content: "Build me a landing page for my bakery" },
      { role: "assistant", content: "I'll create that landing page for you." },
    ];
    expect(resolveAffirmationToolTarget("Yes, go ahead", actionStall)).toBeNull();
  });

  it("returns null when the previous assistant turn actually answered", () => {
    const answered: ConversationTurn[] = [
      { role: "user", content: "What is the capital of France?" },
      { role: "assistant", content: "The capital of France is Paris." },
    ];
    expect(resolveAffirmationToolTarget("Yes, go ahead", answered)).toBeNull();
  });

  it("returns null for a non-affirmation message", () => {
    expect(resolveAffirmationToolTarget("What is the capital of Germany?", stalledHistory)).toBeNull();
    expect(resolveAffirmationToolTarget("Tell me more about Paris", stalledHistory)).toBeNull();
  });

  it("returns null with no history or no prior user question", () => {
    expect(resolveAffirmationToolTarget("Yes", [])).toBeNull();
    expect(
      resolveAffirmationToolTarget("Yes", [
        { role: "assistant", content: "I'll look that up. May I proceed?" },
      ]),
    ).toBeNull();
  });
});
