import "server-only";

/**
 * Image relevance gate for the static-site enrichment pass.
 *
 * Why this exists (proven live 2026-11-28): the resolver's provider chain
 * returned the first FETCHABLE url and nothing ever scored a candidate
 * against the slot's topic — so a keyword-agnostic random photo (Picsum)
 * or an unchecked Openverse result could land a hot-spring picture in a
 * bike-shop gallery. This gate scores the signals a candidate carries
 * (alt text, title, tags, URL tokens) against the slot topic and only
 * lets on-topic candidates through. Rejection falls through to the next
 * candidate, then the next provider, and finally to the caller's honest
 * placeholder — an off-topic photo is never better than no photo.
 *
 * The scorer is deliberately an interface: this metadata implementation
 * is the default today; a semantic (CLIP-style) scorer can sit behind the
 * same interface later without touching the selection logic. The resolver
 * never downloads image bytes before selection, so a pixel-based scorer
 * needs a fetch/decode budget decision first — that is future work, not
 * a silent dependency added here.
 */

export interface ImageCandidateSignals {
  altText?: string;
  title?: string;
  tags?: string[];
  url?: string;
}

export interface RelevanceVerdict {
  /** Weighted topic coverage, 0..1. */
  score: number;
  accept: boolean;
  /** True when the candidate carried no usable signals at all. */
  unknown: boolean;
  reasons: string[];
}

export interface RelevanceScorer {
  score(
    topic: string,
    signals: ImageCandidateSignals,
  ): Promise<RelevanceVerdict>;
}

/** A candidate must cover at least this share of the topic's tokens
 *  (weighted) to pass. One-token topics pass on any genuine match. */
export const RELEVANCE_THRESHOLD = 0.34;

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "in", "on", "at", "to", "for",
  "with", "by", "from", "photo", "photograph", "image", "picture",
  "professional", "high", "quality", "natural", "lighting",
  // Framing descriptors, not subjects (2026-12-13 dog proof): a
  // "dog after grooming portrait" slot required a literal "portrait"
  // match as head noun, rejecting every real dog photo. "after" is
  // temporal filler with the same diluting effect.
  "portrait", "closeup", "after", "before", "gallery",
]);

/** Minimal synonym expansion for the pairs real slots actually use.
 *  Keep this tiny and obvious — it is a recall aid, not a thesaurus. */
const SYNONYMS: Record<string, string[]> = {
  bike: ["bicycle"],
  bicycle: ["bike"],
  car: ["automobile"],
  automobile: ["car"],
  shop: ["workshop", "store"],
  workshop: ["shop"],
  store: ["shop"],
  // Pet-care vocabulary (2026-12-13 dog proof): providers label these
  // "vet", "checkup", "dog" — never "veterinarian examining puppy".
  veterinarian: ["vet", "veterinary"],
  vet: ["veterinarian", "veterinary"],
  veterinary: ["vet", "veterinarian"],
  examin: ["examination", "exam", "checkup", "check"],
  examination: ["examin", "exam", "checkup"],
  exam: ["examin", "examination", "checkup"],
  checkup: ["examin", "examination", "exam"],
  puppy: ["dog"],
  dog: ["puppy"],
  kitten: ["cat"],
  cat: ["kitten"],
  groom: ["grooming", "groomed"],
  groomed: ["groom", "grooming"],
  bath: ["bathing"],
  bathing: ["bath"],
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  // Verb/actor forms of the same subject must meet: "grooming" and
  // "groomer" both stem to "groom", "brushing" to "brush"
  // (2026-12-12 dog proof — Openverse "Dog Grooming" titles were
  // relevance-rejected against a "groomer brushing" slot topic).
  if (word.length > 6 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 6 && word.endsWith("er")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    // Two stemming passes: a plural of an -er word ("groomers")
    // sheds its -s on the first pass and its -er on the second, so
    // it meets the same stem as "groomer"/"groom" — a single pass
    // left "groomers" stranded as "groomer", and run 7's trace
    // showed on-topic photos ("A dog at the groomers…") rejected
    // for carrying the plural form of the topic's own head noun.
    .map((w) => stem(stem(w.trim())))
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

function topicTokens(topic: string): string[] {
  const raw = tokenize(topic.replace(/,/g, " "));
  const expanded = new Set<string>();
  for (const token of raw) {
    expanded.add(token);
    for (const syn of SYNONYMS[token] ?? []) expanded.add(syn);
  }
  return [...expanded];
}

/** One group per raw topic token: the token plus its synonyms. Coverage
 *  counts GROUPS, so synonym expansion widens recall without diluting
 *  the score (expanding "veterinarian" to vet/veterinary used to triple
 *  that token's weight in the denominator). Exported for the placement
 *  verifier (gallery-verification.ts): the label-coverage bar must
 *  judge with the SAME vocabulary as this scorer — run 7 proved the
 *  divergence, where scoreRelevance accepted "A dog being groomed…"
 *  for "dog grooming" at coverage 1.00 (groomed ∈ groom's group)
 *  while a separate raw-token coverage check counted 0.5 and
 *  rejected the photo at placement. */
export function topicGroups(topic: string): string[][] {
  return tokenize(topic.replace(/,/g, " ")).map((token) => [
    token,
    ...(SYNONYMS[token] ?? []),
  ]);
}

function signalTokens(signals: ImageCandidateSignals): {
  weighted: Map<string, number>;
  any: boolean;
} {
  const weighted = new Map<string, number>();
  let any = false;
  const add = (text: string | undefined, weight: number) => {
    if (!text) return;
    const tokens = tokenize(text);
    if (tokens.length > 0) any = true;
    for (const token of tokens) {
      weighted.set(token, Math.max(weighted.get(token) ?? 0, weight));
    }
  };
  // Tags are the provider's own topic labels — strongest signal.
  for (const tag of signals.tags ?? []) add(tag, 3);
  add(signals.title, 2);
  add(signals.altText, 2);
  add(signals.url, 1);
  return { weighted, any };
}

/**
 * Metadata relevance scorer. Token-equality matching only (no substring
 * matching — "motorcycle" must never satisfy a "bicycle" topic).
 */
export function scoreRelevance(
  topic: string,
  signals: ImageCandidateSignals,
  threshold: number = RELEVANCE_THRESHOLD,
): RelevanceVerdict {
  const wanted = topicTokens(topic);
  const { weighted, any } = signalTokens(signals);
  if (wanted.length === 0) {
    return {
      score: 0,
      accept: false,
      unknown: true,
      reasons: ["topic carried no usable tokens"],
    };
  }
  if (!any) {
    return {
      score: 0,
      accept: false,
      unknown: true,
      reasons: ["candidate carried no relevance signals"],
    };
  }
  // FR-093: a person/face candidate never satisfies a non-person topic
  // (a portrait tagged "wild" landed on a cake card), and the head noun
  // (last topic token — the item itself, e.g. "cake") must match.
  const PERSON_TOKENS = ["person", "people", "face", "portrait", "woman", "man", "girl", "boy", "selfie", "headshot"];
  const topicHasPerson = wanted.some((t) => PERSON_TOKENS.includes(t));
  const groomingActivityEarly = ["groom","grooming","bath","bathing","brush","brushing","trim","salon","spa"].some((t) => weighted.has(t));
  if (!topicHasPerson && !groomingActivityEarly && PERSON_TOKENS.some((t) => weighted.has(t))) {
    return {
      score: 0,
      accept: false,
      unknown: false,
      reasons: ["candidate signals a person/portrait for a non-person topic"],
    };
  }
  // Archetype polish (2026-12-12): an animal subject in the topic
  // must itself match — "cat resting in sunny window" accepted a
  // stained-glass window because window/sunny covered the score.
  const ANIMAL_TOKENS = ["dog", "cat", "puppy", "kitten", "pet", "horse", "bird", "fish"];
  const animalWanted = wanted.filter((t) => ANIMAL_TOKENS.includes(t));
  if (animalWanted.length && !animalWanted.some((t) => weighted.has(t) ||
      (t === "puppy" && weighted.has("dog")) || (t === "kitten" && weighted.has("cat")))) {
    return {
      score: 0,
      accept: false,
      unknown: false,
      reasons: [`candidate signals no ${animalWanted.join("/")} for an animal topic`],
    };
  }
  // Polish residuals (2026-12-13 dog proof): a storefront-sign photo
  // (signage + UK phone number) and a vet-exam photo landed in a
  // grooming gallery. Signage/text-heavy candidates never satisfy an
  // activity/gallery topic, and vet-exam candidates never satisfy a
  // grooming topic — unless the topic itself asks for that subject.
  const rawSignalText = [signals.title, signals.altText, ...(signals.tags ?? [])]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  // Real photography only (2026-12-18 live rerun): a gallery slot for
  // a groomer brushing a dog resolved to an ENGRAVING of a man with a
  // sword — its metadata carried the grooming words, so it scored
  // on-topic, and the person check above is bypassed whenever any
  // grooming-activity token is present. A non-photograph medium in
  // the candidate's own metadata (title/tags/alt/URL) is a hard
  // rejection regardless of topic coverage: enrichment exists to put
  // real photos on pages, and an illustration wearing the right tags
  // is still an illustration.
  if (
    /\b(engraving|engraved|illustration|illustrated|drawing|painting|clipart|clip[-\s]?art|vector|cartoon|sketch|woodcut|etching|lithograph|watercolou?r)\b/
      .test(`${rawSignalText} ${(signals.url ?? "").toLowerCase()}`)
  ) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate is not a photograph (illustration/engraving medium in metadata)"] };
  }
  const SIGNAGE_TOKENS = ["sign", "signage", "storefront", "shopfront", "facade", "lettering", "logo", "banner", "poster", "advertisement"];
  const topicAsksSignage = wanted.some((t) => SIGNAGE_TOKENS.includes(t) || t === "exterior" || t === "shop" || t === "store");
  const phoneLike = /(?:\+\d{1,3}[\s().-]?)?(?:\(?0\d{2,4}\)?[\s().-])\d{3,4}[\s().-]\d{3,4}\b/.test(rawSignalText);
  // "Dog Grooming by Heidi" — another business's name in the title is
  // signage/branding even when no sign token is tagged (Larry 2026-12-13).
  const otherBusinessName = /\b(?:grooming|salon|studio|shop|parlour|parlor)\s+by\s+[a-z]+\b/i.test(rawSignalText)
    || /\bby\s+heidi\b/i.test(rawSignalText);
  // Runs 15/16: another business's storefront titled with its trade
  // name ("Happy Hounds Dog Grooming", Wikimedia/Geograph premises
  // archives) carries the topic words in its NAME, so coverage and
  // the animal anchor both pass while the photo shows a building and
  // signage, no groomed dog. A title that is a proper business name
  // ending in the trade, or a location-archive host, is premises
  // imagery — rejected unless the topic asks for premises/signage.
  const titleText = (signals.title ?? "").trim();
  const businessTitleMatch = titleText.match(
    /^([A-Z][\w'&-]*(?:\s+[A-Z][\w'&-]*)*)\s+(?:Dog\s+)?(?:Grooming|Salon|Parlour|Parlor|Studio|Shop)$/,
  );
  // A generic description ("Dog Grooming") is not a business name:
  // the name part must carry a non-generic proper word.
  const GENERIC_TITLE_WORDS = new Set(["dog", "cat", "pet", "puppy", "grooming", "salon", "studio", "shop", "parlour", "parlor"]);
  const businessNameTitle =
    businessTitleMatch !== null &&
    businessTitleMatch[1].split(/\s+/).some((w) => !GENERIC_TITLE_WORDS.has(w.toLowerCase())) &&
    !/\b(dog|puppy|cat)\b.*\b(bath|brush|trim|groomed|being|enjoying|soapy|wet|fluffy)\b/i.test(titleText);
  const locationArchiveHost = /(?:^|\.)(geograph\.org\.uk)(?:[/:]|$)/i.test(
    (() => { try { return new URL(signals.url ?? "").hostname; } catch { return ""; } })(),
  );
  if (!topicAsksSignage && (SIGNAGE_TOKENS.some((t) => weighted.has(t)) || phoneLike || otherBusinessName || businessNameTitle || locationArchiveHost)) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate signals signage/storefront text for a non-signage topic"] };
  }
  const GROOMING_TOKENS = ["groom", "grooming", "groomed", "bath", "bathing", "brush", "brushing", "trim", "nail"];
  const VET_EXAM_TOKENS = ["vet", "veterinarian", "veterinary", "clinic", "examination", "exam", "checkup", "stethoscope", "syringe", "vaccination", "injection"];
  const topicIsGrooming = wanted.some((t) => GROOMING_TOKENS.includes(t));
  const topicAsksVet = wanted.some((t) => VET_EXAM_TOKENS.includes(t));
  if (topicIsGrooming && !topicAsksVet && VET_EXAM_TOKENS.some((t) => weighted.has(t))) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate signals a vet exam for a grooming topic"] };
  }
  const OUTDOOR_TOKENS = ["beach", "ocean", "shore", "seaside", "lake", "river", "forest", "mountain", "snow"];
  const topicAsksOutdoor = wanted.some((t) => OUTDOOR_TOKENS.includes(t));
  if (topicIsGrooming && !topicAsksOutdoor && OUTDOOR_TOKENS.some((t) => weighted.has(t))) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate signals an outdoor scene for a grooming topic"] };
  }
  const CONTEXT_TOKENS = ["pool","swimming","swim","office","desk","computer","grass","field","park","garden","sofa","couch","bedroom","kitchen"];
  const topicAsksContext = wanted.some((t) => CONTEXT_TOKENS.includes(t));
  if (topicIsGrooming && !topicAsksContext && CONTEXT_TOKENS.some((t) => weighted.has(t))) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate signals pool/office/outdoor-home context for a grooming topic"] };
  }
  const ACTIVITY_TOKENS = ["groom","grooming","groomed","bath","bathing","brush","brushing","trim","salon","spa","clipper","scissors","shampoo","dryer","towel"];
  if (topicIsGrooming && !ACTIVITY_TOKENS.some((t) => weighted.has(t))) {
    return { score: 0, accept: false, unknown: false, reasons: ["candidate shows an animal but no grooming activity"] };
  }
  let covered = 0;
  let maxWeight = 0;
  const matched: string[] = [];
  const groups = topicGroups(topic);
  for (const group of groups) {
    const hit = group.find((token) => weighted.has(token));
    if (hit !== undefined) {
      covered += 1;
      maxWeight = Math.max(maxWeight, weighted.get(hit) ?? 0);
      matched.push(hit);
    }
  }
  // Coverage is the primary measure; a match carried only by weak URL
  // tokens counts for less than one backed by tags/title/alt text.
  const coverage = groups.length ? covered / groups.length : 0;
  const score = coverage * (maxWeight >= 2 ? 1 : 0.5);
  const rawTokens = tokenize(topic.replace(/,/g, " "));
  const headNoun = rawTokens[rawTokens.length - 1];
  const headNounMatched =
    headNoun !== undefined &&
    (weighted.has(headNoun) || (SYNONYMS[headNoun] ?? []).some((syn) => weighted.has(syn)));
  const accept = score >= threshold && headNounMatched;
  return {
    score,
    accept,
    unknown: false,
    reasons: [
      accept
        ? `matched ${matched.join(", ")} (coverage ${coverage.toFixed(2)})`
        : `only matched ${matched.length ? matched.join(", ") : "nothing"} (coverage ${coverage.toFixed(2)}, needs ${threshold})`,
    ],
  };
}

export const metadataRelevanceScorer: RelevanceScorer = {
  async score(topic, signals) {
    return scoreRelevance(topic, signals);
  },
};
