/**
 * Sections the user's own brief explicitly asks for (Larry,
 * 2026-12-18).
 *
 * The approval-plan defect, second half: the Dec 18 live scratch run
 * on the fixed theme code (PR #1305) produced a plan whose sections
 * were the topic pack's fixed list — the brief's "about section" and
 * "photo gallery" never appeared (the gallery wore the pack's
 * testimonial-flavoured heading "Happy guests", and the pack's
 * about-kind section is headed "How we care"), while "Reviews" rode
 * along unrequested. Nothing in the plan path read the brief's
 * section words at all: deterministicComposeResponse hardcoded its
 * section list, and repairSitePlan only ever tops up from the pack.
 *
 * This parser is the one place that reads them, the sections sibling
 * of brief-design.ts. Callers apply the same rule as design: what the
 * brief explicitly requests must be present and visible in the plan;
 * a brief that requests no sections leaves the caller's existing
 * defaults untouched.
 */

export interface BriefSections {
  services: boolean;
  about: boolean;
  gallery: boolean;
  hours: boolean;
  booking: boolean;
  contact: boolean;
  faq: boolean;
  menu: boolean;
  pricing: boolean;
  reviews: boolean;
}

const NONE: BriefSections = {
  services: false,
  about: false,
  gallery: false,
  hours: false,
  booking: false,
  contact: false,
  faq: false,
  menu: false,
  pricing: false,
  reviews: false,
};

/**
 * Read the sections a brief explicitly requests, in the vocabulary a
 * customer actually types. Deliberately literal: a section is only
 * "requested" when the brief names it (or an obvious synonym), so a
 * brief with no section words returns all-false and every caller
 * keeps its current behaviour byte for byte.
 */
export function sectionsFromBrief(text: string): BriefSections {
  if (!text) return { ...NONE };
  const t = text.toLowerCase();
  return {
    services: /\bservices?\b/.test(t),
    about: /\babout(\s+us)?\b/.test(t),
    gallery: /\bgallery\b|\bphotos?\b|\bpictures?\b/.test(t),
    hours: /\bhours?\b|\bopening times?\b/.test(t),
    booking: /\bbooking\b|\bbook\s+(a|an|online)\b|\bappointments?\b|\breservations?\b/.test(t),
    contact: /\bcontact\b/.test(t),
    faq: /\bfaqs?\b|\bquestions?\b/.test(t),
    menu: /\bmenu\b/.test(t),
    pricing: /\bpric(es|ing)?\b/.test(t),
    reviews: /\breviews?\b|\btestimonials?\b|\bratings?\b/.test(t),
  };
}

/** True when the brief names at least one section. */
export function briefRequestsAnySection(text: string): boolean {
  return Object.values(sectionsFromBrief(text)).some(Boolean);
}

// ─── Finale judge: the brief's gallery vs the persisted page ────
//
// Run 9 (2026-12-20, live 8e37ee0b): the brief explicitly asked
// for a gallery and photos, the authored page carried NO gallery
// section and exactly one photo, and the build still closed with
// an unqualified "Done" — nothing in the finale ever compared the
// brief's requested sections against the persisted page (the
// services judge, brief-services.ts, covers services only). This
// is that comparison for the gallery, in the same shape: judge
// the PERSISTED page, name the gap in the closing, and let the
// run's build_result carry the failure. It mutates nothing — the
// enrichment floor (site-enrich) is what creates and fills the
// gallery during the run; this judge is the honesty layer behind
// it, so a floor that placed nothing can no longer close quietly.

/** The photo minimum the enrichment floor builds to — the same
 *  MIN_REAL_PHOTOS the floor and the acceptance walk use. */
export const BRIEF_GALLERY_MIN_PHOTOS = 3;

export interface BriefGalleryInspection {
  /** A gallery section exists on the page (class/id naming it, or
   *  a gallery heading — the enrichment pass's own test). */
  hasGallerySection: boolean;
  /** Distinct local raster photos on the page that resolve to
   *  real workspace files — the floor's counting standard. */
  distinctPhotos: number;
  /** The brief's gallery is on the page at the photo minimum. */
  passed: boolean;
}

function gallerySectionExists(html: string): boolean {
  const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;
  let m: RegExpExecArray | null;
  while ((m = sectionRe.exec(html)) !== null) {
    const attrs = m[1];
    const clsId =
      attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i)?.[1] ??
      attrs.match(/\bid\s*=\s*["']([^"']*)["']/i)?.[1] ??
      "";
    if (/(?:^|[\s_-])gallery(?:[\s_-]|$)/i.test(clsId)) return true;
    const head = m[2].match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
    const heading = head
      ? head[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().toLowerCase()
      : "";
    if (/^(our\s+)?(photo\s+)?gallery$/.test(heading)) return true;
  }
  return false;
}

/**
 * Judge the persisted page against the brief's gallery request.
 * `fileSet` is the workspace's file inventory and `pageDir` the
 * page's own directory ("" at the root): a photo counts only when
 * its reference resolves to a real file, the same existence
 * standard the enrichment floor counts by.
 */
export function inspectBriefGallery(
  html: string,
  fileSet: ReadonlySet<string>,
  pageDir = "",
): BriefGalleryInspection {
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']*)["']/gi)) {
    const src = m[1].trim();
    if (!src || /^(https?:|data:|blob:)/i.test(src) || /placeholder/i.test(src)) continue;
    const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
    if (!rel || /\.svg$/i.test(rel)) continue;
    const resolved = pageDir ? `${pageDir}/${rel}` : rel;
    if (fileSet.has(resolved) || fileSet.has(rel) || fileSet.has(`public/${rel}`)) {
      seen.add(resolved);
    }
  }
  const hasGallerySection = gallerySectionExists(html);
  return {
    hasGallerySection,
    distinctPhotos: seen.size,
    passed: hasGallerySection && seen.size >= BRIEF_GALLERY_MIN_PHOTOS,
  };
}

/**
 * The loop-verified closing note for the gallery check. A missing
 * section and a short photo count are NAMED as gaps — the run
 * must not close with an unqualified success over either — and a
 * satisfied gallery is reported as verified on the re-read page,
 * exactly like the services judge's note.
 */
export function briefGalleryNote(inspection: BriefGalleryInspection): string {
  if (!inspection.hasGallerySection) {
    return (
      `Gallery check: your brief asked for a gallery, but the saved page has no gallery section — ` +
      `that part of the brief did not make it onto the page, and it is named here rather than passed over.`
    );
  }
  if (inspection.distinctPhotos < BRIEF_GALLERY_MIN_PHOTOS) {
    return (
      `Gallery check: your brief asked for a gallery, and one is on the saved page — but only ` +
      `${inspection.distinctPhotos} verified photo(s) could be placed on it, short of the ` +
      `${BRIEF_GALLERY_MIN_PHOTOS} photos it should carry. The gap is stated, not passed over.`
    );
  }
  return (
    `Gallery check: the gallery your brief asked for is on the saved page with ` +
    `${inspection.distinctPhotos} photos — verified by re-reading the saved page.`
  );
}
