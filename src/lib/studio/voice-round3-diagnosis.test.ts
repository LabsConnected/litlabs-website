/**
 * Voice round-3 diagnosis — pinned facts (2026-12-22).
 *
 * Larry's round-2 retest: spoken "what's up" / "can you hear me"
 * transcribed and sent correctly, sat in Thinking ~15–20s, and settled
 * as "Cancelled." with the snag banner; Natasha never spoke. The
 * diagnosis established, in code:
 *
 *  1. Those greetings ARE simple-chat messages, but the fast lane was
 *     unreachable for them: the client sent an explicit provider pin
 *     for the default LiTT Auto selection (see the send() body tests
 *     in useCanonicalConversation.test.ts), and eligibility rejects
 *     any pin. The pinned body shape is pinned here from the server
 *     side so the eligibility half of the defect cannot regress
 *     silently.
 *  2. The conversation's cancelled history does NOT poison new turns:
 *     the route builds model history from completed messages only, and
 *     the resolver passes both greetings through unchanged even with
 *     this conversation's real history in front of it.
 *  3. A run can only persist as "cancelled" when the execution
 *     AbortSignal fired; its three sources (cancel endpoint, turn
 *     deadline, graceful shutdown) are distinguishable ONLY by the
 *     abort reason — which settlement logging used to discard.
 *     describeExecutionAbort is the discriminator the fix now logs.
 */
import { describe, expect, it } from "vitest";

import { isSimpleChatEligible } from "./simple-chat";
import {
  describeExecutionAbort,
  hardTimeoutError,
} from "./turn-deadline";
import { resolveTurn, type ConversationTurn } from "@/lib/litt-intelligence/turn-resolver";

// The body the client sent for EVERY send under the default LiTT Auto
// selection before the round-3 fix (provider/category/model composed
// from the litt-auto alias entry in studio-models.ts).
const PRE_FIX_AUTO_BODY = {
  provider: "gemini",
  category: "litt-alias",
  model: "gemini-flash-latest",
};

// The body the same selection sends once it is recognized as auto.
const AUTO_BODY = { provider: undefined, category: "auto", model: "gemini-flash-latest" };

describe("fast-lane eligibility for Larry's spoken greetings", () => {
  it("rejects the pre-fix pinned body — the lane was dead for default sends", () => {
    expect(isSimpleChatEligible("what's up", PRE_FIX_AUTO_BODY)).toBe(false);
    expect(isSimpleChatEligible("can you hear me", PRE_FIX_AUTO_BODY)).toBe(false);
  });

  it("accepts the auto body for both greetings", () => {
    expect(isSimpleChatEligible("what's up", AUTO_BODY)).toBe(true);
    expect(isSimpleChatEligible("can you hear me", AUTO_BODY)).toBe(true);
  });
});

describe("conversation-history factor (Denial Test conversation)", () => {
  // The history the route actually builds for a new turn in
  // ca25d1ca: listMessages filtered to status === "completed" (the
  // Dec-21 cancelled assistant turns never reach the resolver or the
  // model lanes). What remains is the build brief, the completed
  // replies, and the story ask whose own reply was cancelled.
  const history: ConversationTurn[] = [
    {
      role: "user",
      content:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    },
    {
      role: "assistant",
      content: "Done — I built the first version of your grooming site.",
    },
    {
      role: "user",
      content: "yes sir can you tell me a full story in detail of anything that's going on latest topic",
    },
  ];

  it("passes 'what's up' through unchanged — no brief is prepended", () => {
    const resolved = resolveTurn("what's up", history);
    expect(resolved.resolved).toBe("what's up");
    expect(resolved.confidence).toBe(1.0);
  });

  it("passes 'can you hear me' through unchanged", () => {
    const resolved = resolveTurn("can you hear me", history);
    expect(resolved.resolved).toBe("can you hear me");
    expect(resolved.confidence).toBe(1.0);
  });
});

describe("describeExecutionAbort — the cancelled-settlement discriminator", () => {
  it("identifies the turn deadline by its hard_timeout reason", () => {
    const controller = new AbortController();
    controller.abort(hardTimeoutError(90_000));
    const described = describeExecutionAbort(controller.signal);
    expect(described.abortKind).toBe("timeout");
    expect(described.abortReason).toContain("hard_timeout_90000ms");
  });

  it("identifies a cancel-endpoint abort (bare abort, AbortError reason)", () => {
    const controller = new AbortController();
    controller.abort();
    const described = describeExecutionAbort(controller.signal);
    expect(described.abortKind).toBe("user");
    expect(described.abortReason).toContain("AbortError");
  });

  it("identifies a graceful-shutdown abort by the signal in its reason", () => {
    const controller = new AbortController();
    controller.abort(new Error("Received SIGTERM — shutting down Studio executions"));
    const described = describeExecutionAbort(controller.signal);
    expect(described.abortKind).toBe("other");
    expect(described.abortReason).toContain("SIGTERM");
  });
});
