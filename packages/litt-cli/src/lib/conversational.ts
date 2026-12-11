/**
 * Conversational fast-path helpers — shared by `litt ask` and the TUI
 * controller so both surfaces classify "answerable from the model alone"
 * prompts identically.
 *
 * Three deterministic tiers live here:
 *   - matchGreeting(): pure small talk answered with ZERO model call.
 *   - isConversationalPrompt(): prompts a model can answer directly —
 *     used to strip tool schemas/system prompt down to a lean chat turn.
 *   - chatSystemPrompt(): the lean system prompt for those turns.
 */

import { buildDateContext, LITT_COMPACT_IDENTITY, LITT_HONESTY_RULES } from "@litt/agent-core";

/**
 * Greetings and small talk need no repository evidence and no tools —
 * a 1–2B local model will otherwise imitate the tool-call protocol and
 * burn the whole ask budget on project.log/project.branch calls.
 */
const GREETING_RE =
  /^\s*(?:hi|hello|hey|yo|hiya|howdy|greetings|good\s+(?:morning|afternoon|evening|day|night)|what'?s up|how are you(?: doing)?|how'?s it going|how do you do|nice to meet you|sup|yo\b)/i;

/**
 * Imperative/direct-response openers: the user wants text produced, not
 * the workspace inspected. The remainder is still screened against
 * CONVERSATIONAL_EVIDENCE_RE so "explain the build error" keeps tools.
 */
const DIRECT_IMPERATIVE_RE =
  /^\s*(?:say|tell me|respond|reply|answer|repeat|echo|write|compose|translate|paraphrase|rephrase|count|spell|define|describe|explain|teach|give me|list|name|convert|calculate|compute|solve|prove|what is|what are|who is|who was|who are|when did|where is|why is|how many|how much)\b/i;

/**
 * Broader evidence screen for the conversational fast path. The shared
 * PROJECT_EVIDENCE_RE uses strict \b boundaries and misses plurals
 * ("files", "tests"); a stem match keeps "list files" / "how many
 * tests" on the tool-enabled path. Slightly over-inclusive is safe —
 * it only keeps tools enabled.
 */
export const CONVERSATIONAL_EVIDENCE_RE =
  /\b\w*(?:project|repo|file|path|git|build|test|check|code|command|tool|read|writ|edit|search|status|diff|log|package|commit|branch|merge|deploy|install|debug|error|fix|refactor|function|class|import|export|endpoint|database|query|schema|config|auth|login|workflow|script|terminal|shell|process|service|server|frontend|backend|lint|typecheck|compile|bug|crash|issue|ticket|pull request|docker|ssh|http)s?\w*/i;

/**
 * A clause that is purely a prohibition ("do not modify any files or
 * execute commands", "never touch the repo") names workspace verbs but
 * requests nothing — it must not disqualify the conversational lane.
 * Only clause-INITIAL negations are masked: "fix the build, don't
 * worry" keeps its first clause's evidence, and "don't explain, do Y"
 * still screens the surviving clauses.
 */
const PROHIBITION_CLAUSE_RE =
  /^\s*(?:please\s+|kindly\s+)?(?:do\s+not|don't|dont|never|without)\b/i;

function maskProhibitionClauses(text: string): string {
  return text
    .split(/([,;.!?\n]+)/)
    .map((part, i) => (i % 2 === 0 && PROHIBITION_CLAUSE_RE.test(part) ? " " : part))
    .join("");
}

/**
 * True for prompts answerable from the model alone: literal echo asks,
 * greetings, and direct imperatives with no project/file/code reference.
 * Tools stay enabled for anything that could need repository evidence.
 */
/**
 * Educational intent: the user wants an explanation or a piece of
 * writing, not work performed on their workspace. Engineering vocabulary
 * alone (build, test, code, deploy) must not turn a lesson into a
 * verification mission — "Explain how a build pipeline works" needs no
 * tools, while "Explain the build error" is about THIS workspace's
 * failure and keeps them.
 */
const EDUCATIONAL_RE =
  /^\s*(?:please\s+)?(?:explain|describe|teach(?:\s+me)?|what\s+(?:is|are)|why\s+(?:is|does|do)|how\s+does|how\s+do|compare|write\s+(?:an?\s+)?(?:essay|article|guide|tutorial|explanation|summary|story|poem|lesson)|summari[sz]e\s+(?:the\s+)?(?:concept|idea|history))\b/i;
/** References to the operator's own project make a prompt actionable. */
const WORKSPACE_CONTEXT_RE =
  /\b(?:my|our|this|the\s+current)\s+(?:project|repo|repository|codebase|workspace|branch|working\s+tree|pipeline|deployment|infrastructure|architecture|service|server|app|application|build|tests?)\b|\b(?:in|from)\s+(?:this|the|my)\s+(?:repo|repository|project|codebase|workspace|folder|directory)\b/i;
/** "Explain the build error" is about a local failure, not a lesson. */
const LOCAL_FAILURE_RE =
  /\b(?:this|the|my|our)\s+(?:build|test|error|failure|bug|crash|stack\s*trace|log)s?\b/i;

/** True for pure explanation/writing prompts that need no workspace tools. */
export function isEducationalPrompt(question: string): boolean {
  const q = question.trim();
  if (!EDUCATIONAL_RE.test(q)) return false;
  if (WORKSPACE_CONTEXT_RE.test(q) || LOCAL_FAILURE_RE.test(q)) return false;
  // "Explain how to fix the failing test" is a request for action, not a
  // lesson, even though it names no file.
  if (/\b(?:fix|debug|repair|resolve|implement|refactor|migrate|optimi[sz]e)\b/i.test(q)) return false;
  // A concrete file means "look at this", not "teach me the concept".
  if (/\b[\w./~-]+\.(?:md|markdown|json|jsonc|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|php|ya?ml|toml|sh|txt|log|sql|html?|css)\b/i.test(q)) {
    return false;
  }
  return true;
}

export function isConversationalPrompt(question: string): boolean {
  const q = question.trim();
  if (!q) return false;
  // A greeting only qualifies when the WHOLE prompt is small talk —
  // "hello, what's the git status?" still needs tools.
  // "difference"/"differently" trip the "diff" evidence stem but are
  // conversational, not repository evidence — mask them like language names.
  const CONV_TOPIC_MASK_RE = /javascript|typescript|\bdifferences?\b|\bdifferently\b/gi;
  const masked = maskProhibitionClauses(q).replace(CONV_TOPIC_MASK_RE, " ");
  if (GREETING_RE.test(q) && q.length <= 60 && !CONVERSATIONAL_EVIDENCE_RE.test(masked)) {
    return true;
  }
  const imperative = DIRECT_IMPERATIVE_RE.exec(q);
  if (!imperative) return false;
  // A lesson with engineering words stays a conversation; the evidence
  // screen below would otherwise route it to the tool-enabled mission.
  if (isEducationalPrompt(q)) return true;
  // Language names contain workspace stems ("java**script**", "type**script**")
  // but are conversational topics, not repository evidence. Prohibition
  // clauses ("do not modify any files") are masked for the same reason —
  // they restrict the answer, they don't request workspace evidence.
  const rest = maskProhibitionClauses(q.slice(imperative[0].length))
    .replace(CONV_TOPIC_MASK_RE, " ");
  return !CONVERSATIONAL_EVIDENCE_RE.test(rest);
}

/**
 * True when the request can only be answered by touching the workspace:
 * it names a real file, names the README, or pairs a read/list/search
 * verb with a file/directory/repo noun.
 *
 * This is the guard the lean chat lane was missing. `conversationalChat`
 * used to be `intent === "chat" || isConversationalPrompt(...)`, which is
 * unconditionally true inside the chat branch — so EVERY chat-classified
 * turn ran with a zero-tool registry. "Read and summarize README.md"
 * classifies chat (no mission trigger), reached the model with no tools,
 * and the model answered that it could not access the filesystem. A
 * request that names a file must never be stripped of the tools that can
 * read it.
 *
 * Prohibition clauses are masked first: "do not modify files" restricts
 * the answer, it does not request workspace access.
 */
export function needsWorkspaceAccess(prompt: string): boolean {
  const masked = maskProhibitionClauses(prompt);
  // A concrete filename (extension required) — README.md, src/app.ts.
  if (/\b[\w./~-]+\.(?:md|markdown|json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|php|sh|bash|ps1|yml|yaml|toml|ini|cfg|conf|txt|log|csv|xml|html?|css|scss|less|sql|lock)\b/i.test(masked)) {
    return true;
  }
  if (/\breadme\b/i.test(masked)) return true;
  const accessVerb = /\b(?:read|open|cat|view|show|list|display|print|dump|inspect|search|find|locate|grep|summari[sz]e|explain|describe|analy[sz]e)\b/i.test(masked);
  const workspaceNoun = /\b(?:files?|folders?|directories|directory|repo|repository|project|workspace|codebase|tree|source)\b/i.test(masked);
  return accessVerb && workspaceNoun;
}

// ─── Deterministic greeting ─────────────────────────────────────────
//
// A pure greeting is the single most common first message and the worst
// case for a cold local model: measured ~33s on a GTX 1050 (3.5 GB
// builder model, partial CPU offload, cold load + full tool-schema
// prompt eval). These inputs are answered with a fixed reply and ZERO
// model call — same contract as the local fast lane.
//
// Exact-match only after normalization: anything beyond a bare greeting
// ("hello, fix the build") falls through to the normal path.

const GREETING_EXACT = new Set([
  "hi", "hello", "hey", "yo", "hiya", "howdy", "greetings", "sup",
  "hello there", "hi there", "hey there", "yo there",
  "good morning", "good afternoon", "good evening", "good day", "good night",
  "what's up", "whats up", "sup dog",
  "how are you", "how are you doing", "how's it going", "hows it going",
  "how do you do", "nice to meet you",
  "hello litt", "hi litt", "hey litt", "hello lita",
]);

const GREETING_REPLY =
  "Hey — I'm LiTT. What are we working on?";

/**
 * Return the deterministic greeting reply when `input` is EXACTLY a
 * bare greeting (optionally addressing LiTT), else null. Never matches
 * a greeting bundled with a request — those need the model path.
 */
export function matchGreeting(input: string): string | null {
  const n = input
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!n || n.length > 60) return null;
  if (GREETING_EXACT.has(n)) return GREETING_REPLY;
  // Allow one trailing punctuation-stripped variant with a comma:
  // "hello," normalizes above already; "hi, there" → try comma→space.
  const relaxed = n.replace(/,/g, " ").replace(/\s+/g, " ").trim();
  if (relaxed !== n && GREETING_EXACT.has(relaxed)) return GREETING_REPLY;
  return null;
}

// ─── Lean chat system prompt ────────────────────────────────────────
// Date context is built per-call, not at module load — a long-lived
// process must never serve a stale calendar.
export function chatSystemPrompt(): string {
  return `${buildDateContext()}

${LITT_COMPACT_IDENTITY}
You are LiTT in CHAT mode. Answer the user's message directly and concisely.
No tools are available and none are needed: never inspect the project, never emit tool calls, and never claim to run commands or read files. Just answer the question or respond to the message. The date/time above is authoritative — resolve "today", "tomorrow", and weekday names against it, never against memory.
${LITT_HONESTY_RULES}
If asked who you are, who made you, or what model/company serves this request, answer as LiTT (LiTTree Lab Studios) and name the serving provider/model — never claim a different assistant identity or developer.`;
}
