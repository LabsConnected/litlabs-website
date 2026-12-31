/**
 * Name a freshly minted project from the user's first build brief
 * (Duet defect #1, 2026-12-17: chat-created projects were always named
 * "New Project" even when the brief named the business).
 *
 * Conservative by design: a name is only taken from a quoted name or
 * from a "for <Name>" segment that actually looks like a proper name
 * (a capitalized word that is not a generic sentence start). Anything
 * less confident returns null and the caller keeps the fallback name —
 * a wrong business name is worse than a plain one.
 */

const MAX_NAME_LENGTH = 60;

/** Words that can follow "for" without being a business name. */
const GENERIC_FOR_TARGETS = new Set([
  "a",
  "an",
  "the",
  "my",
  "our",
  "me",
  "us",
  "it",
  "this",
  "that",
  "you",
  "your",
  "his",
  "her",
  "their",
  "free",
  "now",
  "today",
  "tomorrow",
  "about",
  "with",
  "without",
]);

/** Lowercase words allowed inside a multi-word proper name. */
const NAME_CONNECTORS = new Set(["&", "and", "of", "the", "'s"]);

function cleanCandidate(raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, " ").trim().replace(/[.,;:!?]+$/, "").trim();
  if (cleaned.length < 2 || cleaned.length > MAX_NAME_LENGTH) return null;
  if (!/[A-Za-z]/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Take the leading proper-name run from a "for …" segment: consecutive
 * capitalized words (plus connectors), stopping at the first word that
 * cannot be part of a name. Returns null when the first word is not a
 * capitalized name word.
 */
function properNameRun(segment: string): string | null {
  const words = segment.split(/\s+/).filter(Boolean);
  const taken: string[] = [];
  for (const word of words) {
    const bare = word.replace(/^[("“']+|[)"”'.,;:!?]+$/g, "");
    if (!bare) break;
    const isCapitalized = /^[A-Z]/.test(bare);
    const isConnector = NAME_CONNECTORS.has(bare.toLowerCase());
    if (taken.length === 0) {
      if (!isCapitalized || GENERIC_FOR_TARGETS.has(bare.toLowerCase())) return null;
      taken.push(bare);
      continue;
    }
    if (isCapitalized || isConnector || /^[0-9]+$/.test(bare)) {
      taken.push(bare);
      if (taken.length >= 5) break;
      continue;
    }
    break;
  }
  if (taken.length === 0) return null;
  // A trailing connector is not a name ending ("Joe's Coffee &").
  while (taken.length > 0 && NAME_CONNECTORS.has(taken[taken.length - 1].toLowerCase())) {
    taken.pop();
  }
  return taken.length > 0 ? taken.join(" ") : null;
}

/**
 * Whether the auto-naming block may run for a turn (Larry, 2026-12-19).
 * Auto-naming exists for ONE moment: a still-unnamed project's first
 * BUILD brief. An edit turn must never rename the project — a headline
 * edit in the still-unnamed dog grooming project renamed the project
 * to "Gentle Grooming for Spring Lake Dogs" because the derivation
 * happily reads edit text ("…for Spring Lake Dogs") as a naming
 * brief. Explicit rename requests are handled by the rename tools,
 * never by this inference.
 */
export function shouldAutoNameProjectFromBrief(args: {
  projectName: string | null | undefined;
  isEditTurn: boolean;
}): boolean {
  // "LiTT Chat" is the front-door mint placeholder (messages route);
  // excluding it left those projects permanently unnamed (2026-12-29).
  return (
    (args.projectName === "New Project" || args.projectName === "LiTT Chat") &&
    !args.isEditTurn
  );
}

export function deriveProjectNameFromBrief(brief: string | null | undefined): string | null {
  const text = (brief ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;

  // 1. An explicitly quoted name wins: build a site for "Sunrise Bakery".
  const quoted = text.match(/["“]([^"”]{2,60})["”]/);
  if (quoted) {
    const name = cleanCandidate(quoted[1]);
    if (name) return name;
  }

  // 2. "… for <Proper Name> …" — the standard build-brief shape.
  const forMatch = text.match(/\bfor\s+(.+)/i);
  if (forMatch) {
    const name = properNameRun(forMatch[1]);
    if (name) return cleanCandidate(name);
  }

  // 3. "<Proper Name> needs / wants …" at the very start of the brief.
  const leadMatch = text.match(/^([A-Z][\w&'’.-]*(?:\s+(?:[A-Z][\w&'’.-]*|&|and|of|the)){0,3})\s+(?:needs|wants|is|has)\b/);
  if (leadMatch) {
    const name = cleanCandidate(leadMatch[1]);
    if (name) return name;
  }

  return null;
}
