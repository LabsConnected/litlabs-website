import { captureDecision } from "./memory-service";
import type { AgentSlug } from "./types";

/**
 * Brain V1 Slice 1 — decision detection.
 *
 * Larry's resolution (2026-12-25): model-assisted intent detection, with a
 * confirmation step for ambiguous statements; explicit rulings are captured
 * automatically, without a confirmation round-trip.
 *
 * `classify` is the seam for that model call. No reusable "ask the model a
 * classification question" helper exists anywhere else in this codebase yet
 * (checked: src/lib/litt-kernel/intent-router.ts's own comment says exactly
 * this — "Ambiguous cases fall back to a lightweight LLM call (not
 * implemented in Phase 1)"). Wiring an actual provider call here, untested
 * against a real key from this environment, would be guessing at both the
 * provider choice and its failure behavior — so the default classifier below
 * is a deterministic, free, fully-tested heuristic that implements the
 * three-way policy correctly today, with `classify` ready to take a real
 * model call as a drop-in replacement once one is confirmed. Flagging this
 * rather than faking an integration that can't be verified from here.
 */

export type DecisionVerdict = "explicit" | "ambiguous" | "none";

export interface DecisionClassification {
  verdict: DecisionVerdict;
  reason: string;
}

export type DecisionClassifier = (message: string) => Promise<DecisionClassification>;

// Strong, unambiguous ruling language — a statement using one of these reads
// as a deliberate standing decision, not a passing preference. Kept
// deliberately narrow: this codebase has already shipped and then had to
// fix an over-broad bare-keyword intent matcher once (2026-12-16, capability
// planner), so new keyword matching here stays conservative on purpose.
const EXPLICIT_PATTERNS: RegExp[] = [
  /\bfrom now on\b/i,
  /\bgoing forward\b/i,
  /\bi(?:'ve| have)? decided\b/i,
  /\bthat'?s final\b/i,
  /\bthe (?:rule|standing rule|decision) is\b/i,
  /\bstanding rule\b/i,
  /\bno more \w+/i,
  /\bnever \w+ again\b/i,
  /\balways \w+/i,
  /\b(?:this is |)approved\b/i,
  /\bpermanent(?:ly)? (?:hold|ban|park(?:ed)?)\b/i,
];

// Decision-adjacent but softer language — worth asking about, never worth
// silently writing as a standing ruling or silently ignoring either.
const AMBIGUOUS_PATTERNS: RegExp[] = [
  /\b(?:i|we)(?:'d| would|'ll| will)?\s*(?:probably|maybe|perhaps|i think)\b/i,
  /\blet'?s (?:go with|use|do|try|stick with|keep)\b/i,
  /\bi (?:prefer|want|think we should)\b/i,
  /\bwe should (?:always|never)\b/i,
  /\bplease (?:don'?t|never|always)\b/i,
  /\bstick with\b/i,
  /\bkeep (?:it|this) as\b/i,
  /\bdon'?t (?:change|touch)\b/i,
  /\bfor now\b/i,
];

// A question about a past decision is not a new ruling — "what did we decide
// about X" must never be captured as if it were a fresh decision.
const QUESTION_PATTERN = /\?\s*$|^\s*(?:what|did|do|does|is|are|was|were|how|why|when)\b/i;

export async function detectDecisionIntent(message: string): Promise<DecisionClassification> {
  if (QUESTION_PATTERN.test(message.trim())) {
    return { verdict: "none", reason: "reads as a question about past state, not a new ruling" };
  }
  if (EXPLICIT_PATTERNS.some((p) => p.test(message))) {
    return { verdict: "explicit", reason: "matched explicit ruling language" };
  }
  if (AMBIGUOUS_PATTERNS.some((p) => p.test(message))) {
    return { verdict: "ambiguous", reason: "matched decision-adjacent but non-definitive language" };
  }
  return { verdict: "none", reason: "no decision-like language detected" };
}

export interface ProcessDecisionOptions {
  agentSlug?: AgentSlug;
  conversationId?: string;
  classifier?: DecisionClassifier;
  /** Test seam — defaults to captureDecision from memory-service.ts. */
  captureFn?: typeof captureDecision;
}

export interface ProcessDecisionResult {
  action: "captured" | "needs_confirmation" | "none";
  reason: string;
  memoryId?: string | null;
  confirmationPrompt?: string;
  /** Present only when action === "needs_confirmation". Writes the original text as a decision. */
  confirm?: () => Promise<ProcessDecisionResult>;
}

/**
 * Classify a chat message and, per the verdict, either auto-capture it as a
 * decision, return a confirmation request for the caller to surface to the
 * user, or do nothing.
 */
export async function processPotentialDecision(
  message: string,
  ownerId: string,
  projectId: string,
  options: ProcessDecisionOptions = {},
): Promise<ProcessDecisionResult> {
  const classify = options.classifier ?? detectDecisionIntent;
  const capture = options.captureFn ?? captureDecision;
  const classification = await classify(message);

  const doCapture = async (): Promise<ProcessDecisionResult> => {
    const result = await capture(message, ownerId, projectId, {
      scopeStatement: classification.reason,
      agentSlug: options.agentSlug,
      conversationId: options.conversationId,
    });
    return { action: "captured", reason: classification.reason, memoryId: result.id };
  };

  if (classification.verdict === "explicit") {
    return doCapture();
  }

  if (classification.verdict === "ambiguous") {
    return {
      action: "needs_confirmation",
      reason: classification.reason,
      confirmationPrompt: `This sounds like it might be a standing decision: "${message}" — should I remember it as one?`,
      confirm: doCapture,
    };
  }

  return { action: "none", reason: classification.reason };
}
