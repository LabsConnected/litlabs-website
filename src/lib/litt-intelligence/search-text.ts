/**
 * Shared text hygiene for web-search results on their way into chat.
 *
 * Search providers return highlight markup in titles and snippets —
 * Brave wraps matched terms in <strong>…</strong> — and chat renders
 * tool text literally, so the raw tags showed up in the reply
 * (production + staging evidence, 2026-11-29: the park's phone number
 * rendered as "<strong>(616) 847-1309</strong>"). Every presentation
 * point (Brave provider mapping, Brave formatter, keyless formatter)
 * runs provider text through here so no raw tag can survive into chat
 * regardless of caller.
 */

/**
 * The provenance line every live web-search answer ends with: when
 * THIS server fetched the results, and the standing warning that a
 * snippet is page text as published — its clocks and readings are
 * frozen at crawl time and must never be presented as live data
 * (2026-12-05: a Time.is snippet's stale clock answered as "now").
 */
export function searchProvenanceLine(fetchedAt: number): string {
  const stamp = new Date(fetchedAt).toISOString().slice(0, 16).replace("T", " ");
  return `Live web search · fetched ${stamp} UTC — checked this turn — snippets show each page as published and can be older than this fetch.`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Strip HTML tags, decode common HTML entities, and collapse
 * whitespace. Real markup is stripped first; entities are decoded
 * second; a final pass removes tag-SHAPED remnants so an
 * entity-encoded tag ("&lt;strong&gt;") cannot reappear as literal
 * tag text — while decoded angle brackets that are content, not
 * markup ("&lt; Campground &gt;"), survive as plain text.
 */
export function cleanSearchText(text: string): string {
  const decoded = text
    .replace(/<[^>]*>/g, "")
    .replace(
      /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
      (match, body: string) => {
        if (body.startsWith("#")) {
          const isHex = body[1] === "x" || body[1] === "X";
          const code = parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        return NAMED_ENTITIES[body.toLowerCase()] ?? match;
      },
    );
  return decoded
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9]*(\s[^>]*)?\/?>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Trim provider text to an answer lead: the whole cleaned text when it
 * fits, otherwise cut at the last complete sentence inside the cap,
 * otherwise at a word boundary with an ellipsis. Deterministic — the
 * chat fast path makes no model call.
 */
export function trimToAnswerLead(text: string, maxChars = 280): string {
  const clean = cleanSearchText(text);
  if (clean.length <= maxChars) return clean;
  const window = clean.slice(0, maxChars);
  let sentenceCut = -1;
  for (const ender of [". ", "! ", "? "]) {
    sentenceCut = Math.max(sentenceCut, window.lastIndexOf(ender));
  }
  if (sentenceCut >= 60) return window.slice(0, sentenceCut + 1);
  const wordCut = window.lastIndexOf(" ");
  return `${window.slice(0, wordCut > 0 ? wordCut : maxChars).trimEnd()}…`;
}
