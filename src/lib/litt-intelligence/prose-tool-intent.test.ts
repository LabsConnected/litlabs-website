import { describe, expect, it } from "vitest";
import { detectProseToolIntent } from "./prose-tool-intent";

describe("detectProseToolIntent (Defect A)", () => {
  it("catches the production incident reply verbatim", () => {
    const hit = detectProseToolIntent(
      "Sure, I'll look up the capital of France with a web search and include the sources. May I proceed?",
    );
    expect(hit).not.toBeNull();
    expect(hit!.tool).toBe("web_search");
  });

  it("catches lookup announcements", () => {
    expect(detectProseToolIntent("I'll search for the latest GPU prices and report back.")?.kind).toBe(
      "announced_lookup",
    );
    expect(detectProseToolIntent("Let me look that up for you.")?.tool).toBe("web_search");
    expect(detectProseToolIntent("I'll look that up for you.")?.kind).toBe("announced_lookup");
    expect(detectProseToolIntent("I'm going to fetch the current exchange rate.")?.kind).toBe(
      "announced_lookup",
    );
  });

  it("catches lookup approval asks", () => {
    expect(detectProseToolIntent("May I search for that?")?.kind).toBe("approval_ask");
    expect(detectProseToolIntent("Shall I look that up?")?.kind).toBe("approval_ask");
    expect(detectProseToolIntent("Want me to check online?")?.tool).toBe("web_search");
  });

  it("catches a bare proceed ask attached to a lookup announcement", () => {
    const hit = detectProseToolIntent(
      "I can search the web for the current exchange rate. May I proceed?",
    );
    expect(hit?.kind).toBe("approval_ask");
    expect(hit?.tool).toBe("web_search");
  });

  it("catches 'find out' lookup announcements and approval asks (FR-040)", () => {
    // The FR-040 staging narration: a find-out promise plus a bare
    // proceed ask matched NO pattern before this extension, so the
    // stall settled as a completed answer and the user's "Yes, go
    // ahead" had no detected stall to resume from.
    const hit = detectProseToolIntent("I'll find out for you. May I proceed?");
    // The announcement pattern leads the reply, so it classifies as an
    // announced lookup (same as the production incident reply) — the
    // guard treats both kinds identically: execute the announced
    // search for real.
    expect(hit?.kind).toBe("announced_lookup");
    expect(hit?.tool).toBe("web_search");
    expect(detectProseToolIntent("Let me find out what the capital of France is.")?.kind).toBe(
      "announced_lookup",
    );
    expect(detectProseToolIntent("I'll find out and let you know.")?.tool).toBe("web_search");
    expect(detectProseToolIntent("I'm going to find out for you.")?.kind).toBe(
      "announced_lookup",
    );
    expect(detectProseToolIntent("May I find out for you?")?.kind).toBe("approval_ask");
    expect(detectProseToolIntent("Want me to find out?")?.tool).toBe("web_search");
    // Bare proceed ask whose only lookup context is a find-out promise.
    expect(
      detectProseToolIntent("I can find that out for you. May I proceed?")?.kind,
    ).toBe("approval_ask");
  });

  it("returns null for a substantive answer that merely mentions finding out", () => {
    // "Find out" as ordinary prose inside a real answer is not an
    // announcement: no first-person promise, no approval ask.
    expect(
      detectProseToolIntent(
        "The Paris–Lyon TGV takes about two hours. You can find out train " +
          "times on the operator's website, and tickets are usually cheapest " +
          "when booked a few weeks ahead.",
      ),
    ).toBeNull();
  });

  it("catches a bare action announcement with no deliverable", () => {
    const hit = detectProseToolIntent("I'll create the file for you now.");
    expect(hit?.kind).toBe("announced_action");
    expect(hit?.tool).toBe("generic");
  });

  it("returns null for a substantive answer", () => {
    expect(detectProseToolIntent("The capital of France is Paris.")).toBeNull();
    expect(
      detectProseToolIntent(
        "Paris is the capital of France. It is also the country's largest city, " +
          "home to the Eiffel Tower and the Louvre, and it has been a major centre " +
          "of finance, diplomacy, culture, and commerce since the 17th century.",
      ),
    ).toBeNull();
  });

  it("returns null for a bare approval ask with no lookup context", () => {
    // A plan check-in is a legitimate conversational reply — the V1
    // guard must not fail it.
    expect(
      detectProseToolIntent("Here's the plan for the landing page. Shall I proceed?"),
    ).toBeNull();
  });

  it("returns null for opinions and clarifying questions", () => {
    expect(detectProseToolIntent("I recommend a dark background. How does that sound?")).toBeNull();
    expect(detectProseToolIntent("Which file should I update?")).toBeNull();
    expect(detectProseToolIntent("")).toBeNull();
  });

  it("returns null when a lookup announcement trails a substantive reply", () => {
    // A real answer with a trailing follow-up offer is not a stall:
    // the announcement sits hundreds of characters in, past the lead
    // window, even though the reply is under the total-length cap.
    const reply =
      "The French Revolution began in 1789 and reshaped European politics. " +
      "Its causes included fiscal crisis, food shortages, and Enlightenment ideas. " +
      "The Estates-General convened in May 1789 for the first time since 1614. " +
      "On July 14, crowds stormed the Bastille, a fortress-prison in Paris. " +
      "The Declaration of the Rights of Man followed in August. " +
      "The monarchy was abolished in 1792 and Louis XVI was executed in 1793. " +
      "The Reign of Terror under Robespierre lasted until 1794. " +
      "Napoleon seized power in 1799, ending the revolutionary decade. " +
      "I'll look up more detail if you want.";
    expect(reply.length).toBeLessThan(600);
    expect(detectProseToolIntent(reply)).toBeNull();
    // And past the total-length cap, announcements never count at all.
    expect(detectProseToolIntent(reply + " The revolutionary wars then spread across Europe for another two decades, drawing in every major power.")).toBeNull();
  });
});
