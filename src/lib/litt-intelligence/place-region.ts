/**
 * Shared place/region parsing for the deterministic tools
 * (weather, time). ONE normalization path (PR #1364 review round,
 * 2026-12-23): every region source — parsed from the message,
 * saved in preferences, platform geo header, abbreviation, any
 * case — normalizes through normalizeRegion to the full state name
 * before any geocoder admin1 comparison. Claims 1 (saved "MI"
 * missing its forecast) and 6 (time "Spring Lake, MI" missing its
 * city) were the same defect at two doors: explicitly parsed
 * regions were normalized, saved/platform codes were not.
 */

import "server-only";

/**
 * US state names + abbreviations → the full name Open-Meteo returns
 * as admin1. A stated region is what disambiguates same-name cities:
 * "Spring Lake" alone geocodes to North Carolina first; the Michigan
 * Spring Lake is third. Dropping the region answers the wrong state.
 */
const US_STATES: Record<string, string> = {
  alabama: "Alabama", alaska: "Alaska", arizona: "Arizona", arkansas: "Arkansas",
  california: "California", colorado: "Colorado", connecticut: "Connecticut",
  delaware: "Delaware", florida: "Florida", georgia: "Georgia", hawaii: "Hawaii",
  idaho: "Idaho", illinois: "Illinois", indiana: "Indiana", iowa: "Iowa",
  kansas: "Kansas", kentucky: "Kentucky", louisiana: "Louisiana", maine: "Maine",
  maryland: "Maryland", massachusetts: "Massachusetts", michigan: "Michigan",
  minnesota: "Minnesota", mississippi: "Mississippi", missouri: "Missouri",
  montana: "Montana", nebraska: "Nebraska", nevada: "Nevada",
  "new hampshire": "New Hampshire", "new jersey": "New Jersey",
  "new mexico": "New Mexico", "new york": "New York",
  "north carolina": "North Carolina", "north dakota": "North Dakota",
  ohio: "Ohio", oklahoma: "Oklahoma", oregon: "Oregon", pennsylvania: "Pennsylvania",
  "rhode island": "Rhode Island", "south carolina": "South Carolina",
  "south dakota": "South Dakota", tennessee: "Tennessee", texas: "Texas",
  utah: "Utah", vermont: "Vermont", virginia: "Virginia", washington: "Washington",
  "west virginia": "West Virginia", wisconsin: "Wisconsin", wyoming: "Wyoming",
  "district of columbia": "District of Columbia",
  al: "Alabama", ak: "Alaska", az: "Arizona", ar: "Arkansas", ca: "California",
  co: "Colorado", ct: "Connecticut", de: "Delaware", fl: "Florida", ga: "Georgia",
  hi: "Hawaii", id: "Idaho", il: "Illinois", in: "Indiana", ia: "Iowa",
  ks: "Kansas", ky: "Kentucky", la: "Louisiana", me: "Maine", md: "Maryland",
  ma: "Massachusetts", mi: "Michigan", mn: "Minnesota", ms: "Mississippi",
  mo: "Missouri", mt: "Montana", ne: "Nebraska", nv: "Nevada", nh: "New Hampshire",
  nj: "New Jersey", nm: "New Mexico", ny: "New York", nc: "North Carolina",
  nd: "North Dakota", oh: "Ohio", ok: "Oklahoma", or: "Oregon", pa: "Pennsylvania",
  ri: "Rhode Island", sc: "South Carolina", sd: "South Dakota", tn: "Tennessee",
  tx: "Texas", ut: "Utah", vt: "Vermont", va: "Virginia", wa: "Washington",
  wv: "West Virginia", wi: "Wisconsin", wy: "Wyoming", dc: "District of Columbia",
};

/**
 * Normalize any region value to the full state name the geocoder
 * returns as admin1 ("MI" / "mi" / "michigan" → "Michigan").
 * Unknown non-empty values (non-US regions) pass through trimmed —
 * comparisons against them stay case-insensitive at the call site,
 * never silently dropped. Null/empty → null.
 */
export function normalizeRegion(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return US_STATES[trimmed.toLowerCase()] ?? trimmed;
}

/** True when a geocoder admin1 sits in the stated region (R1). */
export function regionMatchesAdmin1(
  region: string | null | undefined,
  admin1: string | null | undefined,
): boolean {
  const normalized = normalizeRegion(region);
  if (!normalized || !admin1) return false;
  return admin1.trim().toLowerCase() === normalized.toLowerCase();
}

const NON_CITY_WORDS = new Set([
  "the", "this", "that", "my", "your", "our", "a", "an",
  "morning", "afternoon", "evening", "night", "day", "week", "month", "year",
  "forecast", "weather", "general", "particular", "future", "past",
  "summer", "winter", "spring", "fall", "autumn",
  "today", "tomorrow", "yesterday",
  "celsius", "fahrenheit",
  "here", "there", "everywhere",
]);

/** Words that can never START a place name (determiners / deictics). */
const NON_PLACE_STARTERS = new Set([
  "the", "this", "that", "my", "your", "our", "a", "an",
  "here", "there", "everywhere",
]);

/** Trailing filler stripped from a captured place phrase. */
const PLACE_TRAILING_FILLER = new Set([
  "today", "tomorrow", "yesterday", "now", "please", "right",
]);

/**
 * Forecast-time words TERMINATE a captured place (claim 4): the
 * capture grammar stops at the first one, so "weather in New York
 * this week" captures "New York", never "New York this week".
 * "on" terminates only before a day name ("for Grand Haven on
 * Friday") — handled in splitPlacePhrase, since "on" can sit
 * inside real names ("Stratford on Avon" keeps its words; the
 * geocoder still resolves the full phrase or says so plainly).
 */
const PLACE_TERMINATORS = new Set([
  "today", "tomorrow", "tonight", "yesterday",
  "this", "next", "week", "weekend",
  "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday",
]);

export interface ExplicitPlace {
  /** City name, or a 5-digit ZIP (the geocoder resolves ZIPs). */
  city: string;
  /** Full state name when the user stated one, else null. */
  region: string | null;
}

/**
 * Split a captured place phrase ("Spring Lake Michigan", "Spring
 * Lake, MI", "Grand Haven") into city + optional stated region.
 * Returns null when the phrase is not a place ("the morning",
 * "spring" alone). A season word may START a multi-word city name
 * ("Spring Lake") — rejecting it was the 2026-12-23 defect where a
 * stated place was dropped and the city re-asked.
 */
export function splitPlacePhrase(raw: string): ExplicitPlace | null {
  // A comma before the last word marks it as a region slot, so a
  // lowercase abbreviation there ("Spring Lake, mi") is one.
  const commaBeforeLast = /,\s*[^,\s]+\s*$/.test(raw.trim());
  let words = raw
    .replace(/,/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z'-]/g, ""))
    .filter(Boolean);
  // Forecast-time terminators cut the capture (claim 4) — only
  // after at least one place word, so a phrase STARTING with one
  // ("this week") is rejected below, not truncated to nothing.
  const cut = words.findIndex(
    (w, i) => i > 0 && PLACE_TERMINATORS.has(w.toLowerCase()),
  );
  if (cut > 0) words = words.slice(0, cut);
  // "… on Friday": a trailing "on" left by the day-name cut.
  if (
    words.length >= 2 &&
    words[words.length - 1].toLowerCase() === "on"
  ) {
    words.pop();
  }
  while (words.length > 0 && PLACE_TRAILING_FILLER.has(words[words.length - 1].toLowerCase())) {
    words.pop();
  }
  if (words.length === 0 || words.length > 5) return null;
  if (NON_PLACE_STARTERS.has(words[0].toLowerCase())) return null;

  // Trailing region: two-word state name first, then one word / abbr.
  let region: string | null = null;
  let cityWords = words;
  if (words.length >= 3) {
    const two = `${words[words.length - 2]} ${words[words.length - 1]}`.toLowerCase();
    if (US_STATES[two]) {
      region = US_STATES[two];
      cityWords = words.slice(0, -2);
    }
  }
  if (!region && words.length >= 2) {
    const one = words[words.length - 1].toLowerCase();
    // A 2-letter token is an abbreviation only when written as one
    // (uppercase) or sitting in the comma region slot ("Spring
    // Lake, mi") — "in" / "or" as ordinary words must not become
    // Indiana / Oregon.
    const isAbbr =
      one.length === 2 &&
      (words[words.length - 1] === words[words.length - 1].toUpperCase() ||
        commaBeforeLast);
    if (US_STATES[one] && (one.length > 2 || isAbbr)) {
      region = US_STATES[one];
      cityWords = words.slice(0, -1);
    }
  }
  if (cityWords.length === 0) return null;
  // A lone non-city word is not a place; a multi-word name whose
  // words are all non-city words is not either.
  if (cityWords.every((w) => NON_CITY_WORDS.has(w.toLowerCase()))) return null;
  return { city: cityWords.join(" "), region };
}

/** State-name lookup for leading-strip parsing in tool-executor. */
export function stateNameFor(raw: string): string | null {
  return US_STATES[raw.trim().toLowerCase()] ?? null;
}
