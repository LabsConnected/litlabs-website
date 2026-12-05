/**
 * Prose tool-intent detection (TRIO-DEFECT-DIAGNOSIS-2026-12-03, Defect A).
 *
 * The text-only V1 lane has no tools attached, and its system prompt
 * actively instructs narration ("I will use the browser to look that
 * up"). Models obey by ANNOUNCING a lookup or ASKING permission in
 * prose — "Sure, I'll look up the capital of France with a web search
 * and include the sources. May I proceed?" — and the turn then closed
 * as `completed` with no search ever run. The markup detector
 * (tool-call-markup.ts) cannot catch this: there is no markup, only
 * prose.
 *
 * This module recognizes that shape so completion paths can refuse to
 * settle it as a finished answer: the messages route either executes
 * the announced lookup for real (web_search) or fails the turn
 * honestly. "May I proceed?" is never a real permission gate —
 * web.search is readOnly / low-risk / always-allowed in the capability
 * registry — so a prose approval ask about a lookup is always a stall,
 * never a state the user can resume.
 *
 * Deliberately narrow: the announcement must BE the reply. A reply
 * that contains a real answer plus a trailing offer ("...Want me to
 * look up the menu too?") does not match — length caps and the
 * announcement/approval shapes below keep genuine answers, opinions,
 * and clarifying questions out.
 */

export type ProseToolIntentKind =
  /** "I'll look that up / search for that / fetch the latest …" */
  | "announced_lookup"
  /** "May I proceed? / Shall I search? / Want me to look it up?" */
  | "approval_ask"
  /** "I'll create / write / build …" with no deliverable in the reply */
  | "announced_action";

export interface ProseToolIntentHit {
  kind: ProseToolIntentKind;
  /** The tool the prose promised, when it can be identified. */
  tool: "web_search" | "generic";
  /** Short name of the pattern that fired (diagnostics/tests). */
  pattern: string;
}

/** Announcements must be the whole reply, not a phrase inside an answer. */
const MAX_ANNOUNCEMENT_CHARS = 600;
/** Bare action announcements ("I'll write it") only count when tiny. */
const MAX_BARE_ACTION_CHARS = 200;
/**
 * A lookup announcement only counts when it LEADS the reply. A real
 * answer with a trailing offer ("…I'll look up more detail if you
 * want") has the announcement hundreds of characters in — that is a
 * follow-up offer after an answer, not a stall.
 */
const MAX_ANNOUNCEMENT_LEAD_CHARS = 200;
/**
 * A bare approval ask ("May I proceed?") only counts as a stall when
 * the whole reply is short — the ask plus at most a brief announcement.
 */
const MAX_BARE_APPROVAL_CHARS = 320;

const LOOKUP_ANNOUNCEMENT_PATTERNS: ReadonlyArray<{
  name: string;
  re: RegExp;
}> = [
  {
    name: "will-look-up",
    re: /\bi(?:'ll| will)\s+(?:now\s+)?(?:look up|search|fetch|check online|google)\b/i,
  },
  {
    name: "let-me-look-up",
    re: /\blet me\s+(?:look up|search|fetch|check online|google)\b/i,
  },
  {
    name: "going-to-look-up",
    re: /\bi(?:'m| am)\s+going to\s+(?:look up|search|fetch|check online)\b/i,
  },
  {
    name: "will-search-with-web-search",
    re: /\b(?:look up|search|fetch)\b[^.?!]{0,80}\bwith a web search\b/i,
  },
  {
    name: "will-look-that-up",
    re: /\bi(?:'ll| will)\s+(?:now\s+)?look\s+(?:that|this|it)\s+up\b/i,
  },
  {
    name: "let-me-look-that-up",
    re: /\blet me\s+look\s+(?:that|this|it)\s+up\b/i,
  },
  // "Find out" is the same lookup promise in different words — the
  // FR-040 staging failure (2026-12-05) narrated "I'll find out for
  // you. May I proceed?", which none of the look-up patterns matched,
  // so the stall settled as a completed answer and the follow-up
  // "Yes, go ahead" had no detected stall to resume from.
  {
    name: "will-find-out",
    re: /\bi(?:'ll| will)\s+(?:now\s+)?find out\b/i,
  },
  {
    name: "let-me-find-out",
    re: /\blet me\s+find out\b/i,
  },
  {
    name: "going-to-find-out",
    re: /\bi(?:'m| am)\s+going to\s+find out\b/i,
  },
];

const LOOKUP_APPROVAL_PATTERNS: ReadonlyArray<{
  name: string;
  re: RegExp;
}> = [
  { name: "may-i-search", re: /\bmay i\s+(?:search|look up|look (?:that|this|it) up|fetch|check|find out)\b/i },
  { name: "shall-i-search", re: /\bshall i\s+(?:search|look up|look (?:that|this|it) up|fetch|check|find out)\b/i },
  { name: "should-i-search", re: /\bshould i\s+(?:search|look up|look (?:that|this|it) up|fetch|check|find out)\b/i },
  { name: "want-me-to-search", re: /\bwant me to\s+(?:search|look up|look (?:that|this|it) up|fetch|check|find out)\b/i },
];

/** Bare approval asks ("May I proceed?") — stalls only with lookup context. */
const BARE_APPROVAL_PATTERN =
  /\b(?:may i|shall i|can i|should i)\s+(?:proceed|continue|go ahead)\b|\bwant me to\s+(?:proceed|continue|go ahead)\b|\bplease confirm\b/i;
const LOOKUP_CONTEXT_PATTERN =
  /\b(?:web search|look up|look (?:that|this|it) up|search|fetch|find (?:that |it )?out|sources?|online|google)\b/i;

const ACTION_ANNOUNCEMENT_PATTERN =
  /\bi(?:'ll| will)\s+(?:now\s+)?(?:create|write|build|generate|update|edit|add|make)\b|\blet me\s+(?:create|write|build|generate)\b|\bi(?:'m| am)\s+going to\s+(?:create|write|build|generate)\b/i;

/**
 * Detect a reply that announces or permission-gates a tool action
 * instead of delivering an answer. Returns null for substantive
 * replies — including replies that merely OFFER a follow-up action
 * after answering.
 */
export function detectProseToolIntent(
  text: string,
): ProseToolIntentHit | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_ANNOUNCEMENT_CHARS) return null;

  for (const { name, re } of LOOKUP_ANNOUNCEMENT_PATTERNS) {
    const idx = trimmed.search(re);
    if (idx >= 0 && idx <= MAX_ANNOUNCEMENT_LEAD_CHARS) {
      return { kind: "announced_lookup", tool: "web_search", pattern: name };
    }
  }

  for (const { name, re } of LOOKUP_APPROVAL_PATTERNS) {
    if (re.test(trimmed)) {
      return { kind: "approval_ask", tool: "web_search", pattern: name };
    }
  }

  if (
    trimmed.length <= MAX_BARE_APPROVAL_CHARS &&
    BARE_APPROVAL_PATTERN.test(trimmed) &&
    LOOKUP_CONTEXT_PATTERN.test(trimmed)
  ) {
    return { kind: "approval_ask", tool: "web_search", pattern: "bare-approval-with-lookup-context" };
  }

  if (
    trimmed.length <= MAX_BARE_ACTION_CHARS &&
    ACTION_ANNOUNCEMENT_PATTERN.test(trimmed)
  ) {
    return { kind: "announced_action", tool: "generic", pattern: "bare-action-announcement" };
  }

  return null;
}
