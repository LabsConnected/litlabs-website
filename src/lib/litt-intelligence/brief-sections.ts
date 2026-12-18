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
