/**
 * Headline-edit verification — the run-7 edit judge (2026-12-20).
 *
 * Run 7's edit run was asked to change the page's main headline. It
 * replaced only the <title> text and then reported: "The <title>
 * tag and the site's primary heading now both reflect this change."
 * After a reload the visible <h1> still read the old headline. Two
 * failures compounded: the edit targeted the wrong element, and the
 * closing message asserted a change nothing had verified.
 *
 * This module is the deterministic core of the fix:
 *
 * - extractHeadlineEditRequest pulls the requested headline text
 *   out of the user's message — conservatively, only from clear
 *   "change/set the headline to X" shapes, so the judge stands
 *   down (returns null) whenever the ask is not plainly a headline
 *   edit with a specific target text.
 * - inspectHeadline judges a page by its RENDERED structure: the
 *   first <h1>'s visible text is the headline; the <title> is
 *   metadata and never counts as the headline, however the file
 *   text reads.
 * - applyHeadlineCompletion performs the edit the run should have
 *   made: the requested text goes into the visible <h1> (and the
 *   <title> follows only when it previously mirrored the <h1>).
 *   syncImageAltWithHeadline applies the same mirroring rule to
 *   <img> alt text (Run 11 fix): an alt that read as the old
 *   headline — the hero alt, typically — is updated in the same
 *   edit instead of going stale, as runs 10 and 11 both shipped.
 *
 * The agent loop runs the judge at the finale against the PERSISTED
 * page (read back fresh from the workspace — the reload/re-read
 * Larry's acceptance list requires), completes a title-only edit,
 * re-reads, and only then lets the closing text claim the headline
 * changed. A headline that cannot be confirmed is failed honestly,
 * never asserted.
 */

const HEADLINE_NOUN = "(?:(?:hero|main)\\s+)?(?:headline|heading|h1)";

/** Decode the entities generated pages actually carry. */
export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/** The visible text of an HTML fragment: tags out, entities decoded,
 *  whitespace collapsed — what a reader of the rendered page sees. */
export function visibleText(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeForCompare(text: string): string {
  return visibleText(text).toLowerCase();
}

const KEEP_AS_IS = /^(?:as it is|as-is|unchanged|the same|as they are)$/i;
const KEEP_HEADLINE =
  /\b(?:keep|leave|preserve|do not change|don't change|never change)\b[^.]{0,60}?\bexactly\s+(?:as\s+it\s+is|as-is|unchanged|the same)\b/i;

function cleanRequestedText(raw: string, quoted = false): string | null {
  let text = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  // "Keep the hero headline exactly as it is" is a do-not-touch
  // instruction, not replacement copy: the words after "exactly"
  // must never become the headline (2026-12-31 review).
  // A quoted "As it is" is explicit copy the author chose; only the
  // unquoted keep-phrase stands down.
  if (!quoted && KEEP_AS_IS.test(text.replace(/[.]$/, ""))) return null;
  if (!quoted && /^exactly\s+(?:as\s+it\s+is|as-is|unchanged|the same)$/i.test(text.replace(/[.]$/, ""))) return null;
  if (/^(?:keep|leave|preserve)\b/i.test(text) && KEEP_HEADLINE.test(text)) return null;
  text = text.replace(/^(["“”'])(.*)\1$/, "$2").trim();
  text = text.replace(/[.\s]+$/, "").trim();
  if (/^(please|now|today)$/i.test(text)) return null;
  text = text.replace(/\s+please$/i, "").trim();
  if (text.length < 3 || text.length > 160) return null;
  // A target that itself contains a further instruction is not a
  // headline — the judge stands down rather than guess.
  if (/\b(and then|and also|also change|also update)\b/i.test(text)) return null;
  return text;
}

/**
 * Exact hero/headline copy stated in a brief or edit ask
 * (pilot 2026-12-30): "The hero headline must be exactly: Fresh
 * pilot bread …" / 'hero headline must be exactly "Warm bread
 * daily"'. The deterministic composer ignored this and shipped the
 * generic template heading, and the edit extractor below swallowed
 * the following sentences into the requested text. Capture is
 * sentence-bounded: an unquoted headline ends at the first period,
 * so trailing instructions ("Keep everything else…") never become
 * part of the headline. Returns null when no exact-copy ask exists.
 */
export function extractExactHeroHeadline(text: string): string | null {
  const message = (text ?? "").replace(/\s+/g, " ").trim();
  if (!message) return null;
  if (
    new RegExp(
      `${HEADLINE_NOUN}\\s+(?:color|colour|size|font|style|weight|background|alignment)\\b`,
      "i",
    ).test(message)
  ) {
    return null;
  }
  // A keep/leave instruction names no new headline, quoted or not.
  if (KEEP_HEADLINE.test(message)) return null;
  const quoted = message.match(
    new RegExp(
      `${HEADLINE_NOUN}\\b[^"\u201c]{0,60}?\\bexactly\\b\\s*:?\\s*["\u201c]([^"\u201d]{3,160})["\u201d]`,
      "i",
    ),
  );
  if (quoted) return cleanRequestedText(quoted[1], true);
  const unquoted = message.match(
    new RegExp(
      `${HEADLINE_NOUN}\\b[^.]{0,60}?\\bexactly\\b\\s*:?\\s*([^."\u201c]{3,160})`,
      "i",
    ),
  );
  if (unquoted) return cleanRequestedText(unquoted[1]);
  return null;
}

/**
 * The specific headline text the user asked for, or null when the
 * message is not plainly a headline edit with a specific target.
 * Quoted targets are preferred; an unquoted target is accepted only
 * when it runs to the end of the message (the walk's ask shape:
 * "change the page headline to a new, specific headline").
 */
export function extractHeadlineEditRequest(userMessage: string): string | null {
  const message = (userMessage ?? "").replace(/\s+/g, " ").trim();
  if (!message) return null;
  if (!new RegExp(HEADLINE_NOUN, "i").test(message)) return null;
  if (!/\b(change|update|set|make|replace|rewrite|edit|rename)\b/i.test(message)) {
    return null;
  }
  // An attribute edit ("change the headline color to green") is not
  // a headline-text edit — the judge stands down rather than treat
  // the attribute value as the requested headline.
  if (
    new RegExp(
      `${HEADLINE_NOUN}\\s+(?:color|colour|size|font|style|weight|background|alignment)\\b`,
      "i",
    ).test(message)
  ) {
    return null;
  }
  // "to exactly: X. Keep everything else…" — the exact-copy form is
  // sentence-bounded; the tailed form below would swallow the
  // trailing instructions into the requested headline (pilot
  // 2026-12-30), so the judge demanded text nobody asked for.
  const exact = extractExactHeroHeadline(message);
  if (exact) return exact;
  // Quoted target after the headline noun and a "to".
  const quoted = message.match(
    new RegExp(
      `${HEADLINE_NOUN}\\b[^"“]{0,60}?\\bto\\b\\s*["“]([^"”]{3,160})["”]`,
      "i",
    ),
  );
  if (quoted) return cleanRequestedText(quoted[1], true);
  // "headline: X" / "headline to X" running to the end of the message.
  const tailed = message.match(
    new RegExp(`${HEADLINE_NOUN}\\b[^.]{0,40}?(?:\\bto\\b|:)\\s*:?\\s*([^"“]{3,160})$`, "i"),
  );
  if (tailed) return cleanRequestedText(tailed[1]);
  return null;
}

/** The page's <title> text (metadata — never the headline). */
export function pageTitleText(html: string): string {
  const m = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return m ? visibleText(m[1]) : "";
}

/** The page's visible headline: the first <h1>'s visible text. */
export function pageHeadlineText(html: string): string {
  const m = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  return m ? visibleText(m[1]) : "";
}

export type HeadlineVerdict = "in-h1" | "title-only" | "in-body-not-h1" | "absent";

export interface HeadlineInspection {
  verdict: HeadlineVerdict;
  h1Text: string;
  titleText: string;
}

/**
 * Judge whether the requested headline is the page's visible
 * headline. "title-only" is run 7's exact failure: the requested
 * text sits in the <title> while the <h1> still reads the old
 * headline. Presence elsewhere in the body ("in-body-not-h1") is
 * reported distinctly — the text exists on the page but is not the
 * headline the user asked to change.
 */
export function inspectHeadline(html: string, requestedText: string): HeadlineInspection {
  const wanted = normalizeForCompare(requestedText);
  const h1Text = pageHeadlineText(html);
  const titleText = pageTitleText(html);
  if (h1Text && normalizeForCompare(h1Text) === wanted) {
    return { verdict: "in-h1", h1Text, titleText };
  }
  if (titleText && normalizeForCompare(titleText) === wanted) {
    return { verdict: "title-only", h1Text, titleText };
  }
  const body = html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, "");
  if (wanted && normalizeForCompare(visibleText(body)).includes(wanted)) {
    return { verdict: "in-body-not-h1", h1Text, titleText };
  }
  return { verdict: "absent", h1Text, titleText };
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
  return escapeHtmlText(text).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Sync image alt text that mirrors the headline (Run 11 fix,
 * 2026-12-21). Composers routinely set the hero image's alt to the
 * page headline verbatim; when the headline changed, runs 10 and 11
 * both left the hero alt reading the OLD headline — the edit's own
 * judge verified the <h1> and never looked at the alt. The rule is
 * the title rule from applyHeadlineCompletion, applied to alts: an
 * <img> alt whose visible text equals the OLD headline follows the
 * headline to the new text; every other alt — independently worded
 * descriptions, empty decorative alts — is the author's and stays
 * byte-identical. Returns null when no alt mirrors the old headline.
 */
export function syncImageAltWithHeadline(
  html: string,
  oldHeadlineText: string,
  newHeadlineText: string,
): { content: string; replacements: number } | null {
  const oldNorm = normalizeForCompare(oldHeadlineText);
  const newNorm = normalizeForCompare(newHeadlineText);
  if (!oldNorm || !newNorm || oldNorm === newNorm) return null;
  let replacements = 0;
  const content = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const altMatch = tag.match(/\balt\s*=\s*("([^"]*)"|'([^']*)')/i);
    if (!altMatch) return tag;
    const rawAlt = altMatch[2] ?? altMatch[3] ?? "";
    if (normalizeForCompare(rawAlt) !== oldNorm) return tag;
    replacements += 1;
    const quote = altMatch[1].startsWith("'") ? "'" : '"';
    return tag.replace(
      /\balt\s*=\s*("[^"]*"|'[^']*')/i,
      () => `alt=${quote}${escapeHtmlAttr(newHeadlineText)}${quote}`,
    );
  });
  return replacements > 0 ? { content, replacements } : null;
}

/**
 * Complete a headline edit on the page: the requested text becomes
 * the first <h1>'s content. The <title> is synced ONLY when it
 * previously mirrored the old <h1> verbatim (the run-7 shape, where
 * title and headline started identical and the edit split them) —
 * an independently-worded title is the author's and stays. Returns
 * null when the page has no <h1> to complete.
 */
export function applyHeadlineCompletion(html: string, requestedText: string): string | null {
  const h1Match = html.match(/(<h1\b[^>]*>)([\s\S]*?)(<\/h1>)/i);
  if (!h1Match) return null;
  const oldH1 = visibleText(h1Match[2]);
  const escaped = escapeHtmlText(requestedText);
  let out = html.replace(
    /(<h1\b[^>]*>)[\s\S]*?(<\/h1>)/i,
    (_m, open: string, close: string) => `${open}${escaped}${close}`,
  );
  const titleMatch = out.match(/(<title\b[^>]*>)([\s\S]*?)(<\/title>)/i);
  if (titleMatch && oldH1 && normalizeForCompare(visibleText(titleMatch[2])) === normalizeForCompare(oldH1)) {
    out = out.replace(
      /(<title\b[^>]*>)[\s\S]*?(<\/title>)/i,
      (_m, open: string, close: string) => `${open}${escaped}${close}`,
    );
  }
  // Run 11 fix: image alts that mirrored the old headline (the hero
  // alt, typically) follow it too — same mirroring rule as the title.
  if (oldH1) {
    const synced = syncImageAltWithHeadline(out, oldH1, requestedText);
    if (synced) out = synced.content;
  }
  return out === html ? null : out;
}

/** The loop-verified closing note for a headline edit that the
 *  finale judge confirmed on the persisted page. `completed` marks
 *  the run-7 repair: the model's edit reached only the <title> and
 *  the loop completed the visible headline itself — stated plainly,
 *  never dressed up as the model's own work. */
export function headlineVerifiedNote(requestedText: string, completed: boolean): string {
  const base =
    `Headline check: the saved page's main heading now reads "${requestedText}" — ` +
    `verified by re-reading the saved page after the edit, not from the edit's own report.`;
  return completed
    ? `${base} The edit had only reached the page title; the visible headline was updated to match.`
    : base;
}

/** The honest failure for a headline edit the judge could not land
 *  or confirm on the persisted page. */
export function headlineEditFailureMessage(requestedText: string): string {
  return (
    `The headline change did not land: the saved page's main heading does not read ` +
    `"${requestedText}" after re-reading it, and I could not complete the change on the visible headline. ` +
    `The page title alone was not counted as a headline change.`
  );
}
