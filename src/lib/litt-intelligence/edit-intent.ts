/**
 * Edit-intent + toolless-refusal detection (FR-075, walkthrough item 4).
 *
 * The Studio messages route sends a turn to the V1 text-only lane when
 * the kernel classifier reports requiresExecution:false. The kernel's
 * verb×target matrix still false-negatives on plain-worded style edits
 * whose verb sits outside the matrix — "make the header blue",
 * "make it blue", "set the background to dark", "turn the hero green"
 * all classify as create/think with requiresExecution:false (verified
 * against classifyIntent). The turn then reaches a lane whose model is
 * honestly told NO tools are attached (TOOLLESS_TEXT_LANE_DIRECTIVE),
 * so it replies "I don't have file tools active on this turn" — and
 * that refusal settled as a completed answer: the markup guard cannot
 * see it (no markup), and the prose guard cannot see it (it matches
 * announcements and approval asks, not refusals).
 *
 * Two deterministic layers, mirroring the existing defenses:
 *
 *   1. detectClearEditIntent — a CONSERVATIVE pre-lane signal. When it
 *      fires, the messages route forces the execution lane exactly
 *      like the deterministic-codegen pin: V2 when a verified
 *      workspace exists, the coded TOOL_EXECUTION_UNAVAILABLE refusal
 *      when it does not — never a tool-less chat turn. The pattern set
 *      deliberately covers only the kernel's holes (make/set/turn/
 *      paint/colour/swap/move verbs against page-part targets, value
 *      assignments to anaphoric targets, desire+part+value) and is
 *      vetoed by question/discussion frames, capability questions, and
 *      past-tense narrative, so genuine questions keep the text lane's
 *      honest-answer behaviour (FR-040).
 *
 *   2. detectToollessRefusal — defence in depth at V1 finalization.
 *      If a missed edit request still draws a no-tools refusal in the
 *      text lane, the refusal's own shape is detectable; paired with a
 *      loose edit signal in the user's message, the route retries the
 *      turn as a V2 execution (the same one-shot re-route the markup
 *      guard uses) instead of delivering the refusal.
 */

// ─── Shared vocabulary ──────────────────────────────────────────────

/**
 * Page-part targets for the make/turn family. Bare "page" and "text"
 * are excluded here on purpose: "turn the page" (reading) and similar
 * idioms must not reroute. The full list below keeps them for the
 * set/paint/swap family, whose verbs carry no such idiom.
 */
const PAGE_PART_SAFE =
  "(?:website|web\\s?site|web\\s?app|web\\s?page|homepage|home\\s?page|landing\\s?page|site|header|footer|nav|navigation|menu|section|hero|banner|heading|headline|title|tagline|background|theme|palette|font|layout|sidebar|logo|button|cta)";

/** Page-part targets for the set/paint/colour/swap/move family. */
const PAGE_PART_FULL =
  "(?:website|web\\s?site|web\\s?app|web\\s?page|homepage|home\\s?page|landing\\s?page|page|site|header|footer|nav|navigation|menu|section|hero|banner|heading|headline|title|tagline|background|theme|palette|font|layout|sidebar|logo|button|cta|copy|text|paragraph|image|photo|picture)";

/** Styling values an edit can assign — colour names and comparatives. */
const VALUE =
  "(?:blue|red|green|black|white|grey|gray|orange|purple|pink|yellow|brown|gold|silver|teal|navy|maroon|beige|cream|ivory|charcoal|magenta|cyan|turquoise|lavender|olive|coral|salmon|indigo|violet|dark|darker|light|lighter|bright|brighter|pale|pastel|bigger|smaller|larger|wider|narrower|taller|shorter|bolder|thinner|thicker)";

// ─── Vetoes (shared discussion discipline with the kernel) ──────────

const OPENING_FILLER =
  "(?:so|ok|okay|hey|hi|hello|now|well|please|actually|just)[,!.]?\\s+";

/**
 * Question/discussion openings. A prompt that OPENS by asking is chat:
 * "how do I change the header color?", "should I make the header
 * blue?", "what colour is the header?". Anchored like the kernel's
 * mutation-pattern guards so a command later in the message is not
 * vetoed by a question word inside its description.
 */
const QUESTION_OPENING = new RegExp(
  `^\\s*(?:${OPENING_FILLER})*` +
    "(?:how|what|why|when|where|which|who|explain|describe|tell\\s+me|show\\s+me\\s+how|should\\s+(?:i|we)|can\\s+i|do\\s+i|is\\s+it|would\\s+it|do\\s+you\\s+think)\\b",
  "i",
);

/**
 * A trailing "?" usually means the prompt is ASKING — unless it opens
 * with a direct polite command ("can you make the header blue?"),
 * where the mark is courtesy. Mirrors the intent router's
 * POLITE_COMMAND discipline.
 */
const POLITE_COMMAND = new RegExp(
  `^\\s*(?:${OPENING_FILLER})*` +
    "(?:(?:can|could)\\s+you\\s+(?:please\\s+)?|please\\s+)" +
    "(?:make|set|change|edit|update|turn|paint|colou?r|swap|move|add|remove|fix)\\b",
  "i",
);

function isDiscussionForm(message: string): boolean {
  if (QUESTION_OPENING.test(message)) return true;
  return message.trimEnd().endsWith("?") && !POLITE_COMMAND.test(message);
}

/**
 * Questions ABOUT the assistant's abilities — "can you edit files?",
 * "do you have file tools?", "what tools do you have?" — are chat
 * about capabilities, never edit requests, even though they name edit
 * verbs and file nouns. The objects here are generic (files, code,
 * the workspace, tools); a concrete page-part target ("can you edit
 * the header?") is a polite command and is NOT matched.
 */
const CAPABILITY_QUESTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bdo you have\b[^.!?]{0,40}\b(?:tools?|file access|workspace access)\b/i,
  /\bwhat tools\b/i,
  /\bare (?:file )?tools (?:available|active|enabled)\b/i,
  /\b(?:can|could|are)\s+you\s+(?:able\s+to\s+)?(?:edit|change|modify|write|access|update)\b[^.!?]{0,30}\b(?:files?|code|the workspace|my files)\b/i,
  /\bcan you\s+(?:actually\s+)?(?:edit|change|modify|write|access)\s+(?:files?|code)\s*\??\s*$/i,
];

export function isToolCapabilityQuestion(message: string): boolean {
  return CAPABILITY_QUESTION_PATTERNS.some((re) => re.test(message));
}

/**
 * Past-tense first-person narrative openings — "I edited my profile
 * yesterday", "I changed the header last week". A narrative sentence
 * is dropped before scanning; a message that is ONLY narrative scans
 * as empty and cannot fire. Present-tense commands in later sentences
 * ("I edited the header yesterday. Make it blue now.") still scan.
 */
const PAST_NARRATIVE_OPENING =
  /^\s*(?:i|we)\s+(?:just\s+|already\s+)?(?:edited|changed|updated|modified|redesigned|restyled|renamed|replaced|removed|deleted|added|fixed|made)\b/i;

function scannableText(message: string): string {
  const sentences = message.split(/(?<=[.!?])\s+/);
  let rest = sentences;
  while (rest.length > 0 && PAST_NARRATIVE_OPENING.test(rest[0])) {
    rest = rest.slice(1);
  }
  return rest.join(" ");
}

// ─── Layer 1: clear edit intent (pre-lane reroute signal) ───────────

export interface EditIntentHit {
  /** Short name of the pattern that fired (diagnostics/tests). */
  pattern: string;
}

const CLEAR_EDIT_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    // "change the website's colors to blue now, in the project files",
    // "make the colors blue", "update the site theme to dark" — the
    // exact plain-words forms Larry used live. The old matrix required
    // a page-part immediately in the make/turn family and missed the
    // possessive/style-noun construction entirely.
    name: "change-style-value",
    re: new RegExp(
      `\\b(?:make|change|edit|update|set|turn)\\b[^.!?]{0,70}\\b(?:colou?rs?|theme|palette|style|layout)\\b[^.!?]{0,40}\\b${VALUE}\\b`,
      "i",
    ),
  },
  {
    // Direct project-file command: "change ... in the project files".
    name: "edit-project-files",
    re: /\b(?:make|change|edit|update|fix|add|remove)\b[^.!?]{0,100}\b(?:in|to|on)\s+(?:the\s+)?project\s+files?\b/i,
  },
  {
    // "make the header blue", "turn the hero green", "make the site dark"
    name: "make-turn-page-part",
    re: new RegExp(
      `\\b(?:make|turn)\\b[^.!?]{0,60}\\b${PAGE_PART_SAFE}\\b`,
      "i",
    ),
  },
  {
    // "set the background to dark", "paint the banner red",
    // "color the header blue", "swap the hero image", "move the menu up"
    name: "set-paint-page-part",
    re: new RegExp(
      `\\b(?:set|paint|colou?r|swap|move|rearrange|reorder)\\b[^.!?]{0,60}\\b${PAGE_PART_FULL}\\b`,
      "i",
    ),
  },
  {
    // "make it blue", "change it to red", "turn it dark",
    // "make this bigger" — a value assigned to an anaphoric target.
    // In a project conversation the referent is the project's page;
    // the route only consults this signal with a project in context.
    name: "value-assignment-anaphoric",
    re: new RegExp(
      `\\b(?:make|change|set|turn)\\b[^.!?]{0,30}\\b(?:it|this|that)\\b[^.!?]{0,20}\\b${VALUE}\\b`,
      "i",
    ),
  },
  {
    // "I want the header blue", "I need the background darker" —
    // desire form, but only when BOTH a page part and a value are
    // named, so "I want a website" (kernel build desire) and "I want
    // to change my career" (no page part) stay out.
    name: "desire-page-part-value",
    re: new RegExp(
      `\\b(?:i\\s+)?(?:want|need|would\\s+like)\\b[^.!?]{0,40}\\b${PAGE_PART_SAFE}\\b[^.!?]{0,30}\\b${VALUE}\\b`,
      "i",
    ),
  },
];

/**
 * True only for an unambiguous file/page edit request that the kernel
 * classifier can miss. Questions, discussions, capability questions,
 * and past-tense narrative return null — the caller keeps today's
 * routing for everything ambiguous.
 */
export function detectClearEditIntent(message: string): EditIntentHit | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  if (isDiscussionForm(trimmed)) return null;
  if (isToolCapabilityQuestion(trimmed)) return null;
  const scan = scannableText(trimmed);
  if (!scan.trim()) return null;
  for (const { name, re } of CLEAR_EDIT_PATTERNS) {
    if (re.test(scan)) return { pattern: name };
  }
  return null;
}

// ─── Make/turn + page-part + value edits (P0-4) ─────────────────────

/**
 * Page parts for the make/turn value-assignment family. Site nouns
 * (website, site, page, homepage, landing page) are deliberately
 * absent: "make a website" is a build, and this predicate exists
 * to separate the two — a named part carrying an assigned styling
 * value is an edit to a page, never the start of one.
 */
const PART_VALUE_PARTS =
  "header|hero|footer|headline|heading|title|tagline|background|buttons?|nav|navigation|menu|logo|banner|section|sidebar";

const MAKE_TURN_PART_VALUE = new RegExp(
  `\\b(?:make|turn)\\b[^.!?]{0,40}?\\b(?:${PART_VALUE_PARTS})\\b[^.!?]{0,30}?\\b(?:${VALUE})\\b`,
  "i",
);

/**
 * "make the header blue", "turn the hero green" (P0-4, 2026-12-22):
 * a make/turn verb assigning a styling VALUE to a named page part.
 * This family fell through every edit classifier in agent-loop-v2
 * (its verb list has no "make", and its make-part pattern demands
 * a comparative adjective — "blue" is not one), while the
 * deterministic compose precompute's build gate matched the bare
 * word "make" and answered the one-line edit with the canned
 * build plan and a pre-declared allowOverwrite. The predicate is
 * shared by both consumers — agent-loop-v2's isEditShapedRequest
 * (so the run classifies as a text-only edit and the recompose
 * guard can bounce a compose) and llm-tool-calling's
 * deterministicComposeResponse gate (so the canned plan never
 * fires for it) — so the two can never drift apart on this shape.
 * Pure shape match, no discussion vetoes: it classifies requests
 * inside the execution lane, where the routing layer has already
 * decided the turn is an execution turn.
 */
const EXPLICIT_SITE_BUILD =
  /\b(?:build|create|rebuild|redesign|make)\b\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|the\s+|my\s+|our\s+)?(?:\w+\s+){0,2}?(?:website|site|homepage|landing\s+page|web\s?page|page)\b/gi;

const PART_AFTER_SITE = new RegExp(`^\\s+(?:${PART_VALUE_PARTS})\\b`, "i");
const NEGATED_BUILD = /\b(?:don['\u2019]t|do\s+not|never|shouldn['\u2019]t|without)\b[^.!?]*$/i;

function hasExplicitSiteBuild(message: string): boolean {
  for (const match of message.matchAll(EXPLICIT_SITE_BUILD)) {
    const start = match.index ?? 0;
    const clauseStart = Math.max(
      message.lastIndexOf(".", start - 1),
      message.lastIndexOf("!", start - 1),
      message.lastIndexOf("?", start - 1),
    );
    // "Don't rebuild the site. Make the header blue." refuses a
    // build; it does not request one.
    if (NEGATED_BUILD.test(message.slice(clauseStart + 1, start))) continue;
    // "Make the homepage header blue" names the homepage as the
    // part's context, not as the thing being built.
    if (PART_AFTER_SITE.test(message.slice(start + match[0].length))) continue;
    return true;
  }
  return false;
}

export function isMakeTurnPartValueEdit(message: string): boolean {
  // Styled explicit builds stay builds: "Make a website with a
  // header in blue" and "Build a website for my bakery. Make the
  // header blue." must keep the deterministic compose fallback.
  if (hasExplicitSiteBuild(message)) return false;
  return MAKE_TURN_PART_VALUE.test(message);
}

// ─── Loose edit signal (rescue gate only) ───────────────────────────

/**
 * A WEAK edit signal for the refusal rescue: a page-part/filename
 * target plus any edit-flavoured verb, modal, or value. Too loose to
 * reroute a turn on its own — it is only ever combined with an actual
 * no-tools refusal from the model, which supplies the disambiguation:
 * the model itself read the turn as an execution request. Capability
 * questions and discussion forms are excluded by the caller.
 */
const LOOSE_VERB_OR_VALUE = new RegExp(
  `\\b(?:edit|change|update|modify|make|set|turn|fix|add|remove|delete|swap|move|paint|colou?r|should|needs?|want|would\\s+like|${VALUE})\\b`,
  "i",
);
const LOOSE_FILENAME =
  /\b[\w./-]*\.(?:html?|css|scss|js|jsx|ts|tsx|json|md|mdx|txt|xml|svg|ya?ml|toml)\b/i;

export function hasLooseEditSignal(message: string): boolean {
  if (detectClearEditIntent(message)) return true;
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (!LOOSE_VERB_OR_VALUE.test(trimmed)) return false;
  return (
    new RegExp(`\\b${PAGE_PART_FULL}\\b`, "i").test(trimmed) ||
    LOOSE_FILENAME.test(trimmed)
  );
}

// ─── Continuation turns inherit the edit (follow-up turns) ─────────

/**
 * Larry's follow-up dodge (2026-12-11 evening): after an edit request
 * drew a no-tools dodge, his next turn was a short continuation
 * ("near me now" class — affirmation/imperative fragment with no
 * page-part, no value, no edit verb the patterns can see). It routed
 * to the text lane again and dodged again. A short continuation turn
 * inherits execution when the recent conversation is plainly about an
 * unfinished edit:
 *   - the latest assistant turn is a toolless refusal, or
 *   - a recent user turn carried a clear/loose edit signal and the
 *     assistant turn after it did not complete an execution (it
 *     dodged, asked, or narrated).
 * Conservative by construction: the current message must be a short
 * affirmation/imperative fragment, never a question or discussion.
 */
const CONTINUATION_FRAGMENT =
  /^(?:(?:yes|yeah|yep|ok|okay|sure)[,!.]?\s+)?(?:yes|yeah|yep|ok|okay|sure|please|do\s+it|go\s+ahead|go|now|right\s+now|near\s+me\s+now|make\s+it\s+so|just\s+do\s+it|do\s+that|that|this|it|the\s+same|same|again|continue|proceed|send\s+it|apply\s+it|change\s+it|fix\s+it|update\s+it|edit\s+it)(?:\s+(?:please|now|then|already|for\s+me|near\s+me))?[.!]*$/i;

export interface HistoryTurn {
  role: string;
  content: string;
}

export function detectContinuationEditIntent(
  message: string,
  history: readonly HistoryTurn[],
): EditIntentHit | null {
  const trimmed = message.trim();
  if (!trimmed || trimmed.split(/\s+/).length > 8) return null;
  if (isDiscussionForm(trimmed) || isToolCapabilityQuestion(trimmed)) return null;
  if (!CONTINUATION_FRAGMENT.test(trimmed)) return null;
  const recent = history.slice(-6);
  if (recent.length === 0) return null;
  // Latest assistant turn dodged for lack of tools — the continuation
  // is Larry telling it to do the thing anyway.
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recent[i].role === "assistant") {
      if (detectToollessRefusal(recent[i].content)) {
        return { pattern: "continuation-after-refusal" };
      }
      break;
    }
  }
  // Recent user edit ask with no completed execution after it: the
  // assistant reply that followed was a dodge/question/narration.
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (turn.role !== "user") continue;
    if (detectClearEditIntent(turn.content) || hasLooseEditSignal(turn.content)) {
      const after = recent.slice(i + 1).filter((t) => t.role === "assistant");
      const lastReply = after[after.length - 1];
      if (!lastReply || detectToollessRefusal(lastReply.content)) {
        return { pattern: "continuation-after-edit-ask" };
      }
      return null;
    }
  }
  return null;
}

// ─── Layer 2: toolless-refusal detection (V1 output guard) ──────────

export interface ToollessRefusalHit {
  /** Short name of the pattern that fired (diagnostics/tests). */
  pattern: string;
}

/**
 * The refusal must LEAD the reply (or the reply must be short): a
 * substantive answer that merely mentions tool availability in passing
 * is not a refusal. Same discipline as detectProseToolIntent.
 */
const MAX_REFUSAL_LEAD_CHARS = 240;
const MAX_REFUSAL_WHOLE_CHARS = 700;

const REFUSAL_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    // The incident sentence: "I don't have file tools active on this turn."
    name: "dont-have-tools",
    re: /\bi\s+(?:don'?t|do\s+not)\s+have\b[^.!?]{0,50}\btools?\b/i,
  },
  {
    name: "dont-have-access",
    re: /\bi\s+(?:don'?t|do\s+not)\s+have\s+access\s+to\b[^.!?]{0,40}\b(?:files?|workspace|tools?)\b/i,
  },
  {
    name: "no-tools-available",
    re: /\bno\s+(?:file\s+)?tools?\s+(?:are\s+)?(?:available|active|attached|enabled)\b/i,
  },
  {
    name: "tools-not-available",
    re: /\btools?\s+(?:aren'?t|are\s+not|isn'?t|is\s+not)\s+(?:available|active|attached|enabled)\b/i,
  },
  {
    name: "cant-access-files",
    re: /\bi\s+(?:can'?t|cannot|can\s+not)\s+(?:directly\s+)?(?:access|open|edit|modify|change|update|write\s+to)\b[^.!?]{0,40}\b(?:files?|workspace|project)\b/i,
  },
  {
    name: "unable-to-use-files",
    re: /\bi(?:'m|\s+am)\s+unable\s+to\b[^.!?]{0,50}\b(?:files?|workspace|tools?)\b/i,
  },
  {
    // Larry 2026-12-13: "I can't search live web sources directly on
    // this turn" while browsing is always on. A search refusal is a
    // toolless refusal; the route rescues it by searching/clarifying.
    name: "cant-search-live",
    re: /\bi\s+(?:can'?t|cannot|can\s+not)\s+(?:directly\s+)?(?:search|browse|look\s+up)\b[^.!?]{0,60}\b(?:live|web|internet|online|sources?)\b/i,
  },
  {
    name: "tools-on-this-turn",
    re: /\btools?\b[^.!?]{0,50}\bon\s+this\s+turn\b|\bon\s+this\s+turn\b[^.!?]{0,60}\btools?\b/i,
  },
];

/**
 * Detect a text-lane reply that refuses for lack of tools instead of
 * answering. Returns null for substantive replies — including honest
 * answers that mention tools without refusing ("you can change the
 * header in the theme settings" carries no first-person refusal).
 */
export function detectToollessRefusal(text: string): ToollessRefusalHit | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const { name, re } of REFUSAL_PATTERNS) {
    const idx = trimmed.search(re);
    if (idx >= 0 && (idx <= MAX_REFUSAL_LEAD_CHARS || trimmed.length <= MAX_REFUSAL_WHOLE_CHARS)) {
      return { pattern: name };
    }
  }
  return null;
}
