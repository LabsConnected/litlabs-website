/**
 * Project Design Spec — the persistent, project-level design record.
 *
 * Design Intelligence Tranche 1 (2026-11-29), Priority 1: until now a
 * run's design intent lived only on the quality-loop session
 * (`sessionDesignIntent()` reads run evidence) — when the run ended,
 * the design decisions ended with it, and every follow-up edit had to
 * re-infer palette, typography, nav shape and structure from raw
 * files. That is the mechanical root of design drift across edits.
 *
 * This module is the design half of the "describe once" contract whose
 * business half is `business-profile.ts`. It mirrors that module's
 * shape deliberately:
 * - PURE (no DB, no fetch) so server routes, the agent loop and tests
 *   can all import it. Persistence lives in `design-spec-server.ts`,
 *   which stores the spec in the `settings` JSONB column on
 *   `studio_projects` under the key `designSpec` — the exact pattern
 *   business-profile-server.ts already uses, so NO new migration is
 *   required.
 * - Validation sanitizes and drops unknown fields; nothing here ever
 *   fabricates a decision the inputs did not carry.
 *
 * The spec also carries per-image PLACEMENT records (page / section /
 * component / purpose / aspect ratio / focal point). Placement intent
 * must persist (P0 Media Placement Intelligence, 2026-11-29); the
 * Gallery lane owns placement behaviour and media registration — this
 * module only defines the record shape it will extend.
 */

import type { BusinessProfile } from "./business-profile";
import type { TopicPack } from "./litt-intelligence/topic-packs/types";

// ─── Navigation patterns ─────────────────────────────────────────────

/**
 * The selectable navigation architectures (Design Intelligence
 * Priority 2). Generation guidance for each pattern lives in
 * NAV_PATTERNS below; the recovered header/nav judge
 * (rendered-layout.ts `checkHeaderNav`) validates the invariants every
 * pattern shares plus the pattern-specific evidence declared here.
 */
export type NavPatternId = "solid-sticky" | "floating-glass" | "centered";

export interface NavPattern {
  id: NavPatternId;
  label: string;
  /** When this pattern fits — used by derivation + briefs. */
  fits: string;
  /** Concrete build rules the generation path is told to follow. */
  requirements: string[];
}

export const NAV_PATTERNS: Record<NavPatternId, NavPattern> = {
  "solid-sticky": {
    id: "solid-sticky",
    label: "Solid sticky bar",
    fits: "Local services, trades, restaurants, most small businesses — the dependable default.",
    requirements: [
      "The header is one row: logo left, nav links, and exactly ONE primary call-to-action button (the pack's hero CTA) on the right.",
      "Give the header `position: sticky; top: 0` and a solid background in the site's own palette with a subtle bottom border or shadow so content scrolling under it stays readable.",
      "Nav links use one even gap (a single flex `gap` value from the spacing scale) and a readable size (14px or larger).",
      "On phone widths the links collapse behind a menu button that opens a drawer or dropdown — never let the row wrap or stack.",
    ],
  },
  "floating-glass": {
    id: "floating-glass",
    label: "Floating glass bar",
    fits: "Premium, creative, SaaS and immersive brands with a strong hero image or gradient to float over.",
    requirements: [
      "The header floats over the hero: `position: fixed` (or sticky) with a margin from the viewport edges and rounded corners from the radius scale.",
      "Glass treatment: a translucent background (rgba/hsla with alpha below 1) PLUS `backdrop-filter: blur(...)` so text stays readable over imagery — never fully transparent text over a photo.",
      "One row inside the bar: logo, nav links with one even gap, and exactly ONE primary call-to-action button.",
      "On phone widths the links collapse behind a menu button that opens a drawer or dropdown — the floating bar itself never wraps.",
    ],
  },
  centered: {
    id: "centered",
    label: "Centered brand bar",
    fits: "Editorial, portfolio, boutique and luxury brands where the brand mark leads.",
    requirements: [
      "The brand/logo sits centered (or above a centered link row) and the arrangement is declared in CSS: the header or links container uses `justify-content: center` or `text-align: center` — centering by eyeball does not count. (A max-width wrapper's `margin: 0 auto` centers the container, not the brand, and does not satisfy this pattern.)",
      "Nav links form one centered row with one even flex `gap`, and exactly ONE primary call-to-action button is present in the header.",
      "Keep the header sticky (`position: sticky; top: 0`) with a solid or translucent background in the site's palette.",
      "On phone widths the links collapse behind a menu button — the centered row never wraps onto multiple lines.",
    ],
  },
};

export const NAV_PATTERN_IDS = Object.keys(NAV_PATTERNS) as NavPatternId[];

export function isNavPatternId(value: unknown): value is NavPatternId {
  return typeof value === "string" && (NAV_PATTERN_IDS as string[]).includes(value);
}

/** Prompt-ready guidance for one pattern (generation path). */
export function renderNavPatternGuidance(id: NavPatternId): string {
  const pattern = NAV_PATTERNS[id];
  return [
    `Navigation pattern: ${pattern.label} (${pattern.id}).`,
    ...pattern.requirements.map((r) => `- ${r}`),
  ].join("\n");
}

// ─── The spec ────────────────────────────────────────────────────────

/** One image's intended home — placement intent that must persist. */
export interface ImagePlacement {
  /** Page the image belongs to, e.g. "index.html" or "/". */
  page: string;
  /** Named section on that page, e.g. "Hero", "Gallery", "Services". */
  section: string;
  /** Component inside the section, e.g. "hero picture", "gallery card 2". */
  component: string;
  /** Why this image is here, e.g. "hero", "gallery", "team portrait". */
  purpose: string;
  /** Intended aspect ratio, e.g. "16:9", "4:3", "1:1". */
  aspectRatio?: string;
  /** Focal point for cropping, e.g. "center", "top", "left". */
  focalPoint?: string;
  /** The asset filling this placement, once one is assigned. */
  assetRef?: string;
}

export interface DesignPalette {
  /** site-compose theme name the palette was seeded from. */
  theme?: string;
  /** Accent hue (0–360) from the topic pack's theme defaults. */
  accentHue?: number;
  /** Explicit colors once a brand palette is chosen (hex/rgb strings). */
  accent?: string;
  background?: string;
  surface?: string;
  text?: string;
}

export interface DesignTypography {
  headingFont?: string;
  bodyFont?: string;
  /** Named type-scale contract id — see design-contract.ts. */
  scale?: string;
}

export interface ProjectDesignSpec {
  version: 1;
  /** Topic pack id or business type this design serves. */
  businessCategory?: string;
  targetAudience?: string;
  websitePurpose?: string;
  brandPersonality?: string;
  /** Visual direction id/name, e.g. "warm-editorial", "modern-minimal". */
  visualDirection?: string;
  palette?: DesignPalette;
  typography?: DesignTypography;
  /** Spacing contract id — "4pt" is the house scale. */
  spacingSystem?: string;
  navPattern?: NavPatternId;
  /** Section kinds in page order (topic-pack section vocabulary). */
  pageStructure?: string[];
  conversionGoals?: string[];
  responsiveBehavior?: string;
  /** Selected component pattern ids/kinds for this project. */
  components?: string[];
  motion?: { level: "none" | "subtle" | "rich"; notes?: string };
  imagePlacements?: ImagePlacement[];
  /** Where the current decisions came from. */
  source?: "topic-pack" | "user" | "agent" | "mixed";
  capturedAt?: string;
  updatedAt?: string;
}

const MAX = {
  short: 80,
  medium: 300,
  listItem: 80,
  list: 40,
  placements: 60,
} as const;

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function cleanStringList(value: unknown, itemMax: number, listMax: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((v) => cleanString(v, itemMax))
    .filter((v): v is string => !!v)
    .slice(0, listMax);
  return items.length > 0 ? items : undefined;
}

function cleanPlacement(value: unknown): ImagePlacement | undefined {
  if (!value || typeof value !== "object") return undefined;
  const src = value as Record<string, unknown>;
  const page = cleanString(src.page, MAX.medium);
  const section = cleanString(src.section, MAX.short);
  const component = cleanString(src.component, MAX.short);
  const purpose = cleanString(src.purpose, MAX.short);
  if (!page || !section || !component || !purpose) return undefined;
  const placement: ImagePlacement = { page, section, component, purpose };
  const aspectRatio = cleanString(src.aspectRatio, 20);
  if (aspectRatio) placement.aspectRatio = aspectRatio;
  const focalPoint = cleanString(src.focalPoint, 40);
  if (focalPoint) placement.focalPoint = focalPoint;
  const assetRef = cleanString(src.assetRef, MAX.medium);
  if (assetRef) placement.assetRef = assetRef;
  return placement;
}

export interface DesignSpecValidation {
  spec: ProjectDesignSpec;
  errors: string[];
}

/**
 * Validate + sanitize a design-spec payload (used by the server store
 * and by derivation). Unknown fields are dropped; overlong strings are
 * truncated; a malformed nav pattern is reported and dropped.
 */
export function validateDesignSpec(input: unknown): DesignSpecValidation {
  const errors: string[] = [];
  const spec: ProjectDesignSpec = { version: 1 };
  if (!input || typeof input !== "object") {
    return { spec, errors: ["Design spec must be an object"] };
  }
  const src = input as Record<string, unknown>;

  const businessCategory = cleanString(src.businessCategory, MAX.short);
  if (businessCategory) spec.businessCategory = businessCategory;
  const targetAudience = cleanString(src.targetAudience, MAX.medium);
  if (targetAudience) spec.targetAudience = targetAudience;
  const websitePurpose = cleanString(src.websitePurpose, MAX.medium);
  if (websitePurpose) spec.websitePurpose = websitePurpose;
  const brandPersonality = cleanString(src.brandPersonality, MAX.medium);
  if (brandPersonality) spec.brandPersonality = brandPersonality;
  const visualDirection = cleanString(src.visualDirection, MAX.short);
  if (visualDirection) spec.visualDirection = visualDirection;

  if (src.palette && typeof src.palette === "object") {
    const p = src.palette as Record<string, unknown>;
    const palette: DesignPalette = {};
    const theme = cleanString(p.theme, MAX.short);
    if (theme) palette.theme = theme;
    if (typeof p.accentHue === "number" && Number.isFinite(p.accentHue)) {
      palette.accentHue = Math.min(360, Math.max(0, Math.round(p.accentHue)));
    }
    for (const key of ["accent", "background", "surface", "text"] as const) {
      const v = cleanString(p[key], 40);
      if (v) palette[key] = v;
    }
    if (Object.keys(palette).length > 0) spec.palette = palette;
  }

  if (src.typography && typeof src.typography === "object") {
    const t = src.typography as Record<string, unknown>;
    const typography: DesignTypography = {};
    const headingFont = cleanString(t.headingFont, 120);
    if (headingFont) typography.headingFont = headingFont;
    const bodyFont = cleanString(t.bodyFont, 120);
    if (bodyFont) typography.bodyFont = bodyFont;
    const scale = cleanString(t.scale, MAX.short);
    if (scale) typography.scale = scale;
    if (Object.keys(typography).length > 0) spec.typography = typography;
  }

  const spacingSystem = cleanString(src.spacingSystem, MAX.short);
  if (spacingSystem) spec.spacingSystem = spacingSystem;

  if (src.navPattern !== undefined) {
    if (isNavPatternId(src.navPattern)) spec.navPattern = src.navPattern;
    else errors.push(`navPattern "${String(src.navPattern)}" is not a known pattern and was dropped`);
  }

  const pageStructure = cleanStringList(src.pageStructure, MAX.listItem, MAX.list);
  if (pageStructure) spec.pageStructure = pageStructure;
  const conversionGoals = cleanStringList(src.conversionGoals, MAX.medium, 10);
  if (conversionGoals) spec.conversionGoals = conversionGoals;
  const responsiveBehavior = cleanString(src.responsiveBehavior, MAX.medium);
  if (responsiveBehavior) spec.responsiveBehavior = responsiveBehavior;
  const components = cleanStringList(src.components, MAX.listItem, MAX.list);
  if (components) spec.components = components;

  if (src.motion && typeof src.motion === "object") {
    const m = src.motion as Record<string, unknown>;
    if (m.level === "none" || m.level === "subtle" || m.level === "rich") {
      const notes = cleanString(m.notes, MAX.medium);
      spec.motion = notes ? { level: m.level, notes } : { level: m.level };
    } else if (m.level !== undefined) {
      errors.push("motion.level is not a known level and was dropped");
    }
  }

  if (Array.isArray(src.imagePlacements)) {
    const placements = src.imagePlacements
      .map(cleanPlacement)
      .filter((p): p is ImagePlacement => !!p)
      .slice(0, MAX.placements);
    if (placements.length > 0) spec.imagePlacements = placements;
  }

  if (src.source === "topic-pack" || src.source === "user" || src.source === "agent" || src.source === "mixed") {
    spec.source = src.source;
  }
  const capturedAt = cleanString(src.capturedAt, 40);
  if (capturedAt) spec.capturedAt = capturedAt;
  const updatedAt = cleanString(src.updatedAt, 40);
  if (updatedAt) spec.updatedAt = updatedAt;

  return { spec, errors };
}

/** True when a stored value is shaped like a ProjectDesignSpec. */
export function isDesignSpec(value: unknown): value is ProjectDesignSpec {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.version !== 1) return false;
  for (const key of ["businessCategory", "visualDirection", "spacingSystem"] as const) {
    if (v[key] !== undefined && typeof v[key] !== "string") return false;
  }
  if (v.navPattern !== undefined && !isNavPatternId(v.navPattern)) return false;
  return true;
}

// ─── Derivation (topic pack + business profile → spec) ──────────────

/**
 * Default visual direction per topic pack — the pack's industry drives
 * the look, never a random pick (directive §3: a bicycle shop must not
 * look like a dentist's site with different text). Packs may override
 * via their own `design.visualDirection`.
 */
const DIRECTION_BY_PACK: Record<string, string> = {
  "restaurant-food": "warm-editorial",
  "retail-ecommerce": "modern-minimal",
  "saas-tech": "modern-minimal",
  "trades-home-services": "corporate-professional",
  roofing: "corporate-professional",
  "portfolio-creative": "bold-immersive",
  "health-wellness": "organic-natural",
  "beauty-personal-care": "luxury-premium",
  "hospitality-travel": "cinematic-dark",
  "events-venues": "cinematic-dark",
  "gaming-entertainment": "bold-immersive",
  automotive: "corporate-professional",
  "real-estate": "luxury-premium",
  "professional-services": "corporate-professional",
  "finance-insurance": "corporate-professional",
  "education-courses": "playful-energetic",
  "pets-animals": "playful-energetic",
  "blog-content": "warm-editorial",
  "nonprofit-community": "organic-natural",
  "personal-one-page": "modern-minimal",
};

/** Default nav pattern per pack when the pack does not declare one. */
const NAV_BY_PACK: Record<string, NavPatternId> = {
  "portfolio-creative": "centered",
  "beauty-personal-care": "centered",
  "real-estate": "centered",
  "saas-tech": "floating-glass",
  "gaming-entertainment": "floating-glass",
  "hospitality-travel": "floating-glass",
};

/** Font stacks per visual direction (system stacks — no webfont loads). */
const FONTS_BY_DIRECTION: Record<string, { headingFont: string; bodyFont: string }> = {
  "warm-editorial": { headingFont: "Georgia, 'Times New Roman', serif", bodyFont: "system-ui, sans-serif" },
  "modern-minimal": { headingFont: "system-ui, sans-serif", bodyFont: "system-ui, sans-serif" },
  "bold-immersive": { headingFont: "system-ui, sans-serif", bodyFont: "system-ui, sans-serif" },
  "cinematic-dark": { headingFont: "Georgia, 'Times New Roman', serif", bodyFont: "system-ui, sans-serif" },
  "playful-energetic": { headingFont: "system-ui, sans-serif", bodyFont: "system-ui, sans-serif" },
  "corporate-professional": { headingFont: "system-ui, sans-serif", bodyFont: "system-ui, sans-serif" },
  "organic-natural": { headingFont: "Georgia, 'Times New Roman', serif", bodyFont: "system-ui, sans-serif" },
  "luxury-premium": { headingFont: "Georgia, 'Times New Roman', serif", bodyFont: "system-ui, sans-serif" },
};

const RICH_MOTION_DIRECTIONS = new Set(["bold-immersive", "cinematic-dark", "playful-energetic"]);

/**
 * Deterministically derive a design spec from the selected topic pack
 * (and the business profile when one exists). Only facts the inputs
 * actually carry are recorded — fields with no evidence stay absent
 * for the agent or the user to fill in later.
 */
export function deriveDesignSpec(args: {
  pack?: TopicPack | null;
  businessProfile?: BusinessProfile | null;
}): ProjectDesignSpec {
  const { pack, businessProfile } = args;
  const spec: ProjectDesignSpec = { version: 1, source: pack ? "topic-pack" : "agent" };

  if (pack) {
    spec.businessCategory = pack.id;
    spec.websitePurpose = pack.summary;
    spec.brandPersonality = pack.copy.tone;
    spec.visualDirection =
      pack.design?.visualDirection ?? DIRECTION_BY_PACK[pack.id] ?? "modern-minimal";
    spec.navPattern = pack.design?.navPattern ?? NAV_BY_PACK[pack.id] ?? "solid-sticky";
    spec.palette = { theme: pack.themeDefaults.theme, accentHue: pack.themeDefaults.accentHue };
    spec.pageStructure = pack.requiredSections.map((s) => s.kind);
    if (pack.hero.cta) spec.conversionGoals = [pack.hero.cta];
    const components = new Set<string>([
      ...pack.requiredSections.map((s) => s.kind),
      ...pack.requiredBlocks.map((b) => b.block),
    ]);
    spec.components = [...components];
  } else if (businessProfile?.businessType) {
    spec.businessCategory = businessProfile.businessType;
  }
  // Honest defaults: every spec carries a direction and a pattern so
  // the generation path always has a recorded decision to follow.
  spec.visualDirection ??= "modern-minimal";
  spec.navPattern ??= "solid-sticky";

  const fonts = FONTS_BY_DIRECTION[spec.visualDirection ?? "modern-minimal"];
  if (fonts) spec.typography = { ...fonts, scale: "litt-type-scale" };
  spec.spacingSystem = "4pt";
  spec.responsiveBehavior =
    "Single-column stack under 768px; navigation collapses to a menu button under 768px; no horizontal scrolling at 390px, 768px or 1440px widths.";
  spec.motion = {
    level: RICH_MOTION_DIRECTIONS.has(spec.visualDirection ?? "") ? "rich" : "subtle",
  };

  return spec;
}

// ─── Prompt block ────────────────────────────────────────────────────

/**
 * Render the persisted spec as a prompt block for the generation and
 * follow-up editing paths. Returns null when there is nothing
 * meaningful to say. This is the Priority 6 hook: a follow-up edit run
 * loads the same spec, so the agent preserves prior design decisions
 * instead of re-inferring them from raw files.
 */
export function buildDesignSpecPromptBlock(spec: ProjectDesignSpec | null | undefined): string | null {
  if (!spec) return null;
  const lines: string[] = [];
  if (spec.businessCategory) lines.push(`- Business category: ${spec.businessCategory}`);
  if (spec.targetAudience) lines.push(`- Target audience: ${spec.targetAudience}`);
  if (spec.websitePurpose) lines.push(`- Website purpose: ${spec.websitePurpose}`);
  if (spec.brandPersonality) lines.push(`- Brand personality: ${spec.brandPersonality}`);
  if (spec.visualDirection) lines.push(`- Visual direction: ${spec.visualDirection}`);
  if (spec.palette?.theme || spec.palette?.accentHue !== undefined || spec.palette?.accent) {
    const parts: string[] = [];
    if (spec.palette.theme) parts.push(`theme "${spec.palette.theme}"`);
    if (spec.palette.accentHue !== undefined) parts.push(`accent hue ${spec.palette.accentHue}`);
    if (spec.palette.accent) parts.push(`accent ${spec.palette.accent}`);
    lines.push(`- Palette: ${parts.join(", ")}`);
  }
  if (spec.typography?.headingFont || spec.typography?.bodyFont) {
    lines.push(
      `- Typography: headings ${spec.typography.headingFont ?? "inherit"}, body ${spec.typography.bodyFont ?? "inherit"} — stay on the shared type scale; do not invent new font sizes.`,
    );
  }
  if (spec.spacingSystem) {
    lines.push(`- Spacing: ${spec.spacingSystem} scale only (multiples of 4px: 4, 8, 12, 16, 24, 32, 48, 64) — no off-scale margins or padding.`);
  }
  if (spec.pageStructure?.length) lines.push(`- Page structure: ${spec.pageStructure.join(" → ")}`);
  if (spec.conversionGoals?.length) lines.push(`- Conversion goals: ${spec.conversionGoals.join("; ")}`);
  if (spec.responsiveBehavior) lines.push(`- Responsive behaviour: ${spec.responsiveBehavior}`);
  if (spec.motion) lines.push(`- Motion level: ${spec.motion.level}${spec.motion.notes ? ` — ${spec.motion.notes}` : ""}`);
  if (spec.imagePlacements?.length) {
    const placements = spec.imagePlacements
      .slice(0, 12)
      .map((p) => `${p.page} · ${p.section} · ${p.component} (${p.purpose}${p.aspectRatio ? `, ${p.aspectRatio}` : ""})`)
      .join("; ");
    lines.push(`- Image placements (keep images in their recorded homes): ${placements}`);
  }
  if (lines.length === 0) return null;

  const nav = spec.navPattern ? `\n${renderNavPatternGuidance(spec.navPattern)}` : "";
  return [
    "Project design specification (persisted for this project — preserve these decisions; do not re-derive a different design):",
    ...lines,
    nav,
  ]
    .filter((l) => l !== "")
    .join("\n");
}
