/**
 * placeholder-settlement — build-time settlement for fact-gap
 * fabrication violations (Larry ruling, 2026-12-19, after run 5).
 *
 * The fabrication guard's DETECTION is right: a price, opening-hours
 * claim, phone number, email or street address on the page that does
 * not trace to anything the customer provided is not a real fact.
 * What run 5 proved wrong was the settlement: the guard flagged an
 * invented $45 price and FAILED THE WHOLE RUN over it, even though
 * the page was written and the honest fix is mechanical. A real
 * customer does not hand over a price list, their hours, or their
 * phone number in a first brief — so a missing fact is the NORMAL
 * case, not a build failure.
 *
 * This module is the settlement Larry specified:
 * - A fact-gap violation (Prices / Opening hours / Contact details)
 *   is settled by SUBSTITUTING a clearly marked placeholder —
 *   [Your price], [Your opening hours], [Your phone number],
 *   [Your email], [Your address] — the same placeholder convention
 *   the generation prompt already uses (NO_INVENTED_FACTS_PROMPT).
 *   The substitution is reported as a flag on the completed build.
 * - An unverified amount NEVER stays on the page as a real number,
 *   and an unverified fact NEVER fails the run.
 * - Everything else the guard flags (invented testimonials, ratings,
 *   review counts, years-in-business claims, template copy, filler)
 *   is NOT a missing fact — it is fabricated proof/copy, and it
 *   still blocks: the run fails honestly, and no substitution is
 *   written for a blocked build.
 *
 * Pure: no I/O. The caller reads the files, calls this, writes back
 * the changed files it returns, and re-verifies through the guard —
 * the recheck inside this module is what proves the substitution
 * actually cleared the fact-gap classes before anyone writes.
 */

import {
  hoursClaimIsTraceable,
  hoursClaimsInText,
  projectionBoundaryForTag,
  validateNoFabricatedContent,
  type FabricationCheckFile,
  type FabricationViolation,
} from "./fabrication-guard";

/** The marked placeholders, one per fact kind — the exact forms the
 *  generation prompt and the vertical templates already use. */
export const FACT_PLACEHOLDERS = {
  price: "[Your price]",
  hours: "[Your opening hours]",
  phone: "[Your phone number]",
  email: "[Your email]",
  address: "[Your address]",
} as const;

export type FactKind = keyof typeof FACT_PLACEHOLDERS;

/** Guard sections that name a MISSING business fact (settle by
 *  substitution) rather than fabricated proof/copy (still blocks). */
const PLACEHOLDER_ELIGIBLE_SECTIONS: ReadonlySet<string> = new Set([
  "Prices",
  "Opening hours",
  "Contact details",
]);

export interface FactSubstitution {
  file: string;
  kind: FactKind;
  /** The unverified value that was removed, verbatim. */
  original: string;
  /** The marked placeholder that replaced it. */
  placeholder: string;
}

export function partitionFabricationViolations(
  violations: FabricationViolation[],
): { eligible: FabricationViolation[]; blocking: FabricationViolation[] } {
  const eligible: FabricationViolation[] = [];
  const blocking: FabricationViolation[] = [];
  for (const v of violations ?? []) {
    (PLACEHOLDER_ELIGIBLE_SECTIONS.has(v.section) ? eligible : blocking).push(v);
  }
  return { eligible, blocking };
}

// ─── Substitution ────────────────────────────────────────────────────
//
// Detection mirrors the guard's fact-gap classes (5, 10, 11) pattern
// for pattern, so what substitution clears is exactly what the guard
// flags — the settlement recheck below proves it on every call.
// Matches are located on a length-preserving "visible" copy (form
// placeholder ATTRIBUTES blanked with spaces, exactly the guard's
// rule that attribute hints are not published contact details), so
// indices align with the raw content and replacements splice cleanly
// into the real file bytes.

const SCANNABLE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".js",
  ".css",
  ".xml",
  ".svg",
  ".rss",
  ".webmanifest",
]);

export function isPlaceholderScannablePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return SCANNABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/** Blank placeholder="…" attribute values with spaces, preserving
 *  length so match indices stay valid against the raw content. */
function visibleCopy(content: string): string {
  return content
    .replace(/placeholder\s*=\s*"[^"]*"/gi, (m) => m.replace(/"[^"]*"/, (q) => `"${" ".repeat(Math.max(0, q.length - 2))}"`))
    .replace(/placeholder\s*=\s*'[^']*'/gi, (m) => m.replace(/'[^']*'/, (q) => `'${" ".repeat(Math.max(0, q.length - 2))}'`));
}

interface LocatedReplacement {
  start: number;
  end: number;
  kind: FactKind;
  original: string;
}

/**
 * The visible-text projection WITH an index map: `text` is exactly
 * the guard's visibleTextProjection of the input (same tag regex
 * and the same boundary-strength classifier — a test pins the
 * equality so the two can never drift), and for each projected
 * character, `starts[i]`/`ends[i]` give the raw span it came from
 * (a collapsed tag maps to the tag's whole span). A match at
 * projected [s, e) therefore splices raw [starts[s], ends[e-1]).
 */
export function projectionWithIndexMap(content: string): {
  text: string;
  starts: number[];
  ends: number[];
} {
  const starts: number[] = [];
  const ends: number[] = [];
  let text = "";
  const tagRe = /<!--[\s\S]*?-->|<[^>]*>/g;
  let cursor = 0;
  for (const m of content.matchAll(tagRe)) {
    const idx = m.index ?? 0;
    for (let i = cursor; i < idx; i++) {
      text += content[i];
      starts.push(i);
      ends.push(i + 1);
    }
    text += m[0].startsWith("<!--") ? " " : projectionBoundaryForTag(m[0]);
    starts.push(idx);
    ends.push(idx + m[0].length);
    cursor = idx + m[0].length;
  }
  for (let i = cursor; i < content.length; i++) {
    text += content[i];
    starts.push(i);
    ends.push(i + 1);
  }
  return { text, starts, ends };
}

function locateFactReplacements(
  visible: string,
  facts: string,
  factsSupplied: boolean,
): LocatedReplacement[] {
  const traceable = (token: string): boolean =>
    token.length > 0 && facts.includes(token.toLowerCase());
  const out: LocatedReplacement[] = [];
  const push = (start: number, end: number, kind: FactKind, original: string) => {
    if (end > start) out.push({ start, end, kind, original });
  };

  // Prices (guard class 10): every currency amount that does not
  // trace to provided facts and is not a clearly labeled sample
  // price. Runs exactly when the guard's classes 10–11 run: when a
  // facts text was supplied at all (even an empty one — the guard
  // then traces nothing, and every amount is unverified).
  if (factsSupplied) {
    for (const m of visible.matchAll(/\$\s?\d[\d,]*(?:\.\d{2})?\b/g)) {
      const amount = m[0].replace(/\s/g, "");
      const bare = amount.replace(/^\$/, "").replace(/,/g, "");
      if (traceable(amount) || traceable(bare) || traceable(`$${bare}`)) continue;
      const priceWindow = visible.slice(
        Math.max(0, (m.index ?? 0) - 120),
        (m.index ?? 0) + 320,
      );
      // Round 23 R8: the sample label reads across markup
      // boundaries, exactly as the guard's class 10 does.
      if (/\b(sample|example|demo)(?:\s|<[^>]*>)+price\b/i.test(priceWindow)) continue;
      push(m.index ?? 0, (m.index ?? 0) + m[0].length, "price", m[0]);
    }

    // Opening hours (guard class 11): closed-day / open-daily /
    // weekday time-range claims not traceable to provided facts.
    // The TRACE is the guard's own (hoursClaimIsTraceable over
    // the shared business-hours parser, guard profile — PR
    // #1362 follow-up, Fix 2, 2026-12-22): settlement judges
    // hours exactly as the guard does, exact-range rule and
    // all. The trace this block carried before — the weekday
    // appears in the facts + the facts contain any digit — was
    // the retired round-1 rule round 2 removed from the guard
    // for laundering invented hours (facts stating "Open
    // Monday 9 AM to 5 PM" passed a page's "Monday: 8 AM –
    // 8 PM" as provided, and settlement left it standing).
    // Run-6 correction (2026-12-20): matched on the visible-text
    // PROJECTION (tags collapsed to single whitespace, boundary strength kept — the guard's
    // class-11 surface), because generated hours rows split the day
    // and the time across sibling elements and the raw-byte patterns
    // never saw them adjacent. The projection carries an index map
    // back into raw coordinates, so the substitution splices the
    // whole raw span (elements and all) and the placeholder lands
    // where the claim was rendered. The day-first closed form
    // ("Sunday Closed") is covered too — it matched nothing before.
    const projection = projectionWithIndexMap(visible);
    // Round 14 (coverage): the claims substituted are exactly
    // the guard's own enumeration (hoursClaimsInText) — every
    // whole claim on the page, day lists and stitched
    // continuation ranges included, in the guard's full claim
    // grammar (24-hour and bare-meridiem rows too, which this
    // block's narrower am/pm-only patterns used to miss). A
    // tracing row never shields a false closure beside it, and
    // a stitched row with one unsupported range is substituted
    // whole: the claim as stated does not trace.
    for (const m of hoursClaimsInText(projection.text)) {
      const claim = m.text.trim().toLowerCase().replace(/\s+/g, " ");
      if (hoursClaimIsTraceable(claim, facts)) continue;
      let start = projection.starts[m.index];
      const end = projection.ends[m.index + m.text.length - 1];
      if (start === undefined || end === undefined) continue;
      // Run 8 repeat (secondary, 2026-12-20): keep the day
      // label. The weekday-range and weekday-closed patterns
      // OPEN with the weekday the claim is about; replacing the
      // whole span consumed the label too, leaving the repeat's
      // Hours section as three identical "[Your opening hours]"
      // cells with no day structure at all. Advance the
      // replacement start past the weekday prefix (and its
      // colon) so the settled row keeps its label: "Monday -
      // Friday: [Your opening hours]", "Sunday [Your opening
      // hours]". The closed-on/open-daily patterns do not start
      // with a weekday and keep the whole-span replacement.
      const weekday = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?`;
      const dayPrefix = m.text.match(
        new RegExp(
          "^" + weekday +
            String.raw`(?:\s*[-\u2013\u2014]\s*` + weekday +
            String.raw`|\s+(?:to|through|thru)\s+` + weekday +
            String.raw`|\s*(?:,|&|\/)\s*(?:and\s+)?` + weekday +
            String.raw`|\s+and\s+` + weekday +
            String.raw`)*(?:\s*\|\s*|\s*,?\s*:?\s+)`,
          "i",
        ),
      );
      if (dayPrefix && dayPrefix[0].length < m.text.length) {
        const advanced = projection.starts[m.index + dayPrefix[0].length];
        if (advanced !== undefined && advanced > start && advanced < end) {
          start = advanced;
        }
      }
      push(start, end, "hours", m.text);
    }
  }

  // Placeholder contact details (guard class 5): a made-up phone
  // number, example email, or made-up street address presented as
  // the business's real contact details. These are definitionally
  // fake (not "unprovided"), so facts do not excuse them — the same
  // rule the guard applies.
  // Round 14: EVERY occurrence is substituted — a fictional-safe
  // first phone must not shield a placeholder second one, and a
  // second example email / made-up address is substituted too.
  for (const m of visible.matchAll(/\b\d{3}\D{0,2}555[-.\s](\d{4})\b/g)) {
    const line = parseInt(m[1], 10);
    if (!(line >= 100 && line <= 199)) {
      push(m.index ?? 0, (m.index ?? 0) + m[0].length, "phone", m[0]);
    }
  }
  for (const m of visible.matchAll(/[\w.+-]+@(?:example\.(?:com|org|net)|yourdomain\.com)\b/gi)) {
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, "email", m[0]);
  }
  for (const m of visible.matchAll(
    /\b1234?\s+(?:main|oak|elm|maple|anywhere|example)\s*(?:street|st\.|road|rd\.|avenue|ave\.|lane|ln\.|drive|dr\.)?/gi,
  )) {
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, "address", m[0]);
  }

  // Deterministic order, overlaps resolved in favour of the earliest
  // (then longest) match so splicing never double-replaces a span.
  out.sort((a, b) => a.start - b.start || b.end - a.end);
  const deduped: LocatedReplacement[] = [];
  let coveredUntil = -1;
  for (const r of out) {
    if (r.start < coveredUntil) continue;
    deduped.push(r);
    coveredUntil = r.end;
  }
  return deduped;
}

/**
 * Replace every fact-gap item in the given files with its marked
 * placeholder. Returns the full file set (unchanged files included,
 * byte-identical) and every substitution made.
 */
export function substituteUnverifiedFacts(input: {
  files: FabricationCheckFile[];
  providedFacts?: string;
}): { files: FabricationCheckFile[]; substitutions: FactSubstitution[] } {
  const facts = (input.providedFacts ?? "").toLowerCase();
  const substitutions: FactSubstitution[] = [];
  const files = (input.files ?? []).map((file) => {
    if (!file || !isPlaceholderScannablePath(file.path)) return file;
    const content = file.content ?? "";
    if (!content) return file;
    const replacements = locateFactReplacements(
      visibleCopy(content),
      facts,
      input.providedFacts !== undefined,
    );
    if (replacements.length === 0) return file;
    let next = content;
    // Splice from the end backwards so earlier indices stay valid.
    for (const r of [...replacements].sort((a, b) => b.start - a.start)) {
      next = next.slice(0, r.start) + FACT_PLACEHOLDERS[r.kind] + next.slice(r.end);
      substitutions.unshift({
        file: file.path,
        kind: r.kind,
        original: r.original.trim(),
        placeholder: FACT_PLACEHOLDERS[r.kind],
      });
    }
    return { path: file.path, content: next };
  });
  return { files, substitutions };
}

// ─── Settlement ──────────────────────────────────────────────────────

export type PlaceholderSettlementStatus =
  | "clean"
  | "placeholder-completed"
  | "blocked";

export interface PlaceholderSettlement {
  status: PlaceholderSettlementStatus;
  /** Files whose content changed and must be written back. Empty
   *  unless the status is "placeholder-completed" — a blocked build
   *  gets no partial fix written over it. */
  changedFiles: FabricationCheckFile[];
  substitutions: FactSubstitution[];
  /** Violations that still block the build (all of them, when the
   *  original set contained any blocking class; the recheck's
   *  leftovers when substitution could not clear a fact-gap class). */
  remainingViolations: FabricationViolation[];
}

/**
 * Settle one fabrication-guard result the run-5 way: fact gaps are
 * substituted and flagged, the build completes; fabricated proof or
 * copy still blocks, untouched.
 */
export function settleFabricationWithPlaceholders(input: {
  files: FabricationCheckFile[];
  violations: FabricationViolation[];
  providedFacts?: string;
}): PlaceholderSettlement {
  const violations = input.violations ?? [];
  if (violations.length === 0) {
    return { status: "clean", changedFiles: [], substitutions: [], remainingViolations: [] };
  }
  const { blocking } = partitionFabricationViolations(violations);
  if (blocking.length > 0) {
    return {
      status: "blocked",
      changedFiles: [],
      substitutions: [],
      remainingViolations: violations,
    };
  }
  const { files, substitutions } = substituteUnverifiedFacts({
    files: input.files,
    providedFacts: input.providedFacts,
  });
  if (substitutions.length === 0) {
    // The guard flagged a fact gap this settlement cannot locate for
    // substitution — never dress that up as settled.
    return {
      status: "blocked",
      changedFiles: [],
      substitutions: [],
      remainingViolations: violations,
    };
  }
  const recheck = validateNoFabricatedContent({
    files,
    providedFacts: input.providedFacts,
  });
  if (recheck.violations.length > 0) {
    return {
      status: "blocked",
      changedFiles: [],
      substitutions,
      remainingViolations: recheck.violations,
    };
  }
  const changedFiles = files.filter((f) => {
    const before = (input.files ?? []).find((o) => o.path === f.path);
    return before !== undefined && before.content !== f.content;
  });
  return {
    status: "placeholder-completed",
    changedFiles,
    substitutions,
    remainingViolations: [],
  };
}

// ─── User-facing notes ───────────────────────────────────────────────

const FACT_KIND_LABELS: Record<FactKind, string> = {
  price: "a price",
  hours: "opening hours",
  phone: "a phone number",
  email: "an email address",
  address: "a street address",
};

/**
 * The flag that rides a placeholder-completed build's closing text:
 * what was marked, with which placeholder, in plain words. The build
 * FINISHED — this note is a to-do list for the owner, not a failure.
 */
export function placeholderFlagsNote(substitutions: FactSubstitution[]): string {
  if (substitutions.length === 0) return "";
  const byKind = new Map<FactKind, { count: number; placeholder: string }>();
  for (const s of substitutions) {
    const entry = byKind.get(s.kind) ?? { count: 0, placeholder: s.placeholder };
    entry.count += 1;
    byKind.set(s.kind, entry);
  }
  const parts = [...byKind.entries()].map(
    ([kind, { count, placeholder }]) =>
      `${FACT_KIND_LABELS[kind]}${count > 1 ? ` (×${count})` : ""} shown as ${placeholder}`,
  );
  const list =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return (
    `One thing to fill in when you can: ${list}. ` +
    `Those details weren't in your brief, so the page marks the spots instead of inventing them — ` +
    `tell me the real ones and I'll swap them in.`
  );
}

/**
 * The flag for a thin-image-coverage gap on a build that COMPLETED
 * (run-6 settlement, Larry's fact-gap philosophy applied to photos):
 * a page that ships at least one real, on-topic photograph but fewer
 * than the three a visual marketing page wants is a gap to name —
 * not a failed run. The findings arrive pre-worded by the audit
 * ("(thin image coverage: N distinct photo(s), >=3 required …)");
 * this composer states the consequence plainly: the build finished,
 * the photos on the page are real, and adding more is the owner's
 * call. Zero-photo pages and mismatched photos never reach this
 * note — those still block upstream.
 */
export function coverageFlagsNote(findings: string[]): string {
  const list = [...new Set(findings ?? [])].filter(Boolean);
  if (list.length === 0) return "";
  const thin = list.filter((f) => /thin image coverage/.test(f));
  const other = list.filter((f) => !/thin image coverage/.test(f));
  const parts: string[] = [];
  if (thin.length > 0) {
    const counts = thin
      .map((f) => f.match(/(\d+)\s+distinct photo/)?.[1])
      .filter((n): n is string => n !== undefined);
    const countText =
      counts.length > 0 ? ` It currently shows ${counts.join(" and ")} distinct photo(s).` : "";
    parts.push(
      `One thing to know about the photos: the page has fewer real photographs than a visual page like this ` +
        `usually carries (three or more is the aim).${countText} Every photo on the page is real and on-topic — ` +
        `nothing mismatched was placed — and the build finished. Add more photos whenever you're ready and the page will use them.`,
    );
  }
  // Non-count visual flags (run 7: a gallery section removed because
  // no verified photo could be placed in it; an empty gallery section
  // found on a page enrichment did not process) get their own plain
  // wording — the photo-count text above must not be stretched over
  // findings it does not describe.
  if (other.length > 0) {
    parts.push(
      `One visual change to know about: ${other.join("; ")}. The page was not left carrying an empty section.`,
    );
  }
  return parts.join("\n\n");
}

/**
 * The verified-file statement for a completed build's closing text
 * (criterion: LiTT says it wrote the page only from verified file
 * state, with the real count). `verifiedPaths` must come from actual
 * workspace evidence (read-back or listing), never from the model's
 * own claim — this composer only words what the caller verified.
 */
export function verifiedFilesNote(verifiedPaths: string[]): string {
  const paths = [...new Set(verifiedPaths ?? [])].filter(Boolean);
  if (paths.length === 0) return "";
  const names = paths.map((p) => p.replace(/^\/+/, ""));
  const shown = names.slice(0, 4).join(", ");
  const more = names.length > 4 ? `, and ${names.length - 4} more` : "";
  return names.length === 1
    ? `File check: the page is written and on disk — 1 file verified (${shown}).`
    : `File check: the build's files are written and on disk — ${names.length} files verified (${shown}${more}).`;
}
