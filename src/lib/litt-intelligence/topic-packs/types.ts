/**
 * Topic Packs — typed product knowledge for site generation.
 *
 * A pack is DATA, not a code path: one object per site category that
 * knows what a complete, professional site for that topic contains —
 * required sections, working blocks (form / booking / map / payments /
 * hours / reviews), on-topic image subjects, copy rules, and SEO shape.
 * The planner brief, the plan validator, and the acceptance tests all
 * consume the same object, so a topic's bar can never drift between
 * "what we told the model" and "what we checked".
 *
 * Spec: TOPIC-PACKS-SPEC-2026-11-19.md (§1). Packs ship with the app
 * and change by PR; they are never user data.
 */

export type PackBlockKind =
  | "form"
  | "booking"
  | "map"
  | "gallery"
  | "payments"
  | "hours"
  | "reviews";

export type PackFormKind = "quote" | "contact" | "reservation" | "intake";

export interface PackSectionReq {
  /** A compose section kind (must exist in site-compose's KNOWN_KINDS). */
  kind: string;
  /**
   * Alternative kinds that also satisfy this requirement — §3 phrases
   * several roofing rows as "features or about"; the primary `kind` is
   * the preferred home, any of `altKinds` also counts.
   */
  altKinds?: string[];
  /** Human label — "Services" — used in briefs and error messages. */
  label: string;
  /** Acceptable heading shapes for the presence checker. */
  headingHints: string[];
  /** Minimum item count for the matched section, when item-bearing. */
  minItems?: number;
  /** Per-item fields that must be present and non-empty. */
  requiredFields?: string[];
  /** What "good" looks like — goes into the planner brief. */
  notes: string;
}

export interface BlockReq {
  block: PackBlockKind;
  /** For form/booking blocks: which form flavour the block needs. */
  formKind?: PackFormKind;
  /** Required form field names (form/booking blocks). */
  fields?: string[];
  notes: string;
}

export interface TopicPack {
  /** Stable id — "roofing" — used in project records and tests. */
  id: string;
  /** "Roofing Company". */
  label: string;
  /** Bump when requirements change. */
  version: number;
  /** One line: what a complete site for this topic is. */
  summary: string;

  /** How the planner recognizes this topic in a user prompt (§4.2). */
  match: {
    /** Weak signals — weighted terms: "roof", "shingles", "gutter". */
    keywords: string[];
    /** Strong signals: "roofing company", "roof repair". */
    phrases: string[];
    /** Disambiguators: "roof" in "rooftop bar" → not roofing. */
    negativeKeywords?: string[];
  };

  /** Overridable by the user/model. theme is a site-compose theme name. */
  themeDefaults: { theme: string; accentHue: number };

  /**
   * Design-intelligence defaults (Tranche 1, 2026-11-29): the nav
   * architecture and visual direction this topic defaults to. Consumed
   * by design-spec derivation (`src/lib/design-spec.ts`) — packs that
   * omit it fall back to the per-pack default maps there, so adding a
   * pack never requires setting this.
   */
  design?: {
    navPattern?: "solid-sticky" | "floating-glass" | "centered";
    visualDirection?: string;
  };

  hero: {
    /** Enrichment keywords, e.g. "roofers installing shingles". */
    imageSubjects: string[];
    /** The topic's natural primary action: "Get a free inspection". */
    cta: string;
    /**
     * e.g. ["trust line: licensed & insured", "city in headline"].
     * Entries shaped "trust line: X" are machine-checked (X must
     * appear in the plan copy); the rest are brief guidance.
     */
    requiredElements: string[];
  };

  /** Plan FAILS validation without these (§4.3). */
  requiredSections: PackSectionReq[];
  /** Offered in the brief, never forced. */
  optionalSections: PackSectionReq[];

  /** Working blocks (§1.1) — plan FAILS without these. */
  requiredBlocks: BlockReq[];

  images: {
    /** Subjects that must appear (hero + gallery minimums). */
    required: string[];
    /** On-topic subjects the model may also use. */
    allowed: string[];
    /** Off-topic subjects that fail validation if used. */
    banned: string[];
  };

  /**
   * Clearly-labeled demo services (2026-12-12 content archetype):
   * real service names with sample prices the repair pass uses when
   * a plan's services section is missing, thin, or starter-wording
   * placeholders. Prices are SAMPLES — every entry's text says so —
   * never invented facts presented as the business's real prices.
   * A user who asked for services/prices gets a professional-looking
   * section to edit, not "Services 1 / Starter wording".
   */
  demoServices?: Array<{ title: string; text: string; price: string }>;

  /**
   * The pack's standard opening hours (2026-12-18): template content
   * with the same standing as demoServices — the schedule a typical
   * business of this topic keeps, stated as real day/time rows the
   * repair pass renders when this pack is attached. Before this field
   * existed, repair replaced every hours section with a lone
   * "By appointment" line, so a brief that explicitly asked for hours
   * shipped a page with no hours on it (Dec 18 live rerun). Model-
   * invented times are still never presented as real: repair renders
   * THESE rows, not the model's, and "By appointment" survives only
   * as a note under the table. Packs that omit demoHours keep the
   * by-appointment behaviour.
   */
  demoHours?: Array<{ day: string; hours: string }>;

  /**
   * Real topic copy for About / Good-to-know / footer (2026-12-12
   * archetype polish): starter wording never ships. {Business} is
   * replaced with the plan title. Copy states care/process facts a
   * pro site for the topic carries — no invented prices, hours, or
   * credentials presented as the business's own.
   */
  demoContent?: {
    about: string;
    features: Array<{ title: string; text: string }>;
    footer: string;
  };

  copy: {
    tone: string;
    /** Facts a pro site for this topic always states. */
    mustMention: string[];
    /** Banned phrases — hype, lorem, placeholders. */
    bannedPhrases: string[];
  };

  seo: {
    /** "{Business} — Roofing Contractor in {City}, {State}". */
    titlePattern: string;
    descriptionPattern: string;
    localKeywords: string[];
    /** schema.org type for future JSON-LD: "RoofingContractor". */
    schemaType: string;
  };

  completeness: {
    /** Total section floor for this pack. */
    minSections: number;
    galleryMinImages: number;
    /** 0 for packs where reviews are optional. */
    testimonialsMin: number;
  };
}
