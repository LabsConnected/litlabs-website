/**
 * Official store-page hours extraction.
 *
 * Search snippets for a branch page routinely carry no parseable
 * schedule for the asked day — a disclaimer, marketing copy, or a
 * dated list that ends before the asked date — while the official
 * page itself publishes the schedule as schema.org structured data
 * (openingHours / openingHoursSpecification) and/or a visible dated
 * "Store Hours" list. The live Muskegon sequence (2026-12-29) failed
 * exactly there: official sources rode first in the results, the
 * snippet yielded nothing for Wednesday, December 30, and the answer
 * was an honest couldn't-verify next to aggregator hours it rightly
 * refused to cite.
 *
 * This module extracts ONLY schedule evidence from a fetched official
 * branch page, in shapes the store-hours formatter already validates
 * (compact schema groups and dated entries). It is brand-generic: no
 * business, city, or hours are hardcoded. Anything ambiguous — several
 * entities with different schedules, disagreeing dated lists (store vs
 * curbside vs department), a department entity answering a main-store
 * ask — extracts nothing, and the caller falls back to the honest
 * couldn't-verify rather than guessing.
 */

export interface OfficialPageHoursEvidence {
  /** Synthetic snippet fragment for formatStoreHoursSearchResult. */
  evidence: string;
  /** True when a dated entry/specification pins the exact asked date. */
  exactDated: boolean;
  /** True when weekly compact schema hours are part of the evidence. */
  compact: boolean;
}

export interface OfficialPageHoursHints {
  business: string;
  place: string;
  /** Exact asked date, when the turn pins one (weekend asks pin two). */
  targetDates?: Array<{ month: number; day: number; year: number }>;
}

const DAY_ABBR: Record<string, string> = {
  sunday: "Su",
  monday: "Mo",
  tuesday: "Tu",
  wednesday: "We",
  thursday: "Th",
  friday: "Fr",
  saturday: "Sa",
  su: "Su",
  mo: "Mo",
  tu: "Tu",
  we: "We",
  th: "Th",
  fr: "Fr",
  sa: "Sa",
};
const ABBR_ORDER = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTH_NAMES = [
  "Jan.",
  "Feb.",
  "Mar.",
  "Apr.",
  "May",
  "Jun.",
  "Jul.",
  "Aug.",
  "Sep.",
  "Oct.",
  "Nov.",
  "Dec.",
];

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** "10:00" / "10:00:00" -> "10:00"; invalid -> null. 24:00 close allowed. */
function normClock(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

/**
 * One schema openingHours string ("Mo,Tu,We,Sa 10:00-21:00",
 * "Mo-Fr 09:00-17:00") -> normalized compact group, or null when the
 * shape is not exactly a day set plus a 24-hour range. Anything else
 * (prose, 12-hour times, stray text) is not schema evidence.
 */
function normCompactGroup(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = value
    .trim()
    .match(
      /^((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:\s*[-,]\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))*)\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*(\d{1,2}:\d{2}(?::\d{2})?)$/,
    );
  if (!m) return null;
  const opens = normClock(m[2]);
  const closes = normClock(m[3]);
  if (!opens || !closes) return null;
  const days: string[] = [];
  for (const part of m[1].split(",")) {
    const range = part.trim().match(/^(Mo|Tu|We|Th|Fr|Sa|Su)\s*-\s*(Mo|Tu|We|Th|Fr|Sa|Su)$/);
    if (range) {
      let i = ABBR_ORDER.indexOf(range[1]);
      const end = ABBR_ORDER.indexOf(range[2]);
      // Schema ranges run forward through the week, wrapping once.
      for (let step = 0; step < 7; step++) {
        days.push(ABBR_ORDER[i]);
        if (i === end) break;
        i = (i + 1) % 7;
      }
    } else {
      const day = part.trim();
      if (!ABBR_ORDER.includes(day)) return null;
      days.push(day);
    }
  }
  if (!days.length) return null;
  return `${[...new Set(days)].join(",")} ${opens}-${closes}`;
}

function dayAbbrOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // dayOfWeek may be a schema.org URL ("https://schema.org/Wednesday").
  const tail = value.trim().split(/[/:#]/).pop() ?? "";
  return DAY_ABBR[tail.toLowerCase()] ?? null;
}

interface EntityHours {
  name: string;
  locality: string;
  compact: string[];
  /** Dated entries for asked dates: "WednesdayDec. 3010:00 AM - 9:00 PM". */
  dated: string[];
}

function fmt12(clock: string): string {
  const [hRaw, min] = clock.split(":").map(Number);
  const suffix = hRaw < 12 || hRaw === 24 ? "AM" : "PM";
  const hour = hRaw % 12 === 0 ? 12 : hRaw % 12;
  return `${hour}:${String(min).padStart(2, "0")} ${suffix}`;
}

function parseIsoDate(value: unknown): { month: number; day: number; year: number } | null {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]) - 1, day: Number(m[3]) };
}

function dateKey(d: { month: number; day: number; year: number }): string {
  return `${d.year}-${d.month}-${d.day}`;
}

/** Collect every JSON-LD object (arrays and @graph flattened). */
function jsonLdObjects(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const scriptRe =
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1].trim());
    } catch {
      continue;
    }
    const stack: unknown[] = [parsed];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        stack.push(...node);
      } else if (node && typeof node === "object") {
        const obj = node as Record<string, unknown>;
        out.push(obj);
        if (Array.isArray(obj["@graph"])) stack.push(...obj["@graph"]);
      }
    }
  }
  return out;
}

function entityHours(
  obj: Record<string, unknown>,
  hints: OfficialPageHoursHints,
): EntityHours | null {
  const compact = new Set<string>();
  const openingHours = obj.openingHours;
  for (const value of Array.isArray(openingHours) ? openingHours : [openingHours]) {
    const group = normCompactGroup(value);
    if (group) compact.add(group);
  }

  const specs = obj.openingHoursSpecification;
  for (const spec of Array.isArray(specs) ? specs : specs ? [specs] : []) {
    if (!spec || typeof spec !== "object") continue;
    const s = spec as Record<string, unknown>;
    const opens = normClock(s.opens);
    const closes = normClock(s.closes);
    if (!opens || !closes) continue;
    const daysRaw = Array.isArray(s.dayOfWeek) ? s.dayOfWeek : [s.dayOfWeek];
    const days = daysRaw.map(dayAbbrOf).filter((d): d is string => Boolean(d));
    if (days.length) compact.add(`${[...new Set(days)].join(",")} ${opens}-${closes}`);
  }

  // Special (holiday) specifications pin exact dates. Only an entry
  // whose valid range covers an asked date becomes dated evidence;
  // a special entry with no opens/closes is the schema closed marker.
  const dated: string[] = [];
  const specials = obj.specialOpeningHoursSpecification;
  for (const spec of Array.isArray(specials) ? specials : specials ? [specials] : []) {
    if (!spec || typeof spec !== "object") continue;
    const s = spec as Record<string, unknown>;
    const from = parseIsoDate(s.validFrom);
    const through = parseIsoDate(s.validThrough) ?? from;
    if (!from || !through) continue;
    for (const target of hints.targetDates ?? []) {
      const t = Date.UTC(target.year, target.month, target.day);
      if (t < Date.UTC(from.year, from.month, from.day)) continue;
      if (t > Date.UTC(through.year, through.month, through.day)) continue;
      const weekday =
        WEEKDAY_NAMES[new Date(t).getUTCDay()];
      const opens = normClock(s.opens);
      const closes = normClock(s.closes);
      dated.push(
        opens && closes
          ? `${weekday}${MONTH_NAMES[target.month]} ${target.day}${fmt12(opens)} - ${fmt12(closes)}`
          : `${weekday}${MONTH_NAMES[target.month]} ${target.day}Closed`,
      );
    }
  }

  if (!compact.size && !dated.length) return null;
  const address =
    obj.address && typeof obj.address === "object"
      ? (obj.address as Record<string, unknown>)
      : null;
  return {
    name: typeof obj.name === "string" ? obj.name : "",
    locality:
      address && typeof address.addressLocality === "string"
        ? address.addressLocality
        : "",
    compact: [...compact].sort(),
    dated,
  };
}

const DEPARTMENT_WORDS =
  /\b(geek squad|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire|auto care|auto center|curbside)\b/i;

/**
 * Pick the entity whose schedule may answer the ask. A department
 * entity (Geek Squad, pharmacy, curbside, ...) never answers a
 * main-store ask, and the main store never answers a department ask
 * unless the department is part of the asked business name. When
 * several entities carry schedules, only a unique best match on
 * business name + city may answer; a tie extracts nothing.
 */
function pickEntity(
  entities: EntityHours[],
  hints: OfficialPageHoursHints,
): EntityHours | null {
  const businessNorm = normText(hints.business);
  const businessTokens = businessNorm.split(" ").filter((t) => t.length > 2);
  const cityNorm = normText(hints.place.split(",")[0]);
  const askedDept = DEPARTMENT_WORDS.test(hints.business);

  const scored = entities
    .filter((entity) => {
      const nameNorm = normText(entity.name);
      if (!nameNorm) return entities.length === 1;
      const entityDept = DEPARTMENT_WORDS.test(entity.name);
      if (entityDept && !askedDept) {
        // A department word that is part of the asked brand itself
        // ("Discount Tire", "CVS Pharmacy") is the store, not a
        // department inside it.
        const deptInBrand = entity.name
          .toLowerCase()
          .match(DEPARTMENT_WORDS)?.[0];
        if (!deptInBrand || !businessNorm.includes(normText(deptInBrand))) {
          return false;
        }
      }
      return true;
    })
    .map((entity) => {
      const nameNorm = ` ${normText(entity.name)} `;
      let score = 0;
      for (const token of businessTokens) {
        if (nameNorm.includes(` ${token} `)) score += 2;
      }
      if (cityNorm && normText(entity.locality) === cityNorm) score += 3;
      else if (cityNorm && nameNorm.includes(` ${cityNorm} `)) score += 1;
      return { entity, score };
    });

  if (!scored.length) return null;
  if (scored.length === 1) return scored[0].entity;
  scored.sort((a, b) => b.score - a.score);
  if (scored[0].score === 0 || scored[0].score === scored[1].score) {
    // Several schedules, no unique owner for this ask: ambiguous.
    // Identical schedules are not ambiguous — they agree.
    const signatures = new Set(
      scored.map(({ entity }) => [...entity.compact, ...entity.dated].join("|")),
    );
    return signatures.size === 1 ? scored[0].entity : null;
  }
  return scored[0].entity;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const n = Number(code);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    });
}

/** Visible text: scripts/styles dropped, tags become spaces. */
function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ");
}

interface DatedEntry {
  index: number;
  end: number;
  key: string;
  text: string;
}

const DATED_ENTRY_RE =
  /\b(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s*,?\s*(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s*(\d{1,2})(?:st|nd|rd|th)?\s*(Closed|(?:1[0-2]|[1-9])(?::\d{2})?\s*[ap]\.?m\.?\s*(?:-|–|to)\s*(?:1[0-2]|[1-9])(?::\d{2})?\s*[ap]\.?m\.?)/gi;

const NON_STORE_HEADING =
  /\b(curbside hours|geek squad|pharmacy hours|optical hours|vision hours|clinic hours|bakery hours|deli hours|salon hours|auto care center hours|auto center hours|tire center hours|garden center hours|photo center hours)\b/gi;
const STORE_HEADING = /\b(?:main\s+)?store hours\b/gi;

function lastHeadingIndex(text: string, re: RegExp, before: number): number {
  let last = -1;
  for (const match of text.slice(0, before).matchAll(re)) {
    last = match.index ?? -1;
  }
  return last;
}

/**
 * Dated weekly lists from visible text. A run of at least three
 * adjacent dated entries is a schedule list; a lone dated mention is
 * not. Runs headed by a non-store heading (curbside, Geek Squad,
 * pharmacy, ...) are that owner's list. When surviving runs disagree
 * on any shared date the page carries competing lists and nothing is
 * extracted; agreeing runs collapse to one.
 */
function datedListEvidence(text: string): string[] {
  const entries: DatedEntry[] = [];
  for (const match of text.matchAll(DATED_ENTRY_RE)) {
    const index = match.index ?? 0;
    entries.push({
      index,
      end: index + match[0].length,
      key: `${match[1].toLowerCase()}|${match[2].toLowerCase()}|${Number(match[3])}`,
      text: match[0].replace(/\s+/g, " ").trim(),
    });
  }
  if (!entries.length) return [];

  const runs: DatedEntry[][] = [];
  for (const entry of entries) {
    const run = runs[runs.length - 1];
    if (run && entry.index - run[run.length - 1].end <= 40) run.push(entry);
    else runs.push([entry]);
  }

  const surviving = runs.filter((run) => {
    if (run.length < 3) return false;
    const start = run[0].index;
    const storeAt = lastHeadingIndex(text, STORE_HEADING, start);
    const otherAt = lastHeadingIndex(text, NON_STORE_HEADING, start);
    // The nearest preceding heading owns the list. A disclaimer
    // ("Geek Squad hours may vary from Store hours") names both;
    // the store heading inside it is nearest, so the store list
    // survives — mirroring the snippet disclaimer rule.
    if (otherAt > storeAt && start - otherAt <= 240) return false;
    return true;
  });
  if (!surviving.length) return [];

  const byKey = new Map<string, string>();
  for (const run of surviving) {
    for (const entry of run) {
      const prior = byKey.get(entry.key);
      if (prior && prior !== entry.text) return [];
      byKey.set(entry.key, entry.text);
    }
  }
  return [...byKey.values()];
}

/** Visible compact schema line ("Hours: Mo,Tu,We,Sa 10:00-21:00, ..."). */
function visibleCompactEvidence(text: string): string[] {
  const groups = new Set<string>();
  for (const match of text.matchAll(
    /\bhours?\s*:\s*((?:Mo|Tu|We|Th|Fr|Sa|Su)[^.;]{0,160})/gi,
  )) {
    for (const part of match[1].split(/,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su)\b[^,]*\d{1,2}:\d{2})/)) {
      const group = normCompactGroup(part.trim().replace(/,$/, ""));
      if (group) groups.add(group);
    }
    // The split above cannot separate "Mo,Tu 10:00-21:00" day commas
    // from group commas reliably; also try whole comma-joined groups
    // by scanning for day-set + range patterns directly.
    for (const groupMatch of match[1].matchAll(
      /((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:\s*,\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))*)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/g,
    )) {
      const group = normCompactGroup(
        `${groupMatch[1]} ${groupMatch[2]}-${groupMatch[3]}`,
      );
      if (group) groups.add(group);
    }
  }
  return [...groups].sort();
}

export function extractOfficialStoreHoursEvidence(
  html: string,
  hints: OfficialPageHoursHints,
): OfficialPageHoursEvidence | null {
  if (!html) return null;

  const entities = jsonLdObjects(html)
    .map((obj) => entityHours(obj, hints))
    .filter((entity): entity is EntityHours => Boolean(entity));
  const entity = entities.length ? pickEntity(entities, hints) : null;

  const text = visibleText(html);
  const datedList = datedListEvidence(text);
  const visibleCompact = visibleCompactEvidence(text);

  const compact = new Set<string>(entity?.compact ?? []);
  // Visible compact hours only count when structured data did not
  // already pin the schedule; two different compact schedules on one
  // page (store + department) must not merge into one answer.
  if (!compact.size && visibleCompact.length) {
    for (const group of visibleCompact) compact.add(group);
  } else if (
    compact.size &&
    visibleCompact.length &&
    visibleCompact.some((group) => !compact.has(group))
  ) {
    // Structured and visible schedules disagree: keep the structured
    // one only when it also carries exact dated evidence; otherwise
    // the page is ambiguous and extracts nothing.
    if (!entity?.dated.length && !datedList.length) return null;
    compact.clear();
  }

  const dated = [...new Set([...(entity?.dated ?? []), ...datedList])];
  if (!compact.size && !dated.length) return null;

  const targetKeys = new Set((hints.targetDates ?? []).map(dateKey));
  const exactDated =
    dated.length > 0 &&
    (entity?.dated.length
      ? true
      : datedList.some((entry) => {
          const m = entry.match(
            /\b(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s*,?\s*([A-Za-z]+)\.?\s*(\d{1,2})/i,
          );
          if (!m) return false;
          const month = MONTH_NAMES.findIndex((name) =>
            name.toLowerCase().startsWith(m[1].slice(0, 3).toLowerCase()),
          );
          if (month < 0) return false;
          return (hints.targetDates ?? []).some(
            (target) => target.month === month && target.day === Number(m[2]),
          );
        })) &&
    targetKeys.size > 0;

  const parts: string[] = [];
  if (dated.length) parts.push(`Store Hours ${dated.join(" ")}`);
  if (compact.size) parts.push(`Hours: ${[...compact].sort().join(", ")}`);
  return {
    evidence: parts.join(". "),
    exactDated: Boolean(exactDated),
    compact: compact.size > 0,
  };
}
