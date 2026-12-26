import { describe, it, expect, vi } from "vitest";
import { detectDecisionIntent, processPotentialDecision } from "../decision-detector";

describe("detectDecisionIntent — default heuristic classifier", () => {
  it("classifies a clear standing ruling as explicit", async () => {
    const result = await detectDecisionIntent("From now on, no production deploy without my explicit approval.");
    expect(result.verdict).toBe("explicit");
  });

  it("classifies a 'that's final' statement as explicit", async () => {
    const result = await detectDecisionIntent("We're going with the hybrid board layout. That's final.");
    expect(result.verdict).toBe("explicit");
  });

  it("classifies a soft preference as ambiguous, not auto-captured", async () => {
    const result = await detectDecisionIntent("I think we should probably use dark mode by default.");
    expect(result.verdict).toBe("ambiguous");
  });

  it("classifies ordinary chat as none", async () => {
    const result = await detectDecisionIntent("What's the weather like today?");
    expect(result.verdict).toBe("none");
  });

  it("classifies a casual question about a past decision as none, not a new ruling", async () => {
    const result = await detectDecisionIntent("What did we decide about the board layout again?");
    expect(result.verdict).toBe("none");
  });
});

describe("processPotentialDecision — orchestration", () => {
  it("auto-captures an explicit ruling without any confirmation step", async () => {
    const capture = vi.fn().mockResolvedValue({ id: "mem_1", blocked: false, error: null });
    const result = await processPotentialDecision(
      "From now on, free-first providers only — no silent paid fallback.",
      "owner_1",
      "proj_1",
      { captureFn: capture },
    );

    expect(result.action).toBe("captured");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0]).toBe("From now on, free-first providers only — no silent paid fallback.");
  });

  it("returns a confirmation request for an ambiguous statement, without writing anything", async () => {
    const capture = vi.fn();
    const result = await processPotentialDecision("Let's probably keep it simple for now.", "owner_1", "proj_1", {
      captureFn: capture,
    });

    expect(result.action).toBe("needs_confirmation");
    expect(capture).not.toHaveBeenCalled();
    expect(result.confirmationPrompt).toBeTruthy();
  });

  it("does nothing for ordinary chat", async () => {
    const capture = vi.fn();
    const result = await processPotentialDecision("Can you show me the file list?", "owner_1", "proj_1", {
      captureFn: capture,
    });

    expect(result.action).toBe("none");
    expect(capture).not.toHaveBeenCalled();
  });

  it("uses an injected model-assisted classifier when provided, instead of the default heuristic", async () => {
    const classify = vi.fn().mockResolvedValue({ verdict: "explicit" as const, reason: "model said so" });
    const capture = vi.fn().mockResolvedValue({ id: "mem_2", blocked: false, error: null });
    const result = await processPotentialDecision("Some ambiguous-looking text the heuristic would miss.", "owner_1", "proj_1", {
      captureFn: capture,
      classifier: classify,
    });

    expect(classify).toHaveBeenCalledTimes(1);
    expect(result.action).toBe("captured");
  });

  it("confirming an ambiguous statement captures it with the original text", async () => {
    const capture = vi.fn().mockResolvedValue({ id: "mem_3", blocked: false, error: null });
    const pending = await processPotentialDecision("We'll probably stick with Supabase.", "owner_1", "proj_1", {
      captureFn: capture,
    });
    expect(pending.action).toBe("needs_confirmation");

    const confirmed = await pending.confirm!();
    expect(confirmed.action).toBe("captured");
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
