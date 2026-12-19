/**
 * turn-detection.ts — transcript-aware end-of-turn detection for Studio
 * voice (Larry, 2026-12-19).
 *
 * The bug this fixes: on Android, Chrome's speech recognizer runs with
 * continuous=false (continuous mode is unreliable there), so the engine
 * endpoints a session after a short pause and the fragment it captured
 * — "who made the" — was delivered as if it were the whole turn. It
 * landed in the thread as a complete message and even started a job.
 * Nothing anywhere checked whether the words were actually finished.
 *
 * Why not LiveKit / Pipecat turn detectors: those are ML models for
 * streaming-audio / WebRTC pipelines — they consume an audio stream.
 * This architecture has no audio stream to feed them: the browser's
 * Web Speech API returns TEXT only. Adopting one would mean standing
 * up a new heavyweight media service to solve a problem that is, here,
 * a text problem. The detection is therefore native and transcript-
 * based: a finalized fragment that reads unfinished is not a turn —
 * the session keeps listening and merges the continuation into the
 * same turn (see VoiceSessionContext).
 *
 * The rules are deliberately conservative. A fragment is incomplete
 * only when it carries a positive unfinished signal:
 *  - it ends on a trailing conjunction / filler stem ("…and", "…so",
 *    "…because", "…um"),
 *  - it ends on a trailing comma (a clause break, mid-list),
 *  - its last word is a function word that cannot end a sentence in
 *    English — a determiner ("…the"), a preposition ("…with"), an
 *    auxiliary ("…is"), a possessive ("…my"), an infinitive "to",
 *  - or it is a short question opening (≤ 3 words) with no terminal
 *    punctuation — "who made the", "can you see" — a question that
 *    has not reached its object yet.
 *
 * Terminal punctuation (. ! ? …) always reads complete. Anything else
 * reads complete: the cost of holding a finished sentence for one more
 * fragment is a stuck turn, and the caps in VoiceSessionContext
 * (restart count, turn-time) plus Larry's explicit Stop bound every
 * false positive this heuristic can produce.
 */

/** Words that cannot end a finished English sentence. */
const TRAILING_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  // conjunctions + filler stems ("yet" is NOT here on purpose: "have
  // you done it yet" is a finished question, and it ends on "yet")
  "and", "but", "or", "nor", "so", "because", "cause", "if",
  "when", "while", "until", "although", "though", "like", "plus",
  "then", "um", "uh", "erm", "hmm",
  // determiners ("no" is NOT here: "I said no" is a finished answer)
  "the", "a", "an", "this", "that", "these", "those", "some", "any",
  "every", "each", "either", "neither", "another",
  // possessives
  "my", "your", "his", "her", "its", "our", "their",
  // prepositions (incl. infinitive "to"; "off" is NOT here: "turn it
  // off" is a finished instruction)
  "of", "to", "in", "on", "for", "with", "about", "from", "by", "at",
  "into", "onto", "over", "under", "between", "through", "during",
  "before", "after", "against", "without", "within", "upon", "per",
  "via", "as",
  // auxiliaries / modals ("do/does/did" are NOT here: "what can you
  // do" is a finished question and it ends on "do")
  "is", "are", "was", "were", "be", "been", "being", "am",
  "have", "has", "had", "can", "could", "will",
  "would", "shall", "should", "may", "might", "must",
]);

/** Words that open a question. */
const QUESTION_OPENERS: ReadonlySet<string> = new Set([
  "who", "what", "when", "where", "why", "how", "which", "whose",
  "whom", "can", "could", "do", "does", "did", "is", "are", "was",
  "were", "will", "would", "should", "have", "has",
]);

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * True when a finalized transcript fragment reads UNFINISHED — the
 * speaker was cut off mid-thought and the turn must not be delivered
 * yet. False for empty text (nothing heard is not an unfinished
 * sentence; the silent-turn path owns that case).
 */
export function isIncompleteUtterance(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;

  // Terminal punctuation: the recognizer heard a finished sentence.
  if (/[.!?…]["'”’)]*$/.test(text)) return false;

  // A trailing comma / clause break is mid-list, mid-thought.
  if (/[,;:—-]$/.test(text)) return true;

  const words = wordsOf(text);
  if (words.length === 0) return false;
  const last = words[words.length - 1];

  // Ends on a word that cannot end a sentence ("who made THE").
  if (TRAILING_FUNCTION_WORDS.has(last)) return true;

  // Short question opening with no object yet: "who made the" is
  // caught above, but "can you see" / "what is it" end on content
  // words while still being only the front half of a question.
  if (
    words.length <= 3 &&
    QUESTION_OPENERS.has(words[0]) &&
    !/[.!?…]$/.test(text)
  ) {
    return true;
  }

  return false;
}

/**
 * Server-side belt-and-braces (messages route): a WHOLE message that
 * is an incomplete QUESTION fragment ("who made the", "can you see")
 * is conversational, never an execution — a truncated spoken question
 * must not start a job. Scoped to question-shaped fragments only, so
 * imperative work requests ("make the header blue", "delete the
 * file") can never be misread by this check.
 */
export function isIncompleteQuestionFragment(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  const words = wordsOf(text);
  if (words.length === 0) return false;
  if (!QUESTION_OPENERS.has(words[0])) return false;
  return isIncompleteUtterance(text);
}

/**
 * One normalization for every duplicate-delivery guard (session +
 * composer): case, punctuation and whitespace differences between two
 * delivery paths must not defeat the comparison.
 */
export function normalizeTranscriptForDedup(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
