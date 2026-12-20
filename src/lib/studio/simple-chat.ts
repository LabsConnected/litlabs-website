/**
 * Simple-chat fast lane (Larry, 2026-12-15).
 *
 * A greeting or bare status check ("what's up", "are you working yet")
 * must never travel the full Studio path: heavy context building, the
 * whole conversation history, a 2,048-token output budget, and — for an
 * entitled OWNER — a paid-provider-first chain. That path failed live
 * three times in one day while the UI rotated build-stage text
 * ("Checking photos and sections…") for a message with no photos, no
 * sections, and no tools.
 *
 * This module only classifies and formats. The route sends the compact
 * prompt through the FREE fast chain (Groq → Gemini → OpenRouter free)
 * with paid providers explicitly denied, so a simple answer proves a
 * free lane is alive and can never silently spend.
 */

import { detectClearEditIntent } from "@/lib/litt-intelligence/edit-intent";
import { classifyIntent } from "@/lib/litt-kernel";

/**
 * Words that turn a greeting-shaped opener into a task. A greeting with
 * a short tail ("hi Larry this is lit", "hello there") is conversation;
 * the moment a task word appears it is a request and takes the normal
 * path. Checked against the whole message, lower-cased.
 */
const GREETING_TAIL_TASK_WORDS =
  /\b(build|make|making|change|changing|edit|editing|add|remove|fix|create|update|delete|website|site|page|header|button|color|colour|image|photo|file|code|deploy|publish|write|design|set|turn|move|open|show|list|find|search|help|please|can|could|would|what|why|how|when|where)\b/i;

const SIMPLE_CHAT_PATTERNS: RegExp[] = [
  /^(hi|hii+|hello|hey|yo|sup|howdy)[!. ]*$/i,
  // Greeting + status check or direct address ("hey what's up",
  // "hi how are you", "hey larry"). Whole-message anchored so task
  // wording ("hey what's up with my preview") stays on the work lane.
  /^(hi|hii+|hello|hey|yo|sup|howdy)[,.! ]+(?:(?:how are you(?: doing)?|how'?s it going|what'?s up|what is up|you (?:there|working|awake|online|ready|good|ok|okay)(?: yet| now)?)(?: now| today)?|(?:litt|larry))[?!. ]*$/i,
  /^what'?s up[?!. ]*$/i,
  // Greeting-prefixed what's-up (Larry's spoken greeting, 2026-12-19
  // 11:46 PM recording): "hey what's up" missed the bare pattern above
  // and the greeting-tail fallback (its tail contains "what", a banned
  // task word, and no self-intro or name), so a plain greeting rode the
  // heavy V1 lane and failed like a job. Whole-message anchored like
  // every shape here, so "hey what's up with my preview" still misses
  // and takes the normal path.
  /^(hi|hii+|hello|hey|howdy|yo|sup)[,.! ]+what'?s up[?!. ]*$/i,
  /^what is up[?!. ]*$/i,
  /^(are|r) you (working|there|awake|online|ready|good|ok|okay)( yet| now)?[?!. ]*$/i,
  /^you (there|working|awake|online|ready)[?!. ]*$/i,
  // Voice attention / transport checks (2026-12-18): a bare mic check is
  // a status check, not a task. Whole-message anchored like every shape
  // above, so a check-in with a command attached ("can you hear me? now
  // make the header blue") still misses and takes the normal path. A
  // greeting in front ("hey can you hear me") is still just a check-in.
  /^(hey|hi|hello|yo)?[,.! ]*(can|could) you (hear|see) me( now)?[?!. ]*$/i,
  /^are you (listening|hearing me)[?!. ]*$/i,
  /^(mic|mike) check[?!. ]*$/i,
  /^is this thing on[?!. ]*$/i,
  /^(good )?(morning|afternoon|evening)[!. ]*$/i,
  /^how are you( doing)?[?!. ]*$/i,
  /^(thanks|thank you|thx)[!. ]*$/i,
  /^(ok|okay|cool|nice|great|perfect|sounds good)[!. ]*$/i,
  // Bare apologies and acknowledgements (Larry's "sorry", 2026-12-18):
  // a one-word social repair is conversation, never a job.
  /^(sorry|so sorry|my bad|oops|apologies)( about that)?[!. ]*$/i,
];

/**
 * Eligibility for the fast lane. The Studio client always sends a model
 * field (the Auto Best default included), so "model is a string" must not
 * defeat the lane — only an explicit non-auto provider/model pin, or a
 * local/BYOK category, keeps the normal path.
 */
export function isSimpleChatEligible(
  message: string,
  body: { category?: unknown; provider?: unknown; model?: unknown },
): boolean {
  if (!isSimpleChatMessage(message)) return false;
  if (body.category === "local" || body.category === "byok") return false;
  const provider = typeof body.provider === "string" ? body.provider : undefined;
  const model = typeof body.model === "string" ? body.model : undefined;
  if (provider && provider !== "auto") return false;
  if (model && model !== "auto" && body.category !== "auto") return false;
  return true;
}

/** True only for a bare greeting / status check with no task attached. */
export function isSimpleChatMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 48) return false;
  if (SIMPLE_CHAT_PATTERNS.some((p) => p.test(trimmed))) return true;
  // Greeting + self-introduction: "hi Larry this is lit". Larry's typed
  // greeting (2026-12-18) missed every anchored pattern above, rode the
  // heavy agent path for ~7s, and failed like a job. The shape is
  // deliberately narrow — a greeting plus a name or a "this is …"
  // introduction, with no task word anywhere in the tail (see
  // GREETING_TAIL_TASK_WORDS). A bare greeting with a common-word tail
  // ("hello there") is NOT this shape: the messages-route suite treats
  // it as a normal-path conversational turn, and that contract stands.
  const greetingTail = trimmed.match(
    /^(hi|hii+|hello|hey|howdy|yo)\b[\s,!.]+(.+)$/i,
  );
  if (greetingTail) {
    const tail = greetingTail[2].trim();
    const selfIntro = /\bthis is\b/i.test(tail);
    const namedPerson = /\b[A-Z][a-z]+\b/.test(tail);
    if (
      tail.length > 0 &&
      tail.length <= 32 &&
      (selfIntro || namedPerson) &&
      !GREETING_TAIL_TASK_WORDS.test(tail)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Capability / identity questions ("what can you do", "who are you").
 * Larry, 2026-12-18: the answer must name what LiTT actually does —
 * Studio, the Board, the Brain, AI building — never a generic chatbot
 * capability list. These take a deterministic answer in the route's
 * fast path: instant, free, and identical every time, so the model
 * can never substitute boilerplate.
 */
const CAPABILITY_QUESTION_PATTERNS: RegExp[] = [
  /^(ok|okay|so|hey|hi|hello)?[,.! ]*what (all )?(can|could) you do( right now| for me| here| in (the )?studio)?[?!. ]*$/i,
  /^what (all )?(do|can) you (do|help( me)? with)[?!. ]*$/i,
  /^what are you( able to do)?[?!. ]*$/i,
  /^who are you[?!. ]*$/i,
  /^what can litt do[?!. ]*$/i,
  // Statement forms (Larry's live failure, 2026-12-18 23:07 ET): the
  // same capability question wearing a lead-in — "I'll see what all
  // you can do", "let me see what you can do", "show me what you can
  // do". The lead-in is a wrapper, not a task: the WHOLE message must
  // still be only the capability core, in question word order
  // ("what all can you do") or statement word order ("what all you
  // can do"), with the same small set of harmless tails. Anything
  // more — a target, an object, "about the broken header" — misses
  // and takes the normal path, so a lead-in can never smuggle a task
  // into the answer-only lane.
  /^(i'll see|i will see|let me see|let's see|lets see|show me|i want to see|i wanna see|i'd like to see|id like to see)[,.! ]+what (all )?(can|could) you do( right now| for me| here| today| in (the )?studio)?[?!. ]*$/i,
  /^(i'll see|i will see|let me see|let's see|lets see|show me|i want to see|i wanna see|i'd like to see|id like to see)[,.! ]+what (all )?you (can|could) do( right now| for me| here| today| in (the )?studio)?[?!. ]*$/i,
  // Statement word order with no lead-in: "what all you can do",
  // "what you can do?" — a fragment-shaped ask is still just asking.
  /^what (all )?you (can|could) do( right now| for me| here| today)?[?!. ]*$/i,
  // Capability nouns: "what are your capabilities",
  // "what are you capable of".
  /^what are your capabilities[?!. ]*$/i,
  /^what are you capable of[?!. ]*$/i,
  // Mild typos in the core question (Larry, 2026-12-18: "even if I
  // get words wrong it should catch"): wat/wht for what, u for you.
  // Bounded to the bare core — a typo'd task ("wat can you build")
  // still misses, because the core must end at "do".
  /^(ok|okay|so|hey|hi|hello)?[,.! ]*(wat|wht) (all )?(can|could) (you|u) do( right now| for me| here)?[?!. ]*$/i,
  /^what (all )?(can|could) u do( right now| for me| here)?[?!. ]*$/i,
];

export function isCapabilityQuestion(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 64) return false;
  return CAPABILITY_QUESTION_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Targetless remarks (walk2 D6, 2026-12-19).
 *
 * A remark or question ABOUT THE ASSISTANT or the session — "what's
 * needed to get you fixed up properly", "where do things stand",
 * and Larry's garbled spoken form "I was all needed to get you
 * fixed up properly" — is conversation, never a job. The kernel
 * classifier already defaults these to think/requiresExecution:
 * false, and the clear-edit signal does not fire. What turned them
 * into executions was the V1 auto-inspection keyword sweep in the
 * agent loop ("what's needed", "see what", "where do things stand"
 * are engineering keywords there): one hit connected a workspace
 * transport and ran four read-only tools, and the resulting work
 * log recorded the turn as a failed job.
 *
 * This veto is the route's defense: a message that is remark- or
 * question-shaped (or assistant-directed) AND names no concrete
 * target can never be inspection or execution, whatever any single
 * keyword sweep or model pin says. A concrete target — a page part,
 * a filename, a project-content noun — always defeats the veto, as
 * do a clear edit intent and a kernel execution classification, so
 * real work ("make the heading bigger", "build me a website",
 * "what files are in this project?") is untouched.
 */
const REMARK_TARGET_WORDS =
  /\b(website|web\s?site|web\s?page|homepage|home\s?page|landing\s?page|page|site|app|header|footer|nav|navigation|menu|section|hero|banner|heading|headline|title|tagline|background|theme|palette|font|layout|sidebar|logo|button|cta|copy|text|paragraph|image|images|photo|photos|picture|pictures|gallery|form|project|files?|code|codebase|repo|repository|branch|commit|diff|workspace|folder|directory|dependencies|structure|tests?|build|deploy|deployment|preview|terminal|settings?|colors?|colours?)\b/i;

/** A filename-shaped token (package.json, index.html, styles.css). */
const REMARK_FILENAME_SHAPE = /\b[\w-]+\.[\w]{2,5}\b/;

const TARGETLESS_REMARK_SHAPES: RegExp[] = [
  // "what's needed…", "what needs…", "what do you need…"
  /^\s*(?:please\s+)?(?:what|what's|whats|wat)\b[^.!?]{0,80}?\b(?:needed|needs|need|required|left|missing|remains?)\b/i,
  // "where do things stand", "where does everything stand"
  /\bwhere\s+(?:do|does)\b[^.!?]{0,40}?\bstand\b/i,
  // "get you fixed up", "have you working again", "keep you ready"
  /\b(?:get|getting|got|have|having|keep|keeping)\s+you\b[^.!?]{0,40}?\b(?:fix|fixed|repair|sorted|working|ready|set\s*up|back)\b/i,
  // "you need fixing", "you're broken", "get you fixed" tails
  /\byou\b[^.!?]{0,30}?\b(?:fixed\s+up|fix\s+you|be\s+fixed|get\s+fixed|needs?\s+(?:fixing|repair)|broken|fixed)\b/i,
];

export function isTargetlessRemark(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 240) return false;
  // A concrete target defeats the veto — the message is about the
  // project or a page, not about the assistant.
  if (REMARK_TARGET_WORDS.test(trimmed) || REMARK_FILENAME_SHAPE.test(trimmed)) {
    return false;
  }
  // Real work defeats the veto on either established signal.
  if (detectClearEditIntent(trimmed)) return false;
  if (classifyIntent(trimmed, { hasProject: true }).requiresExecution) return false;
  return TARGETLESS_REMARK_SHAPES.some((p) => p.test(trimmed));
}

/**
 * Ordinary conversation (2026-12-20): any short turn that is not a build,
 * edit, project inspection, or project question. These must stay
 * lightweight — no builder context, no project block, no Brain/memory
 * injection, no tools. Concrete build targets and execution intents always
 * keep the normal build path.
 */
export function isOrdinaryConversation(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 400) return false;
  // A concrete project/page target or filename is work, not casual chat.
  if (REMARK_TARGET_WORDS.test(trimmed) || REMARK_FILENAME_SHAPE.test(trimmed)) {
    return false;
  }
  if (detectClearEditIntent(trimmed)) return false;
  const intent = classifyIntent(trimmed, { hasProject: true });
  if (intent.requiresExecution || intent.requiresProject || intent.requiresPrivateData) {
    return false;
  }
  // Project/file questions are answered by the deterministic project lane.
  if (/\b(what|which|where|how many|list|show me)\b/i.test(trimmed) &&
    /\b(project|site|page|file|files|title|hero|section|price|prices|service|services)\b/i.test(trimmed)) {
    return false;
  }
  return true;
}

/** Same explicit local/BYOK/provider-pin guard as the simple-chat lane. */
export function isOrdinaryConversationEligible(
  message: string,
  body: { category?: unknown; provider?: unknown; model?: unknown },
): boolean {
  if (!isOrdinaryConversation(message)) return false;
  if (body.category === "local" || body.category === "byok") return false;
  const provider = typeof body.provider === "string" ? body.provider : undefined;
  const model = typeof body.model === "string" ? body.model : undefined;
  if (provider && provider !== "auto") return false;
  if (model && model !== "auto" && body.category !== "auto") return false;
  return true;
}

/** The one identity answer. Plain, LiTT-specific, honest about taps. */
export function littCapabilityAnswer(): string {
  return [
    "I'm LiTT, the AI in LiTTree LabStudios Studio. Describe a website or app and I build it right here with you — the work shows on the Board next to this chat (Preview, Images, Files, Code, Browser, Terminal, Deploy), and I answer from the LiTT Brain, so I work from your project's real details instead of guessing.",
    "You can also just talk with me: ask questions, think something through, or use your voice — tap the orb and we talk while I work. Publishing a site and anything destructive always waits for your tap.",
  ].join("\n\n");
}

/**
 * Compact prompt for the fast lane. Deliberately tiny: it must fit the
 * Groq free-tier per-minute token ceiling with room to spare, and it
 * must not claim more than this reply proves.
 *
 * `contextBlock` is the server-verified identity + resolved-project
 * block (identity-context.ts, assembled by the route from the Clerk
 * session and the conversation's bound project). Casual turns carry
 * the same facts as build turns (Larry, 2026-12-18): who is speaking
 * and what project they are inside. Empty when nothing was verified —
 * the prompt is then exactly the original compact shape.
 */
export function simpleChatPrompt(message: string, contextBlock?: string): string {
  return [
    "You are LiTT, Larry's AI in LiTTree LabStudios Studio.",
    contextBlock?.trim() ? contextBlock.trim() : null,
    "Reply naturally in one or two short sentences. No tools, no lists, no build talk unless asked.",
    "If asked whether you are working, say you are here and this chat reply came through; do not claim builds, previews, or providers beyond this reply are proven.",
    "",
    `User: ${message.trim()}`,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * Named free-lane failure for the transcript. The generic
 * "We hit a snag" bubble hid which lane died; this keeps the tried
 * lanes and the last provider error, sanitized to one bounded line.
 */
export function namedFreeLaneFailure(err: unknown): string {
  const failures = (err as { failures?: Array<{ provider: string; status: number | null; message: string }> } | null)?.failures;
  if (Array.isArray(failures) && failures.length > 0) {
    const named = failures
      .map((f) => `${f.provider}${f.status ? ` ${f.status}` : ""}: ${f.message.replace(/\s+/g, " ").trim().slice(0, 120)}`)
      .join("; ");
    return `Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). ${named}`.slice(0, 640);
  }
  const raw = err instanceof Error ? err.message : String(err);
  const clean = raw.replace(/\s+/g, " ").trim().slice(0, 320);
  return `Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). ${clean}`;
}
