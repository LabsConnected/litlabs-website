/**
 * LiTT Current-Time Tool — deterministic time/date answers.
 *
 * Why this exists (production evidence, 2026-12-05): "What time is it
 * in London right now?" matched no deterministic tool intent, so it
 * fell through to the model lanes, which answered from web-search
 * SNIPPETS — a Time.is page fragment frozen at crawl time. The answer
 * was ~22 minutes stale, its own snippets disagreed with each other,
 * and another conversation the same day answered ~48 minutes off
 * while stating it had no browsing at all. Snippet text is page
 * content as published; it is never live data.
 *
 * This tool removes the guesswork entirely: the current time for a
 * place is COMPUTED from the server clock (UTC) converted with the
 * place's IANA timezone via Intl — the same mechanism every OS clock
 * uses. No search result, snippet, or model memory is involved, so
 * the answer is live by construction and identical in every lane.
 *
 * Place → timezone resolution order:
 *   1. The place IS a timezone ("UTC", "Europe/London", "eastern time")
 *   2. A curated table of common cities / single-zone countries
 *   3. Open-Meteo geocoding (the weather provider's existing lookup),
 *      whose result carries the place's IANA timezone
 * An unresolvable place returns null — the caller asks the user to
 * name a city rather than guessing a zone.
 */

import "server-only";
import { geocodeCity } from "./weather-provider";
import {
  countryMatches,
  dropPrepositionBeforeRegion,
  firstSentenceSegment,
  isRequestPhrasePlace,
  validateAssertedPlace,
  isSentenceOnlyPhrase,
  regionMatchesAdmin1,
  splitPlacePhrase,
  stripLeadingSentenceWords,
  stripTrailingPlaceFurniture,
} from "./place-region";

/* ── Place → IANA timezone table ────────────────────────────────── */

const PLACE_TIMEZONES: Record<string, string> = {
  // Timezone names and common aliases
  "utc": "UTC",
  "gmt": "UTC",
  "coordinated universal time": "UTC",
  "eastern time": "America/New_York",
  "eastern": "America/New_York",
  "central time": "America/Chicago",
  "mountain time": "America/Denver",
  "pacific time": "America/Los_Angeles",
  "british time": "Europe/London",
  "central european time": "Europe/Paris",
  "india time": "Asia/Kolkata",

  // North America
  "new york": "America/New_York",
  "new york city": "America/New_York",
  "nyc": "America/New_York",
  "boston": "America/New_York",
  "washington": "America/New_York",
  "washington dc": "America/New_York",
  "miami": "America/New_York",
  "atlanta": "America/New_York",
  "detroit": "America/Detroit",
  "grand haven": "America/Detroit",
  "grand haven, michigan": "America/Detroit",
  "grand haven michigan": "America/Detroit",
  "muskegon": "America/Detroit",
  "chicago": "America/Chicago",
  "houston": "America/Chicago",
  "dallas": "America/Chicago",
  "austin": "America/Chicago",
  "new orleans": "America/Chicago",
  "denver": "America/Denver",
  "phoenix": "America/Phoenix",
  "las vegas": "America/Los_Angeles",
  "los angeles": "America/Los_Angeles",
  "san francisco": "America/Los_Angeles",
  "seattle": "America/Los_Angeles",
  "portland": "America/Los_Angeles",
  "san diego": "America/Los_Angeles",
  "honolulu": "Pacific/Honolulu",
  "anchorage": "America/Anchorage",
  "toronto": "America/Toronto",
  "montreal": "America/Toronto",
  "vancouver": "America/Vancouver",
  "mexico city": "America/Mexico_City",
  "sao paulo": "America/Sao_Paulo",

  // Europe
  "london": "Europe/London",
  "uk": "Europe/London",
  "united kingdom": "Europe/London",
  "britain": "Europe/London",
  "england": "Europe/London",
  "dublin": "Europe/Dublin",
  "ireland": "Europe/Dublin",
  "paris": "Europe/Paris",
  "france": "Europe/Paris",
  "berlin": "Europe/Berlin",
  "germany": "Europe/Berlin",
  "madrid": "Europe/Madrid",
  "spain": "Europe/Madrid",
  "rome": "Europe/Rome",
  "italy": "Europe/Rome",
  "amsterdam": "Europe/Amsterdam",
  "netherlands": "Europe/Amsterdam",
  "lisbon": "Europe/Lisbon",
  "portugal": "Europe/Lisbon",
  "zurich": "Europe/Zurich",
  "vienna": "Europe/Vienna",
  "stockholm": "Europe/Stockholm",
  "oslo": "Europe/Oslo",
  "copenhagen": "Europe/Copenhagen",
  "helsinki": "Europe/Helsinki",
  "athens": "Europe/Athens",
  "greece": "Europe/Athens",
  "warsaw": "Europe/Warsaw",
  "prague": "Europe/Prague",
  "budapest": "Europe/Budapest",
  "moscow": "Europe/Moscow",
  "istanbul": "Europe/Istanbul",
  "turkey": "Europe/Istanbul",

  // Asia / Middle East / Africa / Oceania
  "dubai": "Asia/Dubai",
  "uae": "Asia/Dubai",
  "jerusalem": "Asia/Jerusalem",
  "israel": "Asia/Jerusalem",
  "cairo": "Africa/Cairo",
  "egypt": "Africa/Cairo",
  "johannesburg": "Africa/Johannesburg",
  "south africa": "Africa/Johannesburg",
  "lagos": "Africa/Lagos",
  "nigeria": "Africa/Lagos",
  "nairobi": "Africa/Nairobi",
  "kenya": "Africa/Nairobi",
  "karachi": "Asia/Karachi",
  "pakistan": "Asia/Karachi",
  "mumbai": "Asia/Kolkata",
  "delhi": "Asia/Kolkata",
  "new delhi": "Asia/Kolkata",
  "india": "Asia/Kolkata",
  "dhaka": "Asia/Dhaka",
  "bangladesh": "Asia/Dhaka",
  "bangkok": "Asia/Bangkok",
  "thailand": "Asia/Bangkok",
  "jakarta": "Asia/Jakarta",
  "indonesia": "Asia/Jakarta",
  "kuala lumpur": "Asia/Kuala_Lumpur",
  "malaysia": "Asia/Kuala_Lumpur",
  "singapore": "Asia/Singapore",
  "manila": "Asia/Manila",
  "philippines": "Asia/Manila",
  "ho chi minh city": "Asia/Ho_Chi_Minh",
  "vietnam": "Asia/Ho_Chi_Minh",
  "hong kong": "Asia/Hong_Kong",
  "beijing": "Asia/Shanghai",
  "shanghai": "Asia/Shanghai",
  "china": "Asia/Shanghai",
  "taipei": "Asia/Taipei",
  "seoul": "Asia/Seoul",
  "tokyo": "Asia/Tokyo",
  "japan": "Asia/Tokyo",
  "sydney": "Australia/Sydney",
  "melbourne": "Australia/Melbourne",
  "brisbane": "Australia/Brisbane",
  "perth": "Australia/Perth",
  "auckland": "Pacific/Auckland",
  "new zealand": "Pacific/Auckland",
};

/* ── Intent detection ───────────────────────────────────────────── */

/**
 * Shapes that look time-adjacent but are NOT "what is the current
 * time" asks — schedules, openings, durations. Detection must never
 * steal them from the lanes that own them.
 */
// R72: conversion and difference questions are how-to
// asks, never current-time asks ("How do I convert local
// time to UTC?", "Convert local time to UTC", "What is
// the time difference between London and Tokyo?", "How
// many hours ahead is London?") — the model lane owns
// them; the time tool must not assert the conversion
// target as a place or steal the turn placeless.
const TIME_QUESTION_EXCLUSIONS =
  /\bwhat time (?:does|do|did|will|would|should|can|is the|is there|are|was)\b|\bhow (?:much|long) time\b|\btime (?:zone|frame|period|limit|management)\b|\bconvert(?:ing|s|ed)?\b|\bconversion\b|\btime difference\b|\bhow many hours\b|\bhours (?:ahead|behind)\b/i;

// The preposition before a place stacks in speech ("what time
// is it for in Spring Lake Michigan", "over in Grand Haven"):
// the whole stack belongs to the sentence, never the place
// (R18, same rule as the weather door). A forecast phrase may
// sit before the stack the same way ("what time is it next
// week in Grand Haven", R39 door parity); cleanPlace strips
// it when it rides inside the capture instead ("for next
// week Grand Haven").
// R92: the multiword forecast forms ride before the
// stack the same way ("what time is it next few days
// in Grand Haven" / "this coming weekend in …").
const FORECAST_PHRASE = String.raw`(?:\s+(?:(?:the\s+)?(?:next|coming|following)\s+(?:few\s+)?(?:days|weeks|months|week|weekend)|this\s+coming\s+(?:weekend|week)|few\s+(?:days|weeks|months)|(?:next|this)\s+(?:week|weekend|month|year|morning|afternoon|evening|night|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?)|(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+(?:morning|afternoon|evening|night)))?`;
// R70: an intensifier/directional stack before its
// preposition ("right in", "all in", "down in", "right
// now in") belongs to the sentence at the time door
// exactly as at the extract door; the stated place after
// the stack is the place.
// R74: the stack may end on over/on exactly as at the
// other doors ("what time is it right on Grand Haven",
// "all over Grand Haven" states Grand Haven).
const PREP_STACK = String.raw`(?:\s+(?:right|all|just|down|up|out|back|way|here|there|close|far|now))*\s+(?:in|for|at|near|around|over|by|outside|to|on)(?:\s+(?:in|for|at|near|around|over))*\s+`;
const PLACE_PATTERNS: RegExp[] = [
  new RegExp(
    String.raw`\bwhat(?:'s| is) the (?:current |local )?(?:time|date|day)(?: and date)?${FORECAST_PHRASE}${PREP_STACK}(.+)`,
    "i",
  ),
  new RegExp(String.raw`\bwhat time is it${FORECAST_PHRASE}${PREP_STACK}(.+)`, "i"),
  new RegExp(String.raw`\bwhat day is it${FORECAST_PHRASE}${PREP_STACK}(.+)`, "i"),
  new RegExp(
    String.raw`\bcurrent (?:time|date)(?: and date)?${FORECAST_PHRASE}${PREP_STACK}(.+)`,
    "i",
  ),
  new RegExp(String.raw`\blocal time${FORECAST_PHRASE}${PREP_STACK}(.+)`, "i"),
  /\btime(?:\s+(?:in|for|at|near|around|over))+\s+(.+?)\s*(?:right now|now)\s*[?.!]*\s*$/i,
];

const NO_PLACE_PATTERNS: RegExp[] = [
  /\bwhat(?:'s| is) the (?:current |local )?(?:time|date|day)\b/i,
  /\bwhat time is it\b/i,
  /\bwhat day is it\b/i,
  /\bcurrent time\b/i,
];

/** Clean a captured place phrase: drop trailing punctuation and time filler. */
function cleanPlace(raw: string): string {
  // A following sentence never joins the place (R23):
  // "what time is it in Portland OR. Thanks" is Portland,
  // Oregon — the sentence-ending code ends the capture.
  let place = stripTrailingPlaceFurniture(
    stripLeadingSentenceWords(firstSentenceSegment(raw))
      .replace(/[?.!,;:]+\s*$/, "")
      .trim(),
  );
  // Polite suffixes end the place with or without their
  // comma (R27/R62), same as the weather door, short or
  // long form: "Grand Haven, thanks", "Grand Haven,
  // please", and "Grand Haven, thank you very much"
  // state Grand Haven; the filler never rides in the
  // place the geocoder is asked for.
  for (;;) {
    const stripped = stripTrailingPlaceFurniture(place)
      .replace(
        /(?:\s*,\s*|\s+)(?:right now|now|today|please|thanks(?:\s+(?:a lot|so much|very much))?|thank you(?:\s+(?:very much|so much))?)\s*$/i,
        "",
      )
      .replace(/[?.!,;:]+\s*$/, "")
      .trim();
    if (stripped === place) break;
    place = stripped;
  }
  return dropPrepositionBeforeRegion(place);
}

/**
 * Detects a "what is the current time/date (in PLACE)?" question.
 * Returns the named place (original casing, cleaned), `{ place: null }`
 * for a placeless ask ("what time is it?"), or null when the message
 * is not a current-time question.
 */
export function detectTimeIntent(
  message: string,
): { place: string | null } | null {
  if (TIME_QUESTION_EXCLUSIONS.test(message)) return null;

  for (const pattern of PLACE_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1]) {
      let place = cleanPlace(match[1]);
      // Sentence furniture before the stated place ("what time
      // is it for a run in Grand Haven"): when the whole
      // capture does not read as a place, retry after the last
      // preposition (R21, same rule as the weather door). A
      // capture that already reads as a place is never
      // re-read, so "Spring Lake in Michigan" keeps its city.
      if (place && !splitPlacePhrase(place)) {
        const retry = place.match(
          /\b(?:in|at|near|around)\s+(.+)$/i,
        );
        if (retry?.[1]) {
          const retried = cleanPlace(retry[1]);
          if (retried && splitPlacePhrase(retried)) place = retried;
        }
      }
      // A deictic/sentence-word capture ("around here", "at
      // home", "near me") states no place (R20): fall through
      // to the placeless reading — saved/device timezone —
      // instead of geocoding a city named here/home. A
      // request phrase wearing a region ("Show the
      // Michigan") states no place at this door either
      // (R36); genuine verb-led names ("Tell City Indiana")
      // carry no furniture and read.
      // R66: the capture returns as a place only when the
      // shared splitter reads it as one. Region-less
      // locality phrases ("the Detroit area", "Detroit
      // area", "the Bay Area", "the Upper Peninsula")
      // and determiner time/generic furniture ("the
      // morning", "the city", "the suburbs") state no
      // place and fall through honestly (L4); a region-
      // carried area still reads ("the Grand Haven
      // Michigan area", "Bay Area California").
      const split = splitPlacePhrase(place);
      const localityPhrase =
        /(?:^|\s)area$/i.test(place) &&
        !(split && (split.region || split.country));
      const determinerGeneric =
        /^the\s+(?:city|town|village|borough|area|region|suburbs|neighborhood|neighbourhood|morning|afternoon|evening|night|day|week|weekend|downtown|uptown|midtown|(?:north|south|east|west)\s+side)$/i.test(
          place,
        );
      if (
        place.length >= 2 &&
        split &&
        !localityPhrase &&
        !determinerGeneric &&
        !isSentenceOnlyPhrase(place) &&
        !isRequestPhrasePlace(split) &&
        // R95: every time pattern anchors its capture
        // behind a place preposition, so a predicate-
        // named town reads ("what time is it in Nice?")
        // exactly as at the weather door.
        validateAssertedPlace(split, {
          explicitPlacePreposition: true,
        }) !== null
      ) {
        return { place };
      }
    }
  }

  if (NO_PLACE_PATTERNS.some((re) => re.test(message))) {
    return { place: null };
  }

  return null;
}

/* ── Place → timezone resolution ────────────────────────────────── */

/** True when `tz` is a timezone Intl can actually compute with. */
export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Lookup keys for a place phrase, most specific first: the full
 * phrase, the phrase without a comma suffix ("Grand Haven, Michigan"
 * → "Grand Haven"), and the comma-joined form ("grand haven michigan").
 */
function placeLookupKeys(place: string): string[] {
  const normalized = place.toLowerCase().replace(/\s+/g, " ").trim();
  const keys = [normalized];
  if (normalized.includes(",")) {
    keys.push(normalized.split(",")[0].trim());
    keys.push(normalized.replace(/,/g, "").replace(/\s+/g, " ").trim());
  }
  return [...new Set(keys.filter(Boolean))];
}

type Geocoder = (
  city: string,
  count?: number,
) => Promise<
  Array<{
    name?: string;
    timezone: string | null;
    admin1?: string | null;
    country?: string | null;
    countryCode?: string | null;
  }>
>;

/**
 * Resolve a named place to its IANA timezone: curated table first
 * (deterministic, offline), then the existing Open-Meteo geocoder
 * whose result carries the zone. Returns null when neither can —
 * the caller must ask, never guess.
 */
export async function resolveTimeZoneForPlace(
  place: string,
  geocode: Geocoder = geocodeCity,
): Promise<string | null> {
  const keys = placeLookupKeys(place);
  const split = splitPlacePhrase(place);
  const statedContext = Boolean(split?.region || split?.country);

  // The place may BE a timezone: "UTC", "Europe/London", "GMT".
  // Canonicalize through Intl so the returned zone is the proper
  // IANA spelling regardless of the casing the user typed.
  for (const key of keys) {
    if (isValidTimeZone(key)) {
      return new Intl.DateTimeFormat("en-US", { timeZone: key })
        .resolvedOptions().timeZone;
    }
  }
  // Curated table: a bare city ("London", "Perth") or an exact
  // composite key may answer offline. When a region/country was
  // stated, a city-only key must NOT override it — "London,
  // Ontario" is not Europe/London and "Perth, WA, AU" is not
  // answered by guessing; the region-aware geocode below decides
  // (round-2 claims 1 and 3).
  for (const key of keys) {
    if (statedContext && key !== keys[0]) continue;
    const tableHit = PLACE_TIMEZONES[key];
    if (tableHit) return tableHit;
  }

  try {
    // Region-aware geocoding (Larry, 2026-12-23; round-1 claim 6,
    // round-2 claims 1–3): the full phrase "Spring Lake Michigan"
    // geocodes to nothing, "Spring Lake" alone resolves North
    // Carolina first, and "Windsor, Ontario" must geocode
    // "Windsor" with Ontario as the match context. Split city +
    // region + country through the shared phrase splitter —
    // comma or not, abbreviation or full name, one country-aware
    // normalization path — geocode the city part (ZIPs and
    // unicode names intact), and when a region/country was
    // stated only accept a result in it.
    const region = split?.region ?? null;
    const country = split?.country ?? null;
    const cityPart = split?.city ?? place.split(",")[0].trim();
    const results = await geocode(cityPart, 10);
    // Answer-time certainty (Larry, Dec 24, 2026): a bare
    // same-name place geocoding to several timezones is
    // uncertain — return null so the caller asks, never
    // the first result's zone confidently. Curated exact
    // keys above still answer; a stated region/country
    // still narrows below.
    if (!region && !country && !/^\d+$/.test(cityPart.trim())) {
      const exact = results.filter(
        (r) =>
          !r.name ||
          r.name.localeCompare(cityPart, undefined, {
            sensitivity: "base",
          }) === 0,
      );
      const considered = exact.length > 0 ? exact : results;
      const zones = new Set(
        considered.map((r) => r.timezone).filter(Boolean),
      );
      if (zones.size > 1) return null;
    }
    const match =
      region || country
        ? results.find(
            (r) =>
              (!region || regionMatchesAdmin1(region, r.admin1, country)) &&
              countryMatches(country, r.country, r.countryCode),
          )
        : results[0];
    const tz = match?.timezone ?? null;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {
    // Geocoder unreachable — resolution fails honestly below.
  }

  return null;
}

/* ── Deterministic computation + formatting ─────────────────────── */

export interface ZonedDateTime {
  /** "11:01 PM" */
  timeLabel: string;
  /** "GMT" / "EST" / "CET" — the zone's own abbreviation at that instant */
  zoneAbbrev: string;
  /** "Friday, December 5, 2026" */
  dateLabel: string;
  /** "23:01 UTC" — the same instant on the server clock */
  utcLabel: string;
}

/**
 * Compute the wall-clock time of instant `now` in `timeZone`.
 * Pure function of (now, timeZone) — the fixed-clock tests pin exact
 * outputs across DST transitions in both hemispheres.
 */
export function computeZonedDateTime(
  now: Date,
  timeZone: string,
): ZonedDateTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).formatToParts(now);

  const part = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "";

  // ICU's en-US short names cover US zones (EST/EDT) and GMT, but
  // render much of the world as raw offsets ("GMT+1" for Paris in
  // winter). When the en-US form is an offset, prefer en-GB's named
  // form when it has one (CET, BST); zones with no named form in
  // either locale (Sydney, Tokyo) keep the accurate offset form.
  let zoneAbbrev = part("timeZoneName");
  if (/^GMT[+-]/.test(zoneAbbrev)) {
    const gbAbbrev =
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        timeZoneName: "short",
      })
        .formatToParts(now)
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    if (gbAbbrev && !/^GMT[+-]/.test(gbAbbrev)) zoneAbbrev = gbAbbrev;
  }

  const utcParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const utcPart = (type: string) =>
    utcParts.find((p) => p.type === type)?.value ?? "";

  return {
    timeLabel: `${part("hour")}:${part("minute")} ${part("dayPeriod")}`,
    zoneAbbrev,
    dateLabel: `${part("weekday")}, ${part("month")} ${part("day")}, ${part("year")}`,
    utcLabel: `${utcPart("hour")}:${utcPart("minute")} UTC`,
  };
}

/**
 * The user-facing answer. Leads with the computed time; the second
 * line is the provenance — server clock + IANA zone — so the answer
 * carries its source and instant with it, unlike a snippet.
 */
export function formatTimeAnswer(args: {
  placeLabel: string;
  timeZone: string;
  now: Date;
}): string {
  const z = computeZonedDateTime(args.now, args.timeZone);
  return (
    `The current time in ${args.placeLabel} is ${z.timeLabel} ${z.zoneAbbrev} — ${z.dateLabel}.\n\n` +
    `Source: computed from the server clock (${z.utcLabel}) in the ${args.timeZone} timezone — live by construction, not read from a web page.`
  );
}
