/**
 * Pack validation — the §1.2 completeness bar, machine-checked.
 *
 * Runs inside validateSitePlan (site-compose.ts) on the NORMALIZED
 * plan whenever a pack is attached, and returns actionable error
 * strings in the same format as structural errors — the model repairs
 * from them, and after the bounded repair attempts the run reports
 * the site as pack-incomplete with these exact missing pieces.
 *
 * Deterministic only: no model calls, no I/O. Every rule here is a
 * rule the brief states in the same words, so a plan built to the
 * brief passes by construction.
 */

import type { SitePlan, SitePlanSection } from "../site-compose";
import { copyMentionsRefused } from "../brief-sections";
import type { BlockReq, PackSectionReq, TopicPack } from "./types";

// ─── Text helpers ────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "a", "an", "the", "of", "with", "and", "or", "on", "in", "at", "for",
  "to", "by", "our", "your", "their", "its", "from", "into", "over",
]);

export function normText(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Topic evidence tokens for a pack: subject words from its image
 * subjects and match vocabulary. Function words never count as
 * evidence (PR #1366 round 1: "astronaut with helmet" passed as
 * on-topic because "with" appears in "dog walker with group of
 * dogs"). Shared by validation and repair so both doors agree.
 */
export function topicTokenSet(pack: TopicPack): Set<string> {
  const allowed = [...pack.images.required, ...pack.images.allowed];
  return new Set(
    [...allowed, ...pack.match.keywords, ...pack.match.phrases]
      .flatMap((s) => [...tokenSet(s)]),
  );
}

export function sharesTopicToken(subject: string, topicTokens: Set<string>): boolean {
  return [...tokenSet(subject)].some((w) => topicTokens.has(w));
}

function tokenSet(value: string): Set<string> {
  return new Set(
    normText(value)
      .split(" ")
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w)),
  );
}

/**
 * Does an image keyword express a pack subject? Token-overlap match:
 * every subject token present in the keyword, or ≥60% of the subject's
 * tokens (min 1) with the keyword not much longer than the subject.
 * "roofers installing shingles" matches the subject "roofers
 * installing asphalt shingles"; "office interior" does NOT match the
 * subject "restaurant interior" (only 1 of 2 tokens).
 */
export function subjectMatches(keyword: string, subject: string): boolean {
  const kt = tokenSet(keyword);
  const st = tokenSet(subject);
  if (st.size === 0 || kt.size === 0) return false;
  let inter = 0;
  for (const t of st) if (kt.has(t)) inter += 1;
  if (inter === st.size) return true;
  return inter >= Math.ceil(st.size * 0.6) && kt.size <= st.size + 2;
}

// ─── Plan introspection ──────────────────────────────────────────────

function kindOf(sec: SitePlanSection): string {
  return String(sec.kind ?? "").toLowerCase();
}

function sectionsOfKind(plan: SitePlan, kinds: string[]): SitePlanSection[] {
  const set = new Set(kinds);
  return plan.sections.filter((s) => set.has(kindOf(s)));
}

function itemCount(sec: SitePlanSection): number {
  const kind = kindOf(sec);
  if (kind === "gallery") return galleryImages(sec).length;
  if (kind === "pricing") return (sec.plans ?? sec.items ?? []).length;
  if (kind === "form" || kind === "booking") return (sec.fields ?? []).length;
  if (kind === "areas") return Math.max((sec.items ?? []).length, (sec.towns ?? []).length);
  return (sec.items ?? []).length;
}

function galleryImages(sec: SitePlanSection): string[] {
  const raw = sec.images ?? (sec.items ?? []);
  return (raw as unknown[]).map((img) => {
    if (typeof img === "string") return img;
    const o = img as Record<string, unknown>;
    return String(o?.keywords ?? o?.q ?? o?.image ?? "");
  }).filter(Boolean);
}

function collectImageKeywords(plan: SitePlan): string[] {
  const out: string[] = [];
  if (plan.hero?.image) out.push(String(plan.hero.image));
  for (const sec of plan.sections) {
    if (sec.image) out.push(String(sec.image));
    if (kindOf(sec) === "gallery") out.push(...galleryImages(sec));
  }
  return out;
}

/** Gallery-section subjects only — hero/other-section images never
 *  count toward the full-gallery exception (PR #1366 round 2: a
 *  3-image gallery plus a hero image owed no required subjects). */
function collectGalleryKeywords(plan: SitePlan): string[] {
  const out: string[] = [];
  for (const sec of plan.sections) {
    if (kindOf(sec) === "gallery") out.push(...galleryImages(sec));
  }
  return out;
}

function collectCopy(plan: SitePlan): string {
  const parts: string[] = [plan.title, plan.description ?? "", plan.seoTitle ?? ""];
  const pushSection = (sec: SitePlanSection | undefined) => {
    if (!sec) return;
    for (const k of ["heading", "subheading", "kicker", "text", "button", "cta"] as const) {
      if (sec[k]) parts.push(String(sec[k]));
    }
    for (const list of [sec.items, sec.plans, sec.links] as const) {
      for (const it of list ?? []) {
        for (const v of Object.values(it)) {
          if (typeof v === "string") parts.push(v);
          if (Array.isArray(v)) for (const x of v) if (typeof x === "string") parts.push(x);
        }
      }
    }
  };
  pushSection(plan.hero);
  for (const sec of plan.sections) pushSection(sec);
  return normText(parts.join(" \n "));
}

// ─── Section requirements ────────────────────────────────────────────

function checkSectionReq(
  plan: SitePlan,
  pack: TopicPack,
  req: PackSectionReq,
  errors: string[],
  used: Set<SitePlanSection>,
): void {
  // Requirements sharing a kind (roofing's three `features` rows)
  // consume DISTINCT sections in plan order; the primary kind is
  // preferred, then each altKind in turn.
  let sec: SitePlanSection | undefined;
  for (const kind of [req.kind, ...(req.altKinds ?? [])]) {
    sec = plan.sections.find((s) => kindOf(s) === kind && !used.has(s));
    if (sec) break;
  }
  if (!sec) {
    // Run 13 follow-up (2026-12-22): an absent testimonials section
    // is honest — the pipeline cannot verify a review, so a plan
    // that carries none must not fail for it. Placeholder sample
    // reviews were the old way of satisfying this requirement, and
    // they shipped as page content (Run 13). A PRESENT testimonials
    // section still meets the full bar below (minItems, fields).
    if (req.kind === "testimonials") return;
    errors.push(`${pack.id} pack: missing required section "${req.kind}" (${req.label})`);
    return;
  }
  used.add(sec);
  if (req.minItems !== undefined) {
    const n = itemCount(sec);
    if (n < req.minItems) {
      errors.push(`${pack.id} pack: ${kindOf(sec)} has ${n} items, needs at least ${req.minItems} (${req.label})`);
    }
  }
  if (req.requiredFields?.length) {
    const items = (sec.items ?? sec.plans ?? []) as Array<Record<string, unknown>>;
    items.forEach((it, i) => {
      for (const f of req.requiredFields!) {
        // Run 13 follow-up (2026-12-22): a testimonial's "author"
        // is optional. Repair deletes an attribution that does not
        // trace to the brief (the name is a fact too), and an
        // unattributed real review is honest — requiring the field
        // would force an invented name back onto it. The quote
        // itself stays required.
        if (req.kind === "testimonials" && f === "author") continue;
        if (!String(it[f] ?? "").trim()) {
          errors.push(`${pack.id} pack: ${kindOf(sec)} item ${i + 1} is missing "${f}" (${req.label})`);
        }
      }
    });
  }
}

// ─── Block requirements ──────────────────────────────────────────────

function formFieldNames(sec: SitePlanSection): Set<string> {
  return new Set(
    (sec.fields ?? []).map((f) => normText(f.name).replace(/ /g, "_")),
  );
}

function checkFormBlock(
  plan: SitePlan,
  pack: TopicPack,
  block: BlockReq,
  errors: string[],
  kinds: string[],
  label: string,
): void {
  const candidates = sectionsOfKind(plan, kinds).filter((sec) => {
    if (!block.formKind) return true;
    const fk = String(sec.formKind ?? "").toLowerCase();
    if (fk === block.formKind) return true;
    // A form section with no declared flavour renders as "contact" —
    // it satisfies a contact block, nothing more specific.
    return fk === "" && block.formKind === "contact";
  });
  const sec = candidates[0];
  if (!sec) {
    errors.push(
      `${pack.id} pack: missing required block "${block.block}" (${label}${block.formKind ? `, formKind "${block.formKind}"` : ""})`,
    );
    return;
  }
  for (const field of block.fields ?? []) {
    if (!formFieldNames(sec).has(normText(field).replace(/ /g, "_"))) {
      errors.push(`${pack.id} pack: the ${block.block} form is missing the "${field}" field`);
    }
  }
}

function checkBlock(plan: SitePlan, pack: TopicPack, block: BlockReq, errors: string[]): void {
  switch (block.block) {
    case "form":
      checkFormBlock(plan, pack, block, errors, ["form"], "form");
      return;
    case "booking":
      checkFormBlock(plan, pack, block, errors, ["booking", "form"], "booking");
      return;
    case "map": {
      const sec = sectionsOfKind(plan, ["areas"])[0];
      if (!sec || itemCount(sec) < 1) {
        errors.push(`${pack.id} pack: missing required block "map" (service-area / location block)`);
      }
      return;
    }
    case "gallery": {
      const total = sectionsOfKind(plan, ["gallery"]).reduce((n, s) => n + galleryImages(s).length, 0);
      const min = Math.max(1, pack.completeness.galleryMinImages);
      if (total < min) {
        errors.push(`${pack.id} pack: gallery has ${total} images, needs at least ${min} (block "gallery")`);
      }
      return;
    }
    case "payments": {
      const pricing = sectionsOfKind(plan, ["pricing"])[0];
      const priced = pricing
        ? (pricing.plans ?? pricing.items ?? []).some((p) => String((p as Record<string, unknown>).price ?? "").trim())
        : false;
      if (!priced && sectionsOfKind(plan, ["cta"]).length === 0) {
        errors.push(
          `${pack.id} pack: missing required block "payments" (priced offers, or the pack's quote/contact call-to-action)`,
        );
      }
      return;
    }
    case "hours": {
      const hours = sectionsOfKind(plan, ["hours"])[0];
      const contact = sectionsOfKind(plan, ["contact"])[0];
      const contactHasHours = (contact?.items ?? []).some((it) =>
        /hour|open/i.test(String(it.label ?? it.title ?? "")),
      );
      if ((!hours || itemCount(hours) < 1) && !contactHasHours) {
        errors.push(`${pack.id} pack: missing required block "hours" (opening hours)`);
      }
      return;
    }
    case "reviews": {
      // Run 13 follow-up (2026-12-22): presence-conditional, like
      // the required-section check — no testimonials section at all
      // is an honest plan; a present one must meet the floor.
      const sections = sectionsOfKind(plan, ["testimonials"]);
      if (sections.length === 0) return;
      const total = sections.reduce((n, s) => n + (s.items ?? []).length, 0);
      const min = Math.max(1, pack.completeness.testimonialsMin);
      if (total < min) {
        errors.push(`${pack.id} pack: reviews has ${total} testimonials, needs at least ${min} (block "reviews")`);
      }
      return;
    }
  }
}

// ─── The full bar (§1.2) ─────────────────────────────────────────────

export function validatePlanAgainstPack(
  plan: SitePlan,
  pack: TopicPack,
  opts?: { refusedKinds?: ReadonlySet<string> },
): string[] {
  const errors: string[] = [];
  const copy = collectCopy(plan);
  // User-refused sections (2026-12-29, Paws Up Austin: "no gallery
  // section and no booking section") are exempt from every pack
  // requirement that would force them back in — required sections,
  // required blocks, image-subject coverage and completeness
  // floors. The pack is a completeness bar, never a licence to
  // override an explicit user constraint.
  const refused = opts?.refusedKinds ?? new Set<string>();
  const blockRefused = (block: string): boolean =>
    refused.has(block) ||
    (block === "booking" && refused.has("form")) ||
    (block === "form" && refused.has("booking")) ||
    (block === "reviews" && refused.has("testimonials")) ||
    (block === "map" && refused.has("areas"));

  // 1. Required sections (distinct-section matching, in pack order).
  const used = new Set<SitePlanSection>();
  for (const req of pack.requiredSections) {
    if (refused.has(req.kind)) continue;
    checkSectionReq(plan, pack, req, errors, used);
  }

  // 2. Required blocks.
  for (const block of pack.requiredBlocks) {
    if (blockRefused(block.block)) continue;
    checkBlock(plan, pack, block, errors);
  }

  // 3. Hero: on-subject image + machine-checkable required elements.
  const heroImage = plan.hero?.image ? String(plan.hero.image) : "";
  if (!heroImage) {
    errors.push(`${pack.id} pack: hero needs an image — use one of the pack's hero subjects: ${pack.hero.imageSubjects.join("; ")}`);
  } else if (!pack.hero.imageSubjects.some((s) => subjectMatches(heroImage, s))) {
    errors.push(`${pack.id} pack: hero image "${heroImage}" is not one of the pack's hero subjects (${pack.hero.imageSubjects.join("; ")})`);
  }
  for (const el of pack.hero.requiredElements) {
    const m = /^trust line:\s*(.+)$/i.exec(el.trim());
    if (m && !copy.includes(normText(m[1]))) {
      errors.push(`${pack.id} pack: hero is missing its trust line — the copy never says "${m[1]}"`);
    }
  }

  // 4. Images: banned fails, off-topic fails, required subjects
  // appear. Runs 13/14 (2026-12-24): exact-list membership forced a
  // grooming gallery to carry veterinarian/agility/walker/adoption
  // subjects (the pack serves vets, groomers, boarding and shelters
  // alike) while the plan's own on-topic subjects ("dog grooming
  // bath") bounced as off-list. A subject sharing a topic token
  // with the pack's subjects/match vocabulary is on-topic; banned
  // still fails. The required list is a menu: a gallery already
  // carrying a full set of on-topic subjects does not also owe
  // every required subject.
  const keywords = collectImageKeywords(plan);
  const allowedSubjects = [...pack.images.required, ...pack.images.allowed];
  const topicTokens = topicTokenSet(pack);
  const onTopic = (kw: string) =>
    allowedSubjects.some((s) => subjectMatches(kw, s)) ||
    sharesTopicToken(kw, topicTokens);
  // Distinct subjects count toward coverage; duplicates never do
  // (PR #1366 round 1: four copies of "dog grooming bath" satisfied
  // the full-gallery exception and owed no required subjects).
  const galleryKeywords = new Set(collectGalleryKeywords(plan).map(normText));
  const distinctOnTopic = new Set<string>();
  for (const kw of keywords) {
    const banned = pack.images.banned.find((b) => subjectMatches(kw, b));
    if (banned) {
      errors.push(`${pack.id} pack: image subject "${kw}" is banned for this topic (matches "${banned}")`);
    } else if (!onTopic(kw)) {
      errors.push(`${pack.id} pack: image subject "${kw}" is not in the ${pack.id} allowed subjects`);
    } else if (galleryKeywords.has(normText(kw))) {
      distinctOnTopic.add(normText(kw));
    }
  }
  const onTopicCount = distinctOnTopic.size;
  const galleryFull = onTopicCount >= Math.max(pack.completeness.galleryMinImages, 4);
  for (const subject of galleryFull || refused.has("gallery") ? [] : pack.images.required) {
    // A dog-focused page must not be forced to carry a cat photo
    // (and vice versa) by a shared pets pack (2026-12-12).
    const dogFocused = /\bdog\b/.test(copy) && !/\bcat\b/.test(copy);
    const catFocused = /\bcat\b/.test(copy) && !/\bdog\b/.test(copy);
    if (dogFocused && /\b(cat|kitten)\b/i.test(subject)) continue;
    if (catFocused && /\bdog\b/i.test(subject)) continue;
    if (!keywords.some((kw) => subjectMatches(kw, subject))) {
      errors.push(`${pack.id} pack: no image uses the required subject "${subject}"`);
    }
  }

  // 5. Copy rules.
  for (const fact of pack.copy.mustMention) {
    if (copyMentionsRefused(fact, refused)) continue;
    if (!copy.includes(normText(fact))) {
      errors.push(`${pack.id} pack: copy never mentions "${fact}"`);
    }
  }
  for (const phrase of pack.copy.bannedPhrases) {
    if (copy.includes(normText(phrase))) {
      errors.push(`${pack.id} pack: copy uses the banned phrase "${phrase}"`);
    }
  }
  if (/\blorem\b/.test(copy)) {
    errors.push(`${pack.id} pack: copy contains lorem ipsum placeholder text`);
  }

  // 6. SEO shape: title carries the pattern's topic literal; a real
  // meta description exists.
  const titleText = normText(plan.seoTitle ?? plan.title);
  const literals = pack.seo.titlePattern
    .split(/\{[^}]+\}/)
    .map((s) => normText(s).replace(/\s+(in|at|for)$/, ""))
    .filter((s) => s.length >= 3)
    .sort((a, b) => b.length - a.length);
  if (literals.length && !titleText.includes(literals[0])) {
    errors.push(
      `${pack.id} pack: page title should follow "${pack.seo.titlePattern}" — it must include "${literals[0]}" (set seoTitle on the plan)`,
    );
  }
  if (!plan.description || plan.description.trim().length < 30) {
    errors.push(`${pack.id} pack: meta description is required — follow "${pack.seo.descriptionPattern}"`);
  }

  // 7. Completeness floors.
  const refusedRequiredCount = pack.requiredSections.filter((r) => refused.has(r.kind)).length;
  const minSections = Math.max(1, pack.completeness.minSections - refusedRequiredCount);
  if (plan.sections.length < minSections) {
    errors.push(`${pack.id} pack: plan has ${plan.sections.length} sections, needs at least ${minSections}`);
  }
  if (pack.completeness.galleryMinImages > 0 && !refused.has("gallery")) {
    const total = sectionsOfKind(plan, ["gallery"]).reduce((n, s) => n + galleryImages(s).length, 0);
    if (total < pack.completeness.galleryMinImages) {
      errors.push(`${pack.id} pack: gallery has ${total} images, needs at least ${pack.completeness.galleryMinImages}`);
    }
  }
  if (pack.completeness.testimonialsMin > 0) {
    // Run 13 follow-up (2026-12-22): the floor binds only a plan
    // that carries a testimonials section; absence is honest.
    const sections = sectionsOfKind(plan, ["testimonials"]);
    const total = sections.reduce((n, s) => n + (s.items ?? []).length, 0);
    if (sections.length > 0 && total < pack.completeness.testimonialsMin) {
      errors.push(`${pack.id} pack: testimonials has ${total} entries, needs at least ${pack.completeness.testimonialsMin}`);
    }
  }

  // Order floor: the footer, when present as a section, comes last.
  const footerIdx = plan.sections.findIndex((s) => kindOf(s) === "footer");
  if (footerIdx >= 0 && footerIdx !== plan.sections.length - 1) {
    errors.push(`${pack.id} pack: the footer section must be last`);
  }

  return errors;
}
