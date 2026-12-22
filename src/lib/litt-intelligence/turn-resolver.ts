/**
 * Conversational Turn Resolver
 *
 * Expands ambiguous references in user messages using recent conversation
 * context. When a user says "fix that", "no the other one", "why aint it
 * the same as text", the resolver uses prior messages to produce a more
 * complete, self-contained message for the agent loop.
 *
 * This runs BEFORE the agent loop, as a pre-processing step.
 */

import "server-only";

import { isDeployOnlyInstruction } from "./deploy-intent";
import { detectProseToolIntent } from "./prose-tool-intent";

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface TurnResolverResult {
  /** The expanded/clarified message to feed to the agent loop */
  resolved: string;
  /** The original raw message */
  raw: string;
  /** Confidence score 0-1. Below threshold, suggest clarification. */
  confidence: number;
  /** If confidence is low, suggested clarifications to offer the user */
  clarifications?: string[];
}

// ─── Reference patterns that indicate the message needs resolution ───

const AMBIGUOUS_PATTERNS = [
  /\bit\b/i,
  /\bthat\b/i,
  /\bthis\b/i,
  /\bthe same (thing|one|as)\b/i,
  /\bthe other (one|thing)\b/i,
  /\bthe one before\b/i,
  /\bwhy\b/i,
  /\bhe\b/i,
  /\bshe\b/i,
  /\bthey\b/i,
  /\bthat shit\b/i,
  /\bthis shit\b/i,
  /\bmy shit\b/i,
  /\bno\b/i,
  /\bnah\b/i,
  /\bdont\b/i,
  /\bdon't\b/i,
  /\bnot that\b/i,
  /\bagain\b/i,
  /\bsame problem\b/i,
  /\bas before\b/i,
];

function isAmbiguous(message: string): boolean {
  const trimmed = message.trim();
  // Short messages are more likely to be references
  if (trimmed.length < 80) {
    return AMBIGUOUS_PATTERNS.some((p) => p.test(trimmed));
  }
  // Longer messages with explicit references
  return /\b(it|that|this|the same|the other)\b/i.test(trimmed) && trimmed.length < 200;
}

/**
 * Extract the most recent substantive topic from conversation history.
 * Looks at the last few user messages and assistant responses to identify
 * what "it" or "that" likely refers to.
 */
function extractRecentTopic(history: ConversationTurn[]): string | null {
  // Look at last 6 turns max
  const recent = history.slice(-6);
  if (recent.length === 0) return null;

  // Find the last user message with substantive content (before the current one)
  const lastUserMessages = recent
    .filter((t) => t.role === "user")
    .map((t) => t.content.trim())
    .filter((c) => c.length > 5);

  if (lastUserMessages.length === 0) return null;

  // The most recent substantive user message is the most likely referent
  const lastUser = lastUserMessages[lastUserMessages.length - 1];

  // If the last assistant message contains a question or suggestion,
  // the user's "it" or "that" likely refers to that
  const lastAssistant = [...recent].reverse().find((t) => t.role === "assistant");
  if (lastAssistant) {
    const assistantContent = lastAssistant.content;
    // Check if assistant mentioned specific things (files, errors, suggestions)
    const fileMention = assistantContent.match(/`([^`]+\.[a-z]+)`/);
    if (fileMention) return `the file \`${fileMention[1]}\``;

    const errorMention = assistantContent.match(/(?:error|problem|issue)[:\s]+([^\n.]{10,80})/i);
    if (errorMention) return `the error: ${errorMention[1]}`;
  }

  return lastUser;
}

/**
 * Build a resolved message by combining the raw message with context.
 */
function resolveMessage(
  raw: string,
  history: ConversationTurn[],
): TurnResolverResult {
  const trimmed = raw.trim();

  // ACC-05: a deploy-only instruction is self-contained — "this
  // project" names the project already in context, not a reference
  // for the resolver to expand. Expanding it appended the previous
  // (often EDIT) request as the message's "topic", and the agent
  // loop's deploy-only classifier then judged the topic's verbs
  // instead of the user's ask: the product's own Deploy… draft
  // reached the loop as a mixed edit+deploy and rewrote files before
  // publishing (Acceptance Run 1 on 8935b2a9). Deploy asks pass
  // through exactly as written.
  if (isDeployOnlyInstruction(trimmed)) {
    return { resolved: trimmed, raw: trimmed, confidence: 1.0 };
  }

  // Not ambiguous — return as-is with high confidence
  if (!isAmbiguous(trimmed)) {
    return { resolved: trimmed, raw: trimmed, confidence: 1.0 };
  }

  const topic = extractRecentTopic(history);

  if (!topic) {
    // Ambiguous but no history to resolve from
    return {
      resolved: trimmed,
      raw: trimmed,
      confidence: 0.3,
      clarifications: undefined,
    };
  }

  // Build the expanded message
  // Different expansion strategies based on the type of ambiguity

  // "why" questions — expand to include the topic being questioned
  if (/^why\b/i.test(trimmed) && trimmed.length < 60) {
    const expanded = `${trimmed} — in the context of: ${topic}`;
    return { resolved: expanded, raw: trimmed, confidence: 0.85 };
  }

  // "no" / "nah" / "not that" — user is correcting a previous suggestion
  if (/^(no|nah|not that|nope)\b/i.test(trimmed)) {
    const expanded = `Regarding ${topic}: ${trimmed}. Please reconsider and try a different approach.`;
    return { resolved: expanded, raw: trimmed, confidence: 0.75 };
  }

  // "same problem" / "as before" / "again" — recurring issue
  if (/(same problem|as before|again|same thing)/i.test(trimmed)) {
    const expanded = `I'm experiencing the same issue as before with: ${topic}. ${trimmed}`;
    return { resolved: expanded, raw: trimmed, confidence: 0.88 };
  }

  // "fix that" / "fix that shit" / "fix it" — reference to previous topic
  if (/(fix|repair|resolve|handle)\b.*(it|that|this|that shit|this shit)/i.test(trimmed)) {
    const expanded = `${trimmed} — referring to: ${topic}`;
    return { resolved: expanded, raw: trimmed, confidence: 0.82 };
  }

  // "make this better" / "make it better" — vague improvement request
  if (/make\b.*(it|this|that)\b.*(better|good|nice|work)/i.test(trimmed)) {
    const expanded = `${trimmed} — referring to: ${topic}`;
    return { resolved: expanded, raw: trimmed, confidence: 0.80 };
  }

  // "dont" / "don't" — correction
  if (/^(dont|don't)\b/i.test(trimmed)) {
    const expanded = `Regarding ${topic}: ${trimmed}.`;
    return { resolved: expanded, raw: trimmed, confidence: 0.78 };
  }

  // Generic "it" / "that" / "this" references
  if (/\b(it|that|this)\b/i.test(trimmed) && trimmed.length < 80) {
    const expanded = `${trimmed} — referring to: ${topic}`;
    return { resolved: expanded, raw: trimmed, confidence: 0.72 };
  }

  // Long messages that matched no strategy above are self-contained:
  // the fallback must not prepend a prior request to them. Production
  // evidence (2026-12-21, run 1da4c37c): a spoken 86-char creative
  // request — "yes sir can you tell me a full story in detail of
  // anything that's going on latest topic" — contains "that" only as
  // a relative pronoun, matched no expansion strategy, and the
  // fallback prepended the project's original build brief as
  // "[Context: …]". Every downstream gate then judged the INJECTED
  // text: the kernel classified the turn build/execution and the
  // deterministic compose precompute fired on the brief's words,
  // producing a site.compose approval card for a story request. The
  // resolver's expansions exist for short referential fragments
  // (every strategy above is one); a full-length message carries its
  // own intent and passes through as written.
  if (trimmed.length >= 80) {
    return { resolved: trimmed, raw: trimmed, confidence: 1.0 };
  }

  // Fallback: prepend context
  const expanded = `[Context: ${topic.slice(0, 100)}] ${trimmed}`;
  return { resolved: expanded, raw: trimmed, confidence: 0.65 };
}

/**
 * Main entry point. Resolves ambiguous references in the user's message
 * using conversation history.
 *
 * @param message The raw user message
 * @param history Prior conversation turns (oldest first)
 * @returns Resolved message with confidence score
 */
export function resolveTurn(
  message: string,
  history: ConversationTurn[],
): TurnResolverResult {
  return resolveMessage(message, history);
}

// ─── Affirmation → stalled lookup recovery (Defect A) ─────────────

const AFFIRMATION_PATTERN =
  /^(yes|yeah|yep|sure|ok|okay|go ahead|proceed|do it|go for it|please do|sounds good|yes please|go|continue)$/i;

/**
 * A message is a bare affirmation when it is one affirmation phrase or
 * a comma/"and" chain of them ("Yes, go ahead", "Sure, proceed").
 * Anything with additional content is a real instruction, not a yes.
 */
function isAffirmation(message: string): boolean {
  const t = message.trim().replace(/[.!]+$/, "");
  if (AFFIRMATION_PATTERN.test(t)) return true;
  const parts = t
    .split(/,|\band\b/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 1 && parts.every((p) => AFFIRMATION_PATTERN.test(p));
}

/**
 * Recover the target of a bare affirmation that follows a STALLED
 * lookup. The production failure (Defect A): turn 1 ended "completed"
 * on a narration ("I'll look up X… May I proceed?"), so no paused run
 * exists for turn 2's "Yes, go ahead" to resume — the affirmation is
 * meaningless to every downstream resolver and the lookup never runs.
 *
 * When the current message is a short affirmation AND the most recent
 * assistant turn is a prose tool-intent stall that ANNOUNCED A WEB
 * SEARCH (prose-tool-intent.ts), return the most recent substantive
 * USER turn before that stall — the original question — so the caller
 * can execute that announced search for real
 * (executeAnnouncedWebSearch). The recovery is legitimate precisely
 * because the search was announced in the prior turn and the user just
 * approved it; it is NOT an unprompted fast-path firing. Stalls that
 * announced a generic action (no search was promised) return null:
 * the affirmation belongs to the agent lanes, which can act on it
 * with full context. Returns null in every other case (ordinary
 * affirmations after real answers are untouched).
 */
export function resolveAffirmationToolTarget(
  message: string,
  history: ConversationTurn[],
): string | null {
  const trimmed = message.trim();
  if (trimmed.length > 40 || !isAffirmation(trimmed)) return null;
  if (!history || history.length === 0) return null;

  // The most recent assistant turn must be the stall. (History may or
  // may not already include the current user message — scan from the
  // end either way.)
  let assistantIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "assistant") {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return null;
  const stall = detectProseToolIntent(history[assistantIdx].content);
  if (!stall || stall.tool !== "web_search") return null;

  // The original ask is the most recent substantive user turn before
  // the stall (skipping any earlier bare affirmations).
  for (let i = assistantIdx - 1; i >= 0; i--) {
    const turn = history[i];
    if (turn.role !== "user") continue;
    const content = turn.content.trim();
    if (content.length < 8) continue;
    if (isAffirmation(content)) continue;
    return turn.content;
  }
  return null;
}
