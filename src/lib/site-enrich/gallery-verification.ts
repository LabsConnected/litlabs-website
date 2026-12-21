/**
 * Gallery verification — the photo-vs-label check (Larry ruling,
 * 2026-12-19, after run 5).
 *
 * The defect that survived five acceptance runs: a photo went on the
 * page under a caption it does not match — a woman holding puppies
 * captioned "groomer brushing fluffy dog", an empty road and a foggy
 * landscape captioned as grooming photos. The pipeline already scored
 * provider candidates at RESOLVE time, but the score was taken
 * against whatever query produced the candidate — and the enrichment
 * fallbacks (broader keywords, then the bare site topic) silently
 * lowered the bar, so a photo that merely matched "dog grooming" in
 * general could land in a slot labelled with a specific subject.
 *
 * This module is the check at the point of placement: the winning
 * candidate's OWN provider description (Pexels alt text, Openverse
 * title/tags) is judged against the slot's ORIGINAL intended subject
 * — the label the photo will carry on the page — by the existing
 * metadata relevance scorer's hard rules plus a stricter
 * label-coverage bar (PLACEMENT_MIN_COVERAGE). The verdicts:
 *
 * - "verified":    the provider's own description matches the label.
 * - "mismatch":    the description says the photo shows something
 *                  else. The caller swaps in another candidate
 *                  (bounded attempts) or leaves the slot out — a
 *                  mismatched photo never goes on the page.
 * - "unverifiable": the candidate carries no provider description
 *                  at all (the LoremFlickr lane constructs its URL
 *                  from the keywords and returns no metadata), so
 *                  there is nothing to check against. The caller
 *                  records it as unverified in the run evidence —
 *                  it is never reported as verified.
 *
 * What this check CANNOT do, stated plainly: it reads metadata, not
 * pixels. A provider whose alt text lies about the photo defeats it,
 * and photos with no metadata cannot be checked at all. It closes
 * the labelled-photo gap the pipeline's own data supports; it is not
 * image recognition.
 */

import {
  scoreRelevance,
  tokenize,
  topicGroups,
  type ImageCandidateSignals,
  type RelevanceVerdict,
} from "./relevance";

export type GalleryVerdict = "verified" | "mismatch" | "unverifiable";

export interface GalleryVerification {
  verdict: GalleryVerdict;
  /** The underlying relevance score (0 when nothing could be scored). */
  score: number;
  reasons: string[];
}

/**
 * The placement bar: the share of the label's subject tokens the
 * photo's own description must cover before the photo may carry
 * that label. Deliberately stricter than the resolver's recall
 * threshold (0.34, tuned so a slot finds SOME photo): placement is
 * the last gate before the page, and run 5's headline mismatch —
 * "woman holding puppies at a dog grooming salon" under the label
 * "groomer brushing fluffy dog" — covers exactly half its label
 * (groom, dog; no brushing, no fluffy) and passed the recall bar.
 * A photo that cannot cover most of the words in its own caption
 * is not the photo the caption describes.
 */
export const PLACEMENT_MIN_COVERAGE = 0.6;

/** Token pairs that count as covering each other (mirrors the
 *  recall aid in relevance.ts — kept tiny and obvious). */
const COVERAGE_SYNONYMS: Record<string, string[]> = {
  dog: ["puppy"],
  puppy: ["dog"],
  cat: ["kitten"],
  kitten: ["cat"],
  bike: ["bicycle"],
  bicycle: ["bike"],
  car: ["automobile"],
  automobile: ["car"],
};

/** Share of the subject's content tokens covered by the candidate's
 *  own description (alt/title/tags — never the URL, which for
 *  keyword-constructed lanes would be the query grading itself).
 *
 *  Coverage counts synonym GROUPS (topicGroups, shared with the
 *  recall scorer), not raw tokens: run 7's trace showed the two
 *  vocabularies disagreeing — scoreRelevance accepted "A dog being
 *  groomed at a pet salon" for the label "dog grooming" (coverage
 *  1.00, groomed ∈ groom's synonym group) while this check, matching
 *  raw stemmed tokens only, counted 0.5 ("groomed" ≠ "groom") and
 *  rejected the photo at placement. The most natural provider
 *  descriptions use past-tense forms; a verifier that cannot see
 *  them shrinks the verified pool at every slot. The bar itself
 *  (PLACEMENT_MIN_COVERAGE of the label's GROUPS) is unchanged. */
export function labelCoverage(
  subject: string,
  signals: ImageCandidateSignals,
): number {
  const groups = topicGroups(subject.replace(/,/g, " "));
  if (groups.length === 0) return 0;
  const carried = new Set<string>([
    ...tokenize(signals.altText ?? ""),
    ...tokenize(signals.title ?? ""),
    ...(signals.tags ?? []).flatMap((t) => tokenize(t)),
  ]);
  const covered = groups.filter((group) =>
    group.some((token) => {
      // Group members arrive both stemmed (the head token) and raw
      // (synonyms); a carried token may match either form.
      const forms = [token, ...(tokenize(token) ?? [])];
      return forms.some(
        (form) =>
          carried.has(form) ||
          (COVERAGE_SYNONYMS[form] ?? []).some((syn) => carried.has(syn)),
      );
    }),
  );
  return covered.length / groups.length;
}

function hasUsableSignals(signals: ImageCandidateSignals | undefined): boolean {
  if (!signals) return false;
  return Boolean(
    (signals.altText && signals.altText.trim()) ||
      (signals.title && signals.title.trim()) ||
      (signals.tags && signals.tags.some((t) => t && t.trim())),
  );
}

/**
 * Run 8 (2026-12-20): a photo whose provider description was
 * "veterinarian examining puppy" shipped in a dog-grooming gallery
 * as verified — because the slot's verification subject had
 * degenerated to a bare animal label ("puppy"), token coverage
 * counted the shared word "puppy" as a full match, and the relevance
 * scorer's vet-exam rejection only fires for grooming topics, so a
 * bare-animal label let a different ACTIVITY through on a shared
 * token. Placement rule: when the candidate's own description
 * carries a vet / medical-exam activity the label itself does not
 * name, the photo is a mismatch for that label — no matter how many
 * animal tokens they share. The domain is deliberately narrow
 * (medical-exam activity only); scene and context rules stay with
 * the relevance scorer.
 */
const VET_DOMAIN_TOKENS = new Set([
  "vet",
  "veterinarian",
  "veterinary",
  "clinic",
  "examin",
  "examination",
  "exam",
  "checkup",
  "stethoscope",
  "syringe",
  "vaccination",
  "injection",
]);

function describedTokens(signals: ImageCandidateSignals): string[] {
  return [
    ...tokenize(signals.altText ?? ""),
    ...tokenize(signals.title ?? ""),
    ...(signals.tags ?? []).flatMap((t) => tokenize(t)),
  ];
}

function namesVetDomain(text: string): boolean {
  const tokens = new Set(topicGroups(text.replace(/,/g, " ")).flat());
  return [...VET_DOMAIN_TOKENS].some((t) => tokens.has(t));
}

function domainConflictToken(
  subject: string,
  signals: ImageCandidateSignals,
  pageSubject?: string,
): string | null {
  // Which subject arbitrates the stand-down: when the caller knows
  // the PAGE's actual subject, the page decides — a slot label that
  // names the vet domain does NOT rescue a vet photo on a page whose
  // subject is something else (run 8 repeat, 2026-12-20: a grooming
  // page's gallery slot was authored "veterinarian examining puppy",
  // the label-level stand-down waved the vet photo through at
  // coverage 1.0, and the photo shipped in a dog-grooming gallery for
  // the third consecutive run). Without page context, the label
  // itself arbitrates, exactly as before (a vet clinic's own page).
  const page = pageSubject?.replace(/,/g, " ").trim();
  const standsDown = page
    ? namesVetDomain(page)
    : namesVetDomain(subject.replace(/,/g, " ").trim());
  if (standsDown) return null;
  return describedTokens(signals).find((t) => VET_DOMAIN_TOKENS.has(t)) ?? null;
}

/**
 * Place-name / location tokens (run 8 repeat, 2026-12-20): the
 * distilled photo subject for the repeat's grooming page came out
 * as "groom lake" — the business sits in Spring Lake, so the place
 * name's tokens flooded the page-frequency distillation — and a
 * keyword lane degraded to the bare token "lake" served a desert
 * dirt-road landscape into the gallery. A place name is WHERE the
 * business is, never WHAT a photo of its work shows: these tokens
 * are stripped from verification subjects (labels and page
 * subjects) before coverage is judged, so a landscape can never
 * satisfy a subject slot by matching the scenery word, and a real
 * subject photo is never rejected for failing to name the town.
 * Geographic features, US state names, and their fragments.
 */
const PLACE_TOKENS = new Set([
  // Geographic features / scenery words.
  "lake", "river", "ocean", "sea", "beach", "shore", "seaside",
  "mountain", "mount", "valley", "island", "bay", "harbor", "harbour",
  "creek", "pond", "falls", "spring", "forest", "desert", "coast",
  "coastal", "downtown", "uptown", "city", "town", "county",
  // US state names and their fragments (tokenized forms).
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado",
  "connecticut", "delaware", "florida", "georgia", "hawaii", "idaho",
  "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana",
  "maine", "maryland", "massachusetts", "michigan", "minnesota",
  "mississippi", "missouri", "montana", "nebraska", "nevada",
  "ohio", "oklahoma", "oregon", "pennsylvania", "tennessee", "texas",
  "utah", "vermont", "virginia", "washington", "wisconsin", "wyoming",
  "carolina", "dakota", "york", "hampshire", "jersey", "columbia",
]);

/**
 * The subject with place-name tokens removed. Falls back to the
 * original text when stripping would leave nothing (a slot that is
 * genuinely ABOUT a place — a lakeside venue's own gallery — keeps
 * its subject rather than verifying against an empty string).
 */
export function stripPlaceTokens(text: string): string {
  const words = text.replace(/,/g, " ").split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => {
    // Raw word first ("texas", "falls"), then stemmed forms
    // ("springs" → "spring"): stemming alone strands s-ending
    // place names in forms the set does not carry.
    if (PLACE_TOKENS.has(w.toLowerCase())) return false;
    const forms = tokenize(w);
    return forms.length === 0 || !forms.every((f) => PLACE_TOKENS.has(f));
  });
  return kept.length > 0 ? kept.join(" ") : text;
}

/** Animal groups for the placement anchor rule: the token that
 *  names the animal and the forms that count as showing it. */
const ANIMAL_GROUPS: Record<string, string[]> = {
  dog: ["dog", "puppy"],
  puppy: ["puppy", "dog"],
  cat: ["cat", "kitten"],
  kitten: ["kitten", "cat"],
  horse: ["horse"],
  bird: ["bird"],
  fish: ["fish"],
  pet: ["pet", "dog", "cat", "puppy", "kitten", "horse", "bird", "fish"],
};

/** Labels that ask for the PREMISES, not the subject: an interior
 *  or storefront shot is a photo of the business's place, and the
 *  anchor rule below does not apply to it (an About section's
 *  "grooming salon interior" photo legitimately shows the salon,
 *  dog or no dog). */
const PREMISES_TOKENS = new Set([
  "interior", "storefront", "exterior", "facade", "premises", "shopfront",
]);

/**
 * The anchor rule (run 8 repeat): when the subject — the slot label
 * or the PAGE's subject — names an animal, a photo whose own
 * description shows no instance of that animal is not a photo of
 * the subject, whatever else it covers. Label-only judging let
 * animal-free photos into animal-business slots whenever the label
 * happened not to repeat the animal word ("grooming salon" on a
 * dog-grooming page accepting a chairs-and-mirrors interior).
 * Returns the missing animal token, or null when anchored.
 */
function missingAnchorAnimal(
  subjects: string[],
  signals: ImageCandidateSignals,
): string | null {
  const labelTokens = new Set(
    topicGroups(subjects[0].replace(/,/g, " ")).flat(),
  );
  if ([...PREMISES_TOKENS].some((t) => labelTokens.has(t))) return null;
  const carried = new Set(describedTokens(signals));
  for (const subject of subjects) {
    for (const group of topicGroups(subject.replace(/,/g, " "))) {
      for (const token of group) {
        const forms = ANIMAL_GROUPS[token];
        if (!forms) continue;
        if (!forms.some((f) => carried.has(f))) return token;
      }
    }
  }
  return null;
}

/**
 * Verify one candidate against the subject it will be labelled with
 * on the page (the slot's intended caption/subject): the shared
 * scorer's hard rejections first (wrong subject class entirely —
 * a person for a non-person topic, no animal for an animal topic,
 * signage, a vet exam for a grooming topic, a non-photograph), then
 * the placement coverage bar above.
 *
 * `pageSubject` (run 8 repeat): the PAGE's actual subject, when the
 * caller knows it. Two rules judge against the page, not just the
 * label: the vet-domain stand-down is arbitrated by the page (a
 * vet-named label on a grooming page does not rescue a vet photo),
 * and the anchor rule requires the page's named animal to actually
 * appear in the photo's description. Place-name tokens are stripped
 * from BOTH subjects before judging: a location is where the
 * business is, never what its photos show.
 */
export function verifyImageForSubject(
  subject: string,
  signals: ImageCandidateSignals | undefined,
  opts?: { pageSubject?: string },
): GalleryVerification {
  if (!hasUsableSignals(signals)) {
    return {
      verdict: "unverifiable",
      score: 0,
      reasons: ["candidate carries no provider description to check against its label"],
    };
  }
  const effectiveSubject = stripPlaceTokens(subject);
  const pageSubject = opts?.pageSubject?.trim()
    ? stripPlaceTokens(opts.pageSubject)
    : undefined;
  const conflict = domainConflictToken(effectiveSubject, signals!, pageSubject);
  if (conflict) {
    return {
      verdict: "mismatch",
      score: 0,
      reasons: [
        `the photo's own description signals a vet/medical exam ("${conflict}") ` +
          `but the page's subject "${pageSubject ?? effectiveSubject}" does not name one — a different activity, ` +
          `not the page's subject`,
      ],
    };
  }
  const missingAnimal = missingAnchorAnimal(
    pageSubject ? [effectiveSubject, pageSubject] : [effectiveSubject],
    signals!,
  );
  if (missingAnimal) {
    return {
      verdict: "mismatch",
      score: 0,
      reasons: [
        `the photo's own description shows no ${missingAnimal} — the subject it would illustrate ` +
          `names one, so this photo is not a photo of the subject`,
      ],
    };
  }
  const verdict: RelevanceVerdict = scoreRelevance(effectiveSubject, signals!);
  if (verdict.unknown) {
    return { verdict: "unverifiable", score: verdict.score, reasons: verdict.reasons };
  }
  if (!verdict.accept) {
    return { verdict: "mismatch", score: verdict.score, reasons: verdict.reasons };
  }
  const coverage = labelCoverage(effectiveSubject, signals!);
  if (coverage < PLACEMENT_MIN_COVERAGE) {
    return {
      verdict: "mismatch",
      score: verdict.score,
      reasons: [
        `the photo's own description covers only ${Math.round(coverage * 100)}% of its label "${subject}" — ` +
          `it does not show everything the label names`,
      ],
    };
  }
  return { verdict: "verified", score: verdict.score, reasons: verdict.reasons };
}

/**
 * Bounded candidate selection: walk at most `maxAttempts` candidates
 * and pick the first whose provider description VERIFIES against the
 * subject. Mismatched and unverifiable candidates are passed over
 * while the bound lasts — an unverifiable photo is never dressed up
 * as a verified pick. Returns null when no candidate verifies, so
 * the caller leaves the slot out (or applies its own explicitly
 * recorded unverified policy at a different layer).
 */
export function selectVerifiedCandidate<
  T extends { signals?: ImageCandidateSignals },
>(
  subject: string,
  candidates: ReadonlyArray<T>,
  maxAttempts = 3,
  opts?: { pageSubject?: string },
): { picked: T | null; verdicts: GalleryVerification[] } {
  const verdicts: GalleryVerification[] = [];
  const bound = Math.max(0, Math.min(maxAttempts, candidates.length));
  for (let i = 0; i < bound; i++) {
    const verification = verifyImageForSubject(subject, candidates[i].signals, opts);
    verdicts.push(verification);
    if (verification.verdict === "verified") {
      return { picked: candidates[i], verdicts };
    }
  }
  return { picked: null, verdicts };
}

/**
 * Does a piece of page-authored text (an <img> alt the model wrote)
 * itself announce a vet/medical-exam subject the page's subject
 * does not name? The enrichment repair pass uses this for refs it
 * cannot verify from provider metadata (external hotlinks it would
 * otherwise rehost blind, local refs a tool placed): when the tag's
 * OWN label declares a different activity than the page's subject,
 * the ref is treated as a mismatched slot and replaced through the
 * verified chain instead of being waved through. Returns the
 * conflicting token, or null.
 */
export function descriptionDomainConflict(
  description: string,
  pageSubject: string,
): string | null {
  const text = description?.trim();
  if (!text) return null;
  return domainConflictToken(
    stripPlaceTokens(text),
    { altText: text },
    stripPlaceTokens(pageSubject),
  );
}
