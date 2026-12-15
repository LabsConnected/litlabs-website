/**
 * Search intent + incomplete-ask clarification (Larry, 2026-12-13).
 * Pure module: Studio server routing, Dashboard audit, and tests share it.
 * Rule: a search ask NEVER gets a refusal. Complete ask -> search tool.
 * Incomplete ask ("can you search up the nearest") -> one clarifying
 * question ("nearest what?"), never a denial and never a garbage search.
 */

const SEARCH_VERB = /\b(search|google|look\s+(?:it\s+|that\s+)?up|find)\b/i;
const TRAILING_INCOMPLETE =
  /\b(nearest|closest|the|a|an|for|up|to|near|in|at|of|my|me|it|that|this)\s*[?.!]*$/i;
const FILLER = new Set([
  "can","you","could","please","search","google","look","up","find","for","me",
  "the","a","an","nearest","closest","near","nearby","online","web","internet",
  "it","that","this","to","in","at","of","my","i","want","need","show",
]);

export function hasSearchVerb(message: string): boolean {
  return SEARCH_VERB.test(message);
}

/** Meaningful query words left after stripping search filler. */
export function searchQueryWords(message: string): string[] {
  return message
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !FILLER.has(w));
}

/**
 * True when the user asked to search but the thing to search for is
 * missing or cut off. "search up the nearest" -> true.
 * "search up the nearest dog groomer" -> false (complete).
 */
export function detectIncompleteSearchAsk(message: string): boolean {
  const text = message.trim();
  if (!hasSearchVerb(text)) return false;
  if (searchQueryWords(text).length === 0) return true;
  // Ends on a dangling qualifier even if some words remain:
  // "search for dog groomers near" / "find the closest"
  if (TRAILING_INCOMPLETE.test(text) && searchQueryWords(text).length <= 2) return true;
  return false;
}

/** The one clarifying question for an incomplete search ask. */
export function incompleteSearchClarification(message: string): string {
  if (/\b(nearest|closest|nearby)\b/i.test(message)) {
    return "Sure \u2014 nearest what? Tell me what you're looking for and roughly where (a town or ZIP is plenty), and I'll search it up with sources and a picture.";
  }
  return "Sure \u2014 what are you looking for? Tell me the thing (and roughly where, if place matters), and I'll search it up with sources and a picture.";
}

/** General incomplete ask: a request verb with no object at all. */
export function detectIncompleteAsk(message: string): boolean {
  const text = message.trim();
  if (detectIncompleteSearchAsk(text)) return true;
  return /^(can you|could you|please)?\s*(make|build|create|fix|find|get|show|open|search( up)?|look up)\s*(it|that|this|the|a|an)?\s*[?.!]*$/i.test(text);
}
