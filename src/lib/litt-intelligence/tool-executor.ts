/**
 * LiTT Tool Executor — shared intent detection + tool execution.
 *
 * This is the canonical server-side module that BOTH chat endpoints use:
 *   - /api/agents/chat  (Studio chat)
 *   - /api/litt/think   (LiTT command-center)
 *
 * Before calling the LLM, each endpoint runs `detectAndExecuteTool` to check
 * whether the user's message matches a real-time tool intent (weather,
 * current time, etc.). If a tool fires, the formatted live result is
 * returned directly — the LLM is never asked to "guess" real-time data.
 *
 * When no tool matches, the caller proceeds with normal LLM generation.
 */

import "server-only";
import { getUserContext, hasLocation } from "./user-context";
import type { UserContext } from "./user-context";
import {
  fetchWeatherForUser,
  type WeatherToolResponse,
} from "./weather-tool";
import {
  executeWebSearch,
  executeWebFetch,
  type WebSearchToolResponse,
  type WebFetchToolResponse,
} from "./web-search-tool";
import {
  runOneShotScreenshot,
  detectScreenshotIntent,
  extractScreenshotUrl,
} from "./browser-agent";
import {
  detectTimeIntent,
  resolveTimeZoneForPlace,
  formatTimeAnswer,
  isValidTimeZone,
} from "./time-tool";
import { checkPermission, recordToolCall } from "./permission-gate";
import { geocodeCity } from "./weather-provider";
import type { ConversationTurn } from "./turn-resolver";
import {
  detectIncompleteSearchAsk,
  incompleteSearchClarification,
} from "./search-intent";
import {
  countryNameFor,
  regionMatchesAdmin1,
  normalizeRegion,
  isForecastPhraseCapture,
  countryMatches,
  DISCOURSE_FILLER_WORDS,
  isDatePhraseCapture,
  startsWithDatePhrase,
  dropPrepositionBeforeRegion,
  firstSentenceSegment,
  isCodeFormPlaceCode,
  isFillerSentence,
  isPurposeCapture,
  isKnownPlaceCode,
  isPrepositionWord,
  isRequestPhrasePlace,
  isSentenceOnlyPhrase,
  isSentenceWord,
  knownRegionPhrase,
  lastSentenceSegment,
  leadingStripEarnsPlace,
  NAME_LEADING_WORDS,
  PREDICATE_WORDS,
  validateAssertedPlace,
  normalizeCountry,
  sentenceSegments,
  splitPlacePhrase,
  subcountryRegionFor,
  stripLeadingSentenceWords,
  stripTrailingPlaceFurniture,
  type ExplicitPlace,
} from "./place-region";

export type { ExplicitPlace };

/* ── Types ──────────────────────────────────────────────────────── */

export type ToolId = "weather" | "time" | "web_search" | "web_fetch" | "browser_screenshot" | "clarify" | "none";

/* ── Explicit location extraction ──────────────────────────────── */

/**
 * True when a bare clean capture is only the fallback place's
 * own stated region/country (R32): "weather in Friday Harbor
 * in Washington" first captures the full stated place as
 * fallback (Friday is a forecast word), then the scan retries
 * at "in Washington" and the bare region must not replace
 * the city. Same for a code-form city word ("DE Pere in
 * Wisconsin"), a conditional-word city ("Morning Sun in
 * Iowa"), "<region> state", and a stated country ("Friday
 * Harbor in Canada"). A clean capture carrying its own city
 * or region is never this shape, so R31's stated-place-wins
 * retry ("Christmas in Spring Lake Michigan") stands.
 */
function bareCaptureIsOwnRegion(
  fallback: ExplicitPlace,
  place: ExplicitPlace,
): boolean {
  // R81: a retry capture that is the fallback's own
  // region plus its country ("London near Ontario
  // Canada" retrying at "Ontario Canada") is the
  // same demotion as the bare region; a capture
  // carrying its own region, or a different country,
  // is a stated place of its own.
  if (place.region) return false;
  if (
    place.country &&
    normalizeCountry(place.country) !==
      normalizeCountry(fallback.country)
  ) {
    return false;
  }
  if (!fallback.region && !fallback.country) return false;
  const city = place.city.trim();
  if (fallback.region) {
    const bare = city.replace(/\s+state$/i, "");
    if (bare.toLowerCase() === fallback.region.toLowerCase()) return true;
    if (knownRegionPhrase(bare)?.region === fallback.region) return true;
  }
  if (fallback.country) {
    const stated = countryNameFor(city) ?? normalizeCountry(city);
    if (stated && stated === normalizeCountry(fallback.country)) return true;
  }
  return false;
}

/**
 * Extracts an explicit place from a weather-related message.
 * Matches patterns like "weather in Grand Haven", "weather like in
 * Spring Lake Michigan", "temperature in 49456".
 */
export function extractExplicitPlace(message: string): ExplicitPlace | null {
  if (!hasWeatherKeyword(message)) return null;

  // The scan tries EVERY preposition after the weather keyword,
  // in order (R21): the lazy first-preposition match swallowed
  // sentence furniture into the capture and never retried —
  // "weather for a run in Grand Haven" found nothing, "weather
  // around noon in Grand Haven" captured "noon in Grand
  // Haven", "weather for tomorrow morning in Kansas City KS"
  // truncated the stated region. The first CLEAN capture wins;
  // a capture that needed sentence-word stripping (R18/R20) is
  // a fallback only, so a later clean capture carrying the
  // stated region beats an earlier truncated stack. A capture
  // that is nothing but sentence words ("around noon") is
  // rejected outright and the reader falls through to the
  // place-first reading, then saved location or the city ask.
  const anchor = message.match(
    /\b(?:what should i wear|do i need an umbrella|weather|temperature|forecast|rain|snow|wind|humidity|umbrella|how hot|how cold|how windy|how humid|is it hot|is it cold|is it raining|is it snowing|is it windy|is it humid)\b/iu,
  );
  if (anchor?.index !== undefined) {
    // Unicode place names and stated ZIPs are place tokens too
    // (round-2 claim 2): "Tromsø", "São Paulo", "32501,
    // Florida" all capture whole; splitPlacePhrase owns the
    // city/region/country reading and forecast terminators.
    // A short abbreviation keeps its period inside the capture
    // ("St. Louis"); a sentence period ends the capture,
    // including after a sentence-ending state code ("weather
    // in Portland OR. Thanks!" — R23; the abbreviation
    // exception never swallows the following sentence).
    const token = String.raw`(?:(?:\p{L}\.)+\p{L}|(?:St|Ste|Mt|Ft|Dr)\.|[\p{L}]{1,2}\.|[\p{L}][\p{L}\p{M}'’-]*|\d{5}(?:-\d{4})?)`;
    const rest = message.slice(anchor.index + anchor[0].length);
    const sentence = firstSentenceSegment(rest);
    const prepScan = new RegExp(
      // Seven tokens: a three-word forecast stack ("next
      // Friday morning") before a two-word city, its region,
      // and its country must not truncate the stated region
      // (R39); splitPlacePhrase owns terminators and slots.
      String.raw`\b(?:in|for|at|near|around|to)\s+(${token}(?:[\s,]+${token}){0,6})`,
      "giu",
    );
    let fallback: ExplicitPlace | null = null;
    let match: RegExpExecArray | null;
    while ((match = prepScan.exec(sentence)) !== null) {
      // Advance past only the preposition word, never the whole
      // capture: the next preposition to retry sits INSIDE this
      // capture ("for a run in Grand Haven") and matchAll's
      // end-of-match advance would consume it (R21).
      prepScan.lastIndex = match.index + 1;
      const capture = match[1];
      const stripped = dropPrepositionBeforeRegion(
        stripLeadingSentenceWords(capture),
      );
      if (isSentenceOnlyPhrase(stripped)) continue;
      // Code form is never the scan preposition either
      // (R35): "weather Columbus IN US" matched IN as the
      // preposition and served the bare country as the
      // city. A code-form preposition whose capture is only
      // a country label states no city capture; an all-caps
      // stated place ("WEATHER IN SPRING LAKE MICHIGAN")
      // captures a city and still reads. Code form wins
      // only where it follows the city (R38): when nothing
      // but sentence furniture precedes the code in its
      // sentence, the code introduces the location and the
      // stated country reads ("WEATHER IN JAPAN", "weather
      // like IN JAPAN") instead of falling back to a saved
      // or previous place.
      const prepWord = match[0]
        .slice(0, match[0].length - capture.length)
        .trim();
      if (
        isCodeFormPlaceCode(prepWord) &&
        // R91: trailing filler after the country label
        // never resurrects the code as a preposition
        // ("Weather Columbus, IN US as well" states
        // Columbus, Indiana, US at the adjacent door,
        // never city "US").
        countryNameFor(stripTrailingPlaceFurniture(stripped)) !==
          null &&
        knownRegionPhrase(stripTrailingPlaceFurniture(stripped)) ===
          null &&
        sentence
          .slice(0, match.index)
          .split(/[^\p{L}\p{M}'’-]+/u)
          .filter(Boolean)
          .some(
            (t) =>
              !isSentenceWord(t) &&
              !/^(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella|is|it|the|a|an|gonna|going|to|be|hot|cold|windy|humid|how|what|whats|now|right|please|thanks|thank|you)$/i.test(
                t,
              ),
          )
      ) {
        continue;
      }
      // R95: an in/at-anchored capture states its place
      // explicitly, so a predicate-named town behind
      // the preposition reads at the gate ("weather in
      // Nice"); other doors propose without the flag
      // and bare predicate furniture still rejects.
      const place = validateAssertedPlace(splitPlacePhrase(stripped), {
        explicitPlacePreposition: /^(?:in|at)$/i.test(prepWord),
      });
      // A sentence-word city with no stated region/country is
      // furniture ("noon"); with one, it is a genuine name
      // ("Home Pennsylvania") and stands as fallback. A
      // request phrase wearing a region ("Build a website"
      // + Michigan) states no place at this door either
      // (R36).
      // R94: the single validation gate asserts; the
      // scan only proposes. A predicate city ("be
      // nice"), a preposition stack inside the city, a
      // request phrase, or sentence words with no
      // region/country never assert here or anywhere.
      if (!place) {
        continue;
      }
      // R78: a purpose/locality capture is never the
      // place ("Grand Haven weather for work" states
      // Grand Haven, never city "work"; "…weather near
      // the lake" states Grand Haven, never "the lake").
      // The scan skips it and the stated place before
      // the keyword reads place-first; with no stated
      // place ("weather for work") the turn falls
      // through honestly to saved location or the ask.
      if (
        /^(?:for|near|by)$/i.test(prepWord) &&
        isPurposeCapture(capture.split(/[\s,]+/).filter(Boolean), place)
      ) {
        continue;
      }
      // R88: a "for" capture that is exactly a date or
      // holiday phrase is the date the ask is for,
      // never the place ("weather in London for
      // Valentine's Day" states London; the retry at
      // "for" must not demote it to the holiday). A
      // holiday carrying its region is a name and is
      // not exact ("for Christmas Florida" reads).
      // R90: that region may be a code or follow its
      // own preposition ("Weather for Christmas FL" /
      // "for Christmas in Florida" state Christmas,
      // Florida) — the date skip fires only when the
      // capture states no region/country at all.
      if (
        /^for$/i.test(prepWord) &&
        startsWithDatePhrase(
          sentence.slice(match.index).replace(/^\S+\s+/, ""),
        )
      ) {
        if (!place.region && !place.country) continue;
        // A date-led "for" capture never demotes a
        // place already stated ("weather in London
        // for Christmas Florida" / "Grand Haven
        // weather for Christmas in Florida" keep
        // their stated place, L6); it reads only as
        // the ask's own stated place. The leading
        // place returns whole, so the retry at its
        // region preposition ("in Florida") cannot
        // demote it to the bare region either.
        if (fallback) continue;
        // R94: a date-led capture that carries a later
        // stated place behind its own preposition
        // ("for Christmas Day over in London, England")
        // is the date plus that place, never a holiday
        // town wearing the place's region. Skip it; the
        // scan retry at "in London" reads the stated
        // place clean. A remainder that is only a
        // region/country label ("for Christmas in
        // Florida") is the genuine holiday town (R90).
        const captureTokens = capture
          .split(/[\s,]+/)
          .filter(Boolean);
        const innerPrep = captureTokens.findIndex(
          (t, i) =>
            i >= 1 &&
            /^(?:in|over|at|near|around)$/i.test(t) &&
            !isCodeFormPlaceCode(t),
        );
        if (innerPrep >= 0) {
          const remainder = captureTokens
            .slice(innerPrep + 1)
            .join(" ");
          const remainderPlace = splitPlacePhrase(remainder);
          if (
            remainderPlace &&
            (remainderPlace.region || remainderPlace.country) &&
            knownRegionPhrase(remainderPlace.city) === null &&
            countryNameFor(remainderPlace.city) === null
          ) {
            continue;
          }
        }
        const leading = extractLeadingPlace(message);
        if (leading) return leading;
      }
      // "umbrella to Spring Lake Michigan" states its
      // place (R46); "weather to wear" states none — a
      // "to" capture reads only with a stated region/
      // country or a capitalized city word.
      const prepLower = prepWord.toLowerCase();
      if (
        prepLower === "to" &&
        !place.region &&
        !place.country &&
        !/^\p{Lu}/u.test(place.city)
      ) {
        continue;
      }
      const captureWords = capture.split(/[\s,]+/).filter(Boolean);
      const firstWord = captureWords[0] ?? "";
      const secondWord = captureWords[1] ?? "";
      // A capture whose second word is a preposition is never
      // the clean capture (R31): "Christmas in Spring Lake"
      // is forecast furniture before a stated place, and the
      // clean capture after the preposition wins; the whole
      // phrase survives as fallback for genuine names shaped
      // that way ("Lake in the Hills"). A code-form second
      // word is a code, not a preposition ("Vienna AT …").
      const clean =
        !isSentenceWord(firstWord) &&
        // A leading code is a label, not the city (R29):
        // "weather in AT Vienna" retries past AT and states
        // Vienna; a lone code survives as fallback ("weather
        // in HI").
        !isCodeFormPlaceCode(firstWord) &&
        !/^(?:the|a|an)$/i.test(firstWord) &&
        !(
          /^(?:in|for|at|near|around)$/i.test(secondWord) &&
          !isCodeFormPlaceCode(secondWord)
        );
      // A stated city-plus-region is never demoted below its
      // own region (R32): the bare region capture after it
      // ("…in Washington") loses to the full stated place.
      if (clean) {
        return fallback && bareCaptureIsOwnRegion(fallback, place)
          ? fallback
          : place;
      }
      fallback ??= place;
    }
    if (fallback) return fallback;
    // R65: a place stated first outranks keyword-adjacent
    // furniture ("Spring Lake Michigan, is the weather
    // nice?" states Spring Lake, never city "nice" —
    // R19/L6). Only when no leading place reads does the
    // keyword-adjacent place (R46) state its place:
    // "Weather Spring Lake Michigan", "Weather tomorrow
    // Spring Lake Michigan", "Weather report Spring
    // Lake Michigan" carry no preposition for the scan
    // to anchor on.
    const leading = extractLeadingPlace(message);
    if (leading) return leading;
    const adjacent = extractKeywordAdjacentPlace(sentence);
    if (adjacent) return adjacent;
  }

  return extractLeadingPlace(message);
}

/**
 * Keyword-adjacent place (R46): the place stated directly
 * after the weather keyword, or after forecast/suffix
 * furniture following it, with no preposition for the scan
 * to anchor on. Conservative: the remainder must parse as
 * a place with no sentence furniture in it; a forecast
 * token strips only when the remainder still states a
 * real place ("Weather Friday Spring Lake Michigan"
 * strips Friday; "Weather Friday Harbor Washington"
 * keeps the genuine day-name city).
 */
function extractKeywordAdjacentPlace(
  sentenceAfterAnchor: string,
): ExplicitPlace | null {
  let rest = stripTrailingPlaceFurniture(sentenceAfterAnchor)
    .replace(/^[,;:\s]+/, "")
    .trim();
  // R62: a polite-only remainder states no adjacent
  // place ("Spring Lake Michigan weather thank you very
  // much" reads place-first; adjacency must not invent
  // a city from the polite words).
  if (!rest || isFillerSentence(rest) || isSentenceOnlyPhrase(rest)) {
    return null;
  }
  // R58: "bend" is not in this set — Bend is a genuine
  // lone city carrying its region ("wind speed Bend
  // Oregon" states Bend, Oregon), unlike the pure
  // generic suffixes below that need their modifier
  // ("Level Plains", "Friday Harbor").
  const genericLone = new Set([
    "city", "town", "village", "county", "beach",
    "falls", "springs", "harbor", "harbour", "river",
    "point", "grove", "rapids", "heights", "valley",
    "creek", "cove", "landing", "crossing", "junction",
    "plains",
  ]);
  for (;;) {
    const leadStripped = stripLeadingSentenceWords(rest).trim();
    // R49/R54/R58: a leading weather-topic phrase never
    // enters the city ("Wind Speed Spring Lake Michigan"
    // states Spring Lake, any casing, exactly like its
    // lowercase form), and it strips whole before a
    // stated city-plus-region even when the city is a
    // short generic-shaped genuine name ("wind speed
    // Bend Oregon" states Bend, Oregon), and before a
    // bare region label or lone city when the suffix is
    // a topic word ("Weather report Maine" states
    // Maine). The suffix word is load-bearing only when
    // it is a capitalized region-carried name word
    // heading a genuine name whose remainder is a bare
    // region label or a generic lone city ("Weather
    // Speed Indiana", "Weather Level Plains Alabama")
    // — never a topic word, never a lowercase suffix
    // before a stated place ("wind speed Maine" states
    // Maine). Sentence-word stripping above still runs
    // ("weather outside Detroit Michigan" states
    // Detroit).
    const suffix = leadStripped.match(
      /^(report|conditions|outlook|update|advisory|warning|watch|speed|level|index|forecast|weather|temperature|humidity|umbrella|chance)\s+/i,
    );
    if (suffix) {
      const remainder = leadStripped.slice(suffix[0].length).trim();
      const remainderPlace = splitPlacePhrase(
        dropPrepositionBeforeRegion(remainder),
      );
      const suffixWord = suffix[1];
      const nameWordSuffix =
        /^(?:speed|level|chance)$/i.test(suffixWord) &&
        suffixWord !== suffixWord.toLowerCase();
      const loadBearing =
        !remainderPlace ||
        (nameWordSuffix &&
          ((!remainderPlace.region &&
            !remainderPlace.country &&
            (knownRegionPhrase(remainderPlace.city) !== null ||
              countryNameFor(remainderPlace.city) !== null)) ||
            genericLone.has(remainderPlace.city.toLowerCase())));
      if (loadBearing) {
        rest = leadStripped;
        break;
      }
      rest = remainder;
      continue;
    }
    rest = leadStripped;
    break;
  }
  const forecastFurniture = new Set([
    "monday", "tuesday", "wednesday", "thursday", "friday",
    "saturday", "sunday", "today", "tomorrow", "tonight",
    "next", "this", "week", "weekend", "month", "year",
  ]);
  for (;;) {
    const tokens = rest.split(/[\s,]+/).filter(Boolean);
    if (tokens.length < 2) break;
    const first = tokens[0].toLowerCase().replace(/['’]s$/, "");
    const dayPartFurniture =
      /^(?:morning|afternoon|evening|night)$/.test(first) &&
      tokens[0] === tokens[0].toLowerCase();
    if (!forecastFurniture.has(first) && !dayPartFurniture) break;
    const remainder = rest.replace(/^\S+[\s,]+/, "").trim();
    const remainderPlace = splitPlacePhrase(
      dropPrepositionBeforeRegion(remainder),
    );
    if (
      !remainderPlace ||
      (!remainderPlace.region && !remainderPlace.country) ||
      genericLone.has(remainderPlace.city.toLowerCase())
    ) {
      break;
    }
    rest = remainder;
  }
  const tokens = rest.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 7) return null;
  // Code-form shapes belong to the scan, never adjacency:
  // "weather Columbus IN US" states no capture (R35/R38
  // preserved control), adjacency must not resurrect it.
  // R76: a code in its comma slot is the stated region,
  // not a code-form shape ("Weather Grand Haven, MI"
  // reads exactly like its lowercase and in forms,
  // R25/R35/R46 door parity; "Weather Columbus, IN US"
  // keeps both slots, R68). A code before the first
  // comma, or with no comma at all, still rejects here.
  const firstSegmentTokenCount = (rest.split(",")[0] ?? "")
    .split(/[\s,]+/)
    .filter(Boolean).length;
  const hasCommaSlotCode = tokens.some(
    (t, i) => i >= firstSegmentTokenCount && isCodeFormPlaceCode(t),
  );
  if (
    tokens.some(
      (t, i) => i < firstSegmentTokenCount && isCodeFormPlaceCode(t),
    )
  ) {
    return null;
  }
  // Clock digits are furniture, never a city ("weather
  // report at 5pm" must not read 5pm); ZIPs keep reading.
  if (tokens.some((t) => /\d/.test(t) && !/^\d{5}(?:-\d{4})?$/.test(t))) {
    return null;
  }
  if (isSentenceOnlyPhrase(rest)) return null;
  const place = splitPlacePhrase(dropPrepositionBeforeRegion(rest));
  if (
    !place ||
    isRequestPhrasePlace(place) ||
    (isSentenceOnlyPhrase(place.city) && !place.region && !place.country)
  ) {
    return null;
  }
  // R78: a purpose/locality remainder states no
  // adjacent place ("weather for work" / "weather near
  // the lake" invent no city from the purpose words;
  // carrying its region the word is a name and reads).
  if (isPurposeCapture(tokens, place)) return null;
  // R76: a comma-slot code reads only as the region or
  // country it asserts; a code the splitter cannot place
  // states no adjacent place rather than a corrupt one.
  if (hasCommaSlotCode && !place.region && !place.country) {
    return null;
  }
  // R65: a predicate-only remainder is question
  // furniture, never a city ("is the weather nice?",
  // "wind chill", "is rain expected" state no place).
  // Carrying a stated region/country the word is a
  // genuine name and reads ("Weather Nice France").
  // R94: predicate vocabulary is single-sourced in
  // place-region (PREDICATE_WORDS) and enforced by the
  // validation gate on return below.
  if (
    !place.region &&
    !place.country &&
    tokens.every((t) => PREDICATE_WORDS.has(t.toLowerCase()))
  ) {
    return null;
  }
  const offending = tokens.filter(
    (t, i) =>
      (LEADING_SENTENCE_WORDS.has(t.toLowerCase()) &&
        !isCodeFormPlaceCode(t) &&
        // R48: "may" inside a name carrying its region is
        // the name ("Cape May New Jersey").
        !(t.toLowerCase() === "may" && (place.region || place.country)) &&
        // R87: a name-final "well" before its stated
        // region is the name ("Weather Jacobs Well,
        // Queensland"), never discourse filler; a
        // trailing well after the region still rejects.
        !(
          t.toLowerCase() === "well" &&
          i > 0 &&
          i < tokens.length - 1 &&
          (place.region || place.country)
        )) ||
      // R82/R55: a "the" inside a by-the-sea/ocean name
      // form, or inside a name carrying its stated
      // region ("Weather Carmel by the Sea,
      // California", "Weather Lake in the Hills,
      // Illinois"), is the name, never furniture; a
      // "the" ending the city still rejects.
      (t.toLowerCase() === "the" &&
        i > 0 &&
        !/\bby the (?:sea|ocean)\b/i.test(place.city) &&
        !(
          (place.region || place.country) &&
          /\bthe\b/i.test(place.city) &&
          !/\bthe$/i.test(place.city.trim())
        )),
  );
  if (
    offending.length > 0 &&
    !(offending.length === 1 &&
      tokens[0].toLowerCase() === offending[0].toLowerCase() &&
      verbLedNameReads(place))
  ) {
    return null;
  }
  return validateAssertedPlace(place);
}

/** Words that make a leading phrase a sentence, not a place (R19/R20). */
const LEADING_SENTENCE_WORDS = new Set([
  "what", "what's", "what’s", "whats", "why", "how", "how's", "how’s",
  "hows", "when", "where", "who",
  "can", "could", "any", "gonna",
  // R26 filler/greeting words are sentence furniture in a
  // leading phrase, never the city ("Thanks, Grand Haven"
  // strips to Grand Haven before this check; a lone filler
  // phrase rejects here and in isSentenceOnlyPhrase).
  "thanks", "thank", "hello", "hi", "please", "wonder", "wondering",
  "sorry", "everyone", "everybody",
  "please", "tell", "show", "build", "make", "change", "read",
  "is", "are", "it", "this", "that", "today", "tomorrow", "tonight",
  // R73 contraction/pronoun lead-ins are sentence
  // furniture in a leading phrase ("It's supposed to
  // rain?", "It'll rain", "That's going to snow" state
  // no place; saved/history location answers instead).
  "it's", "it’s", "that's", "that’s", "there's", "there’s",
  "it'll", "it’ll",
  // Tail keywords themselves are furniture in a leading
  // phrase ("noon weather forecast" states no place);
  // rain/snow/wind stay out — genuine names start with
  // them ("Snow Hill", "Wind Gap").
  "weather", "forecast", "temperature", "humidity", "umbrella",
  // R20 full class: "local weather", "well what's the
  // weather" state no place. Conditional time/deictic words
  // (morning, noon, here, home, me) stay out — genuine names
  // start with them and door parity (R25) reads "Home
  // Pennsylvania" place-first exactly as the extract door
  // does; a lone such word is still rejected as
  // sentence-only below.
  "local", "hourly", "current", "daily",
  "well", "hey", "so", "okay", "ok", "alright", "all", "right",
  // R89 discourse filler, single-sourced with the
  // other doors ("Actually Grand Haven weather"
  // states Grand Haven, never the filler as city).
  ...DISCOURSE_FILLER_WORDS,
  // R43 placeless question/imperative furniture: modal,
  // pronoun, determiner, and umbrella-verb words in a
  // leading phrase make it a sentence, never a city
  // ("Should I bring an umbrella" invented a city).
  // "will" is here too; a genuine Will-led name carrying
  // its region reads through verbLedNameReads (R34).
  "should", "will", "would", "shall", "may", "might",
  "supposed",
  "must", "do", "does", "did", "are", "was", "were", "am",
  "i", "you", "we", "they", "he", "she", "me", "us", "him",
  "her", "them", "bring", "pack", "need", "needs", "wear",
  "grab", "coming", "needed", "later", "an", "a",
]);

/**
 * True when a parsed place is a verb/question-led genuine
 * name (R34): the leading word heads the city, a region or
 * country is stated, and the rest of the city is name words
 * only — "Tell City Indiana" and "Why Arizona" read, "show
 * me Grand Haven Michigan" (sentence word inside the city)
 * and region-less "tell me" do not. A request phrase
 * wearing a region ("Build a website" + Michigan, "Show
 * the" + Indiana) is never a name (R36).
 */
function verbLedNameReads(place: ExplicitPlace): boolean {
  if (!place.region && !place.country) return false;
  if (isRequestPhrasePlace(place)) return false;
  const cityTokens = place.city.split(/[\s,]+/).filter(Boolean);
  // Season-led genuine names carrying their region read
  // like verb-led ones (R34): "Spring Texas weather",
  // "Fall River Massachusetts weather". Seasons stay out
  // of NAME_LEADING_WORDS so "49456 Spring Lake Michigan"
  // never trips the bare-answer deferral gate.
  if (
    !NAME_LEADING_WORDS.has(cityTokens[0]?.toLowerCase() ?? "") &&
    !/^(?:spring|summer|fall|autumn|winter)$/i.test(cityTokens[0] ?? "")
  ) {
    return false;
  }
  return cityTokens
    .slice(1)
    .every(
      (t) =>
        !isSentenceWord(t) && !LEADING_SENTENCE_WORDS.has(t.toLowerCase()),
    );
}

/**
 * Find the place-first weather tail (R24): the same
 * vocabulary the main extractor anchors on — weather,
 * temperature, forecast, rain, snow, wind, humidity,
 * umbrella, how hot/cold, is-it forms — cut at the FIRST
 * tail keyword, never the last ("Spring Lake Michigan
 * weather forecast" states Spring Lake, not city "Spring
 * Lake Michigan weather"). Interrogative tails match by
 * prefix ("what's the weather around noon" still tails at
 * "what's"); bare keyword tails must run to the end of the
 * message with only weather suffixes, so "Grand Haven
 * weather is nice" states no weather place. A keyword that
 * is part of a city name ("Snow Hill Maryland weather")
 * fails the bare-tail grammar and the scan moves on.
 */
function findWeatherTails(message: string): number[] {
  // Spoken forms are tail vocabulary too (R27): apostrophe-
  // less "whats"/"hows" (and curly-apostrophe transcription)
  // tail exactly like "what's"/"how's", so "Boston whats the
  // weather like" states Boston, never city "Boston whats
  // the". "gonna rain/snow" is the spoken is-it form.
  // R44 tail parity with intent: modifier-plus-keyword
  // ("current temperature", "local weather", "hourly
  // forecast") and keyword-plus-suffix ("weather report",
  // "wind speed") tails start at the modifier/keyword, so
  // the place stated first is never swallowed by the tail
  // or rejected for carrying it. Adjective tails the
  // intent detector fires on ("rainy", "snowy", "windy")
  // tail like their nouns.
  const candidate =
    /\b(?:what(?:['’]s|s| is)|how(?:['’]s|s| is)|what should i wear|(?:should|will|do) i (?:bring|pack|grab|need|take|carry) an umbrella|is the weather|will the weather be|what are the chances of (?:rain|snow)|chances of (?:rain|snow)|is (?:rain|snow) (?:expected|likely)|is it|will it|gonna|(?:going|about|expected|supposed) to (?:rain|snow)|how hot|how cold|how windy|how humid|any (?:chance|likelihood|probability|risk) of (?:rain|snow|storm|thunderstorm)|any (?:rain|snow)|(?:current|local|hourly|daily)\s+(?:weather|temperature|forecast|conditions)|(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella)\s+(?:report|conditions|outlook|update|advisory|warning|watch|speed|level|index)|(?:\d+\s*%\s*|\d+\s+(?:percent\s+)?|percent\s+)?(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow|storm|thunderstorm)|(?:\d+\s*%\s*)?(?:rain|snow)\s+chance|looking like|weather|temperature|forecast|rain|snow|wind|humidity|umbrella|rainy|snowy|windy)\b/giu;
  // R61: interrogative adjective tails are tail forms
  // exactly like the rain forms ("is it windy/humid",
  // "will it be windy", "is it going to be windy" after
  // a stated place read the place, comma form included).
  // R65: predicate tails are tail forms the same way
  // ("is the weather nice?", "wind chill", "is rain
  // expected", "weather outside" after a stated place
  // read the place, never the predicate as a city).
  // R71: a what's/how's-the tail covers every topic the
  // intent detector fires on (humidity, wind, rain, snow,
  // chance of rain, wind speed), exactly like "what's
  // the weather"; a going/about/expected/supposed-to
  // rain/snow tail is the same statement.
  // R75: the is-it/will-it form of that tail reads the
  // stated place the same way ("Spring Lake Michigan is
  // it supposed to rain", "…is it expected to snow",
  // "…is it about to rain", comma form included) —
  // never null, never a region corrupted by the tail.
  const interrogative =
    /^(?:(?:what(?:['’]s|s| is)|how(?:['’]s|s| is))\s+(?:the\s+)?(?:weather|temperature|forecast|humidity|wind|rain|snow|umbrella|(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow)|(?:rain|snow)\s+chance|(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella)\s+(?:report|conditions|outlook|update|advisory|warning|watch|speed|level|index))|is the weather(?:\s+(?:nice|good|bad|pleasant|unpleasant|terrible|awful|great|fine|okay|ok|outside|out|sunny|cloudy|foggy))?|will the weather be(?:\s+(?:nice|good|bad|pleasant|unpleasant|terrible|awful|great|fine|okay|ok|outside|out|sunny|cloudy|foggy))?|what are the chances of\s+(?:rain|snow)|chances of\s+(?:rain|snow)|is\s+(?:rain|snow)\s+(?:expected|likely)|what should i wear|(?:should|will|do) i (?:bring|pack|grab|need|take|carry) an umbrella|any\s+(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow|storm|thunderstorm)|any\s+(?:rain|snow)|(?:rain|snow)\s+coming|(?:is it|will it)(?:\s+(?:going|about|expected|supposed)\s+to)?(?:\s+be)?\s+(?:rain|snow|raining|snowing|rainy|snowy|hot|cold|windy|humid)|(?:is it\s+)?gonna\s+(?:rain|snow)|(?:going|about|expected|supposed)\s+to\s+(?:rain|snow)|how(?:['’]s|s| is)(?:\s+it)?\s+going to\s+(?:rain|snow)|how\s+(?:hot|cold|windy|humid)(?:\s+is it)?)\b/iu;
  // Polite suffixes end a bare tail with or without their
  // comma (R27): "weather, please" and "weather, thanks"
  // read like "weather please". Time phrases are tail forms
  // with or without their preposition (R33): "weather for
  // tomorrow", "weather on Friday", "weather this weekend",
  // "weather for the weekend" end the tail exactly like
  // "weather tomorrow" and "weather this week".
  const dayName = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)`;
  const dayPart = String.raw`(?:morning|afternoon|evening|night)`;
  // Day-part endings are tail forms too (R40): "weather
  // Friday morning", "weather on Monday morning", "weather
  // this Friday morning", "weather later today" end the
  // tail like the plain day forms.
  // R90: a holiday suffix may carry its region label
  // ("Grand Haven weather for Christmas Florida" /
  // "for Christmas in Florida" tail whole, so the
  // place stated first reads).
  // R92/R93: forecast-time phrases are tail forms
  // whole ("weather for/over the next few days",
  // "weather this coming weekend", "weather into
  // next week", "weather after today" end the tail
  // exactly like "weather tomorrow", so the place
  // stated first reads, R19).
  const timePhrase = String.raw`(?:(?:today|tomorrow|tonight)(?: ${dayPart})?|later (?:today|tonight)|(?:the )?(?:next|coming|following) (?:few )?(?:days|weeks|months|week|weekend)|this coming (?:weekend|week)|coming (?:weekend|week)|few (?:days|weeks|months)|this (?:week|weekend|${dayPart}|${dayName}(?: ${dayPart})?)|next (?:week|weekend|month|${dayName}(?: ${dayPart})?)|the weekend|${dayName}(?: ${dayPart})?)`;
  const bareTail = new RegExp(
    String.raw`^(?:(?:current|local|hourly|daily)\s+(?:weather|temperature|forecast|conditions)|(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella)(?:\s+(?:report|conditions|outlook|update|advisory|warning|watch|speed|level|index))?|(?:\d+\s*%\s*|\d+\s+(?:percent\s+)?|percent\s+)?(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow|storm|thunderstorm)|(?:\d+\s*%\s*)?(?:rain|snow)\s+chance|looking like|rainy|snowy|windy)(?:[\s,;]+(?:forecast|weather|temperature|report|conditions|outlook|update|advisory|warning|watch|speed|level|index|like|looking like|supposed to be like|nice|good|bad|pleasant|unpleasant|terrible|awful|great|fine|okay|ok|chill|expected|likely|outside|out|sunny|cloudy|foggy|(?:for|on|over|into|after)\s+${timePhrase}|in\s+(?:a\s+)?few\s+(?:days|weeks|months)|(?:for|near|by)\s+(?:a|an|the)\s+[\p{L}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*)?|for\s+(?:work|school|driving|exercise|fishing|golf|dinner|lunch|breakfast|brunch|church|vacation|holiday|shopping|errands|running|jogging|walking|hiking|biking|swimming|camping|practice|rehearsal|class|classes|appointment|meeting|party|wedding|funeral|graduation|concert|festival|commute)(?:\s+(?:service|services|tournament|game|games|trip|event|events|reception|ceremony|parade|picnic|outing|tomorrow|today|tonight|yesterday|morning|afternoon|evening|night|weekend|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday))?|(?:on|for)\s+(?:the\s+)?(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}(?:st|nd|rd|th)(?:\s+of\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)(?:,?\s+\d{4})?)?|\d{4}-\d{2}-\d{2}|(?:christmas|thanksgiving|halloween|easter|hanukkah|kwanzaa|diwali|ramadan)(?:\s+(?:day|eve))?|new year['’]?s(?: day| eve)?|valentine['’]?s day|independence day|memorial day|labor day|mother['’]?s day|father['’]?s day|weekend|week|holiday)(?:\s+(?:in\s+)?(?:[A-Z]{2}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?))?|in the (?:morning|afternoon|evening)|${timePhrase}|around noon|around midnight|at noon|at midnight|(?:at|around) \d{1,2}(?::\d{2})?\s*(?:am|pm)?|right now|now|please|thanks(?:\s+(?:a lot|so much|very much))?|thank you(?:\s+(?:very much|so much))?|anyway|though|as well|also|too|actually))*(?:\s*[,;]?\s*(?:(?:is it|will it)(?:\s+(?:going|about|expected|supposed)\s+to)?(?:\s+be)?\s+(?:rain|snow|raining|snowing|rainy|snowy|hot|cold|windy|humid)|how\s+(?:hot|cold|windy|humid)(?:\s+is it)?|(?:what(?:['’]s|s| is)|how(?:['’]s|s| is))\s+(?:the\s+)?(?:weather|temperature|forecast|humidity|wind|rain|snow|umbrella|(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow)|(?:rain|snow)\s+chance|(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella)\s+(?:report|conditions|outlook|update|advisory|warning|watch|speed|level|index))|(?:going|about|expected|supposed)\s+to\s+(?:rain|snow))\b.*)?\s*[?.!]*\s*$`,
    "iu",
  );
  const tails: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = candidate.exec(message)) !== null) {
    const rest = message.slice(match.index);
    if (interrogative.test(rest) || bareTail.test(rest)) {
      tails.push(match.index);
    }
  }
  return tails;
}

/**
 * A place stated before the weather question is the stated
 * place (R19): "Spring Lake Michigan what's the weather like"
 * (Larry's live retest, 2026-12-23) extracted nothing, so the
 * turn fell back to history and inherited the prior turn's bad
 * capture. Conservative: the leading phrase is at most five
 * place-shaped tokens with no sentence words in it, and the
 * tail is a weather question or a bare weather tail (R24).
 * Sentence boundaries bound both sides (R23): the reading
 * starts after the last boundary before the tail, so an
 * earlier sentence ("Good morning. Spring Lake Michigan.
 * What's the weather like") never enters the city. Comma
 * structure survives validation intact (R25), so a lowercase
 * code keeps its comma slot ("Springfield, il, what's the
 * weather?").
 */
function extractLeadingPlace(message: string): ExplicitPlace | null {
  // Tails are tried in order, first keyword first (R24). A
  // tail whose leading segment states no place never blocks
  // a later place-first statement ("What's the weather
  // like. Spring Lake Michigan weather"); furniture leading
  // phrases reject at every tail, so "what's the weather
  // forecast" and "noon weather forecast" state no place.
  for (const tailIndex of findWeatherTails(message)) {
    if (tailIndex === 0) continue;
    const place = leadingPlaceBeforeTail(message, tailIndex);
    if (place) return place;
  }
  return null;
}

function leadingPlaceBeforeTail(
  message: string,
  tailIndex: number,
): ExplicitPlace | null {
  const segment = stripTrailingPlaceFurniture(
    lastSentenceSegment(message.slice(0, tailIndex))
      .replace(/[,;:.\!?—–\-\s]+$/, "")
      .trim(),
  );
  const leading = stripLeadingSentenceWords(segment).replace(
    /[,;:.\!?—–\-\s]+$/,
    "",
  );
  const tokens = leading
    .split(/[\s,]+/)
    .map((t) =>
      // Abbreviation/initialism periods are not name letters
      // ("St." → "St", "D.C." → "DC" for validation).
      /^(?:\p{L}\.)+\p{L}?$/u.test(t)
        ? t.replace(/\./g, "")
        : t.replace(/[.\!?—–]+$/, ""),
    )
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return null;
  // A leading phrase made only of sentence words ("local",
  // "all right", "morning") states no place (R20): the strip
  // leaves such a phrase unchanged by design, so reject it
  // here and fall through to saved location or the city ask.
  if (isSentenceOnlyPhrase(tokens.join(" "))) return null;
  // Code form wins at the greeting check too (R29): a
  // trailing HI/OK/IT is the stated code, never the greeting
  // or pronoun it lowercases to ("Honolulu HI weather",
  // "Tulsa OK weather", "Rome IT weather"). A lowercase code
  // reads as a code in its comma slot (R25): "Honolulu, hi,
  // what's the weather?" — tokens after the first comma
  // segment sit in that slot.
  const firstSegmentTokens = (leading.split(",")[0] ?? "")
    .split(/\s+/)
    .filter(Boolean).length;
  if (!tokens.every((t) => /^[\p{L}][\p{L}\p{M}'’-]*$/u.test(t) || /^\d{5}(?:-\d{4})?$/.test(t))) {
    return null;
  }
  // Pass the segment itself, commas intact (R25): joining
  // validation tokens with spaces destroyed the comma slot
  // a lowercase code needs ("Springfield, il").
  const place = splitPlacePhrase(dropPrepositionBeforeRegion(leading));
  if (
    !place ||
    (isSentenceOnlyPhrase(place.city) && !place.region && !place.country)
  ) {
    return null;
  }
  const offending = tokens
    .map((t, i) => ({ t, i }))
    .filter(
      ({ t, i }) =>
        (LEADING_SENTENCE_WORDS.has(t.toLowerCase()) &&
          !isCodeFormPlaceCode(t) &&
          !(t.toLowerCase() === "may" && (place.region || place.country)) &&
          // R87: name-final "well" before its stated
          // region reads place-first exactly as at the
          // extract door ("Jacobs Well, Queensland
          // weather"); trailing well still rejects.
          !(
            t.toLowerCase() === "well" &&
            i > 0 &&
            i < tokens.length - 1 &&
            (place.region || place.country)
          ) &&
          !(i >= firstSegmentTokens && isKnownPlaceCode(t.toLowerCase()))) ||
        // R45: "the" heads a genuine name only at the
        // start ("The Dalles Oregon"); inside the phrase
        // it is sentence furniture — except inside a
        // by-the-sea/ocean name form or a name carrying
        // its stated region (R82/R55: "Carmel by the
        // Sea, California weather", "Lake in the Hills
        // Illinois weather" read whole).
        (t.toLowerCase() === "the" &&
          i > 0 &&
          !/\bby the (?:sea|ocean)\b/i.test(place.city) &&
          !(
            (place.region || place.country) &&
            /\bthe\b/i.test(place.city) &&
            !/\bthe$/i.test(place.city.trim())
          )),
    );
  // A verb/question-led genuine name carrying its region
  // reads here exactly as at the extract door (R34): "Tell
  // City Indiana weather", "Show Low Arizona weather", "Why
  // Arizona weather". Any other sentence word in the leading
  // phrase still rejects it as furniture.
  if (
    offending.length > 0 &&
    !(offending.every(({ i }) => i === 0) && verbLedNameReads(place))
  ) {
    return null;
  }
  return validateAssertedPlace(place);
}

/**
 * Extracts an explicit city name from a weather-related message.
 * Kept for existing callers; new code should use
 * extractExplicitPlace so a stated region is never dropped.
 */
export function extractExplicitLocation(message: string): string | null {
  return extractExplicitPlace(message)?.city ?? null;
}

/** Replies that are never a place answer, however short. */
const NON_PLACE_ANSWERS = new Set([
  "yes", "no", "ok", "okay", "sure", "thanks", "thank you", "never mind",
  "nevermind", "stop", "cancel", "what", "why", "how", "idk", "dunno",
  "here", "there", "home", "my house", "current location",
]);

/**
 * Generic place words that are never the whole remainder city
 * on their own (R17). "<state> City" is a city name, not city
 * + region (claim 5): a leading label strips only when the
 * remainder is a real place, never when its city reduces to
 * one of these alone ("New York City" must not become city
 * "City"; "Virginia Beach Virginia" must not become city
 * "Beach"; "Malta Bend" must not become a Malta search for
 * "Bend"). Heuristic, not a gazetteer: a real lone-generic
 * city spoken region-first ("Oregon Bend") also reads
 * city-first, and the fuller name goes to the geocoder.
 */
const GENERIC_PLACE_SUFFIXES = new Set([
  "city", "town", "village", "county", "township", "borough",
  "beach", "bend", "falls", "springs", "harbor", "harbour",
  "point", "grove", "rapids", "heights", "valley", "creek",
  "cove", "landing", "crossing", "junction", "worth",
]);

function remainderIsRealPlace(words: string[]): boolean {
  if (words.length === 0) return false;
  if (
    words.length === 1 &&
    GENERIC_PLACE_SUFFIXES.has(words[0].toLowerCase())
  ) {
    return false;
  }
  const place = splitPlacePhrase(words.join(" "));
  if (!place) return false;
  // A generic word is never the whole remainder city (R17):
  // "Beach Virginia" after "Virginia", "City Texas" after
  // "Texas" — the generic word belongs to the city name in
  // front of it, so the phrase reads city-first.
  if (
    !place.city.includes(" ") &&
    GENERIC_PLACE_SUFFIXES.has(place.city.toLowerCase())
  ) {
    return false;
  }
  // A label never eats a label (R14): when the remainder is
  // itself only a region/country label — "BC" after
  // "Victoria", "Indiana" after "Peru", "Missouri" after
  // "Mexico" — the leading word is the city and the label is
  // its trailing region/country, the standard order. A
  // remainder carrying its own region/country context
  // ("Spring Lake Michigan", "Perth WA") is a city reading
  // and strips normally.
  if (
    !place.region &&
    !place.country &&
    (knownRegionPhrase(place.city) !== null ||
      countryNameFor(place.city) !== null)
  ) {
    return false;
  }
  return true;
}

/**
 * Parse a bare place answer to a pending "what city?" ask — the
 * shapes a person actually answers with, including voice
 * transcription order ("Michigan Spring Lake Michigan",
 * "49456 Spring Lake Michigan"). Returns null for anything that is
 * not plainly a place: the caller must not steal a new topic.
 * Acceptance is conservative (claim 3): URLs, links, emails, and
 * domain-shaped text never parse as places — "https://example.com"
 * once became the city "httpsexamplecom" and fired weather instead
 * of web fetch.
 */
export function parsePlaceAnswer(message: string): ExplicitPlace | null {
  const inner = parsePlaceAnswerInner(message);
  if (!inner) return null;
  // R95: the bare door proposes, the gate asserts —
  // same as every other door, no explicit-preposition
  // flag, so a bare predicate ("Nice" alone) and a
  // bare lead-in ("quick question") reject here too.
  const place = validateAssertedPlace(inner);
  if (!place) return null;
  // A verb/question word anywhere in the answer rejects it
  // unless it heads a genuine name carrying its region
  // (R34): "Tell City Indiana" completes the ask, "tell me
  // a joke" and "Grand Haven tell Michigan" do not.
  const deferrable = message
    .toLowerCase()
    .split(/[^\p{L}'’-]+/u)
    .filter((t) => NAME_LEADING_WORDS.has(t));
  if (deferrable.length === 0) return place;
  const cityTokens = place.city.split(/[\s,]+/).filter(Boolean);
  const cityFirst = cityTokens[0] ?? "";
  // R48: "may" inside a name carrying its region is the
  // name wherever it stands ("Cape May, NJ"); imperative
  // verbs inside the city still reject ("Grand Haven
  // tell Michigan").
  const mayInsideName =
    Boolean(place.region || place.country) &&
    deferrable.every(
      (t) =>
        t === "may" &&
        cityTokens.some((c) => c.toLowerCase() === "may"),
    );
  return mayInsideName ||
    (verbLedNameReads(place) &&
      deferrable.every((t) => t === cityFirst.toLowerCase()))
    ? place
    : null;
}

function parsePlaceAnswerInner(message: string): ExplicitPlace | null {
  const raw = message.trim().replace(/[?.!]+$/, "").trim();
  if (!raw || raw.length > 60) return null;
  // A question is a new topic, not an answer.
  if (/\?/.test(message)) return null;
  // Sentence boundaries bound the answer both sides (R23):
  // filler sentences around one place segment ("Thanks.
  // Spring Lake Michigan", "Portland OR. Thanks") never
  // enter the city; more than one non-filler sentence is a
  // new topic, not a bare answer.
  const segments = sentenceSegments(raw).filter(
    (s) => !isFillerSentence(s),
  );
  if (segments.length !== 1) return null;
  // A polite suffix after the stated place ends the answer
  // (R27/R62), comma or not, short or long form — "Spring
  // Lake Michigan, please" and "Grand Haven thanks a lot"
  // complete the ask; they are not a new topic. A leading
  // "please" still rejects below.
  let trimmed = segments[0];
  for (;;) {
    const stripped = trimmed
      .replace(
        /(?:\s*,\s*|\s+)(?:please|thanks(?:\s+(?:a lot|so much|very much))?|thank you(?:\s+(?:very much|so much))?)\s*$/i,
        "",
      )
      .trim();
    if (stripped === trimmed) break;
    trimmed = stripped;
  }
  // R67: a contraction/lead-in statement strips whole
  // before the furniture filters read it ("I'm in
  // Spring Lake Michigan", "I am in …", "we live in
  // …", "my city is …" complete the ask with their
  // stated place; the contraction never enters the
  // city, and "I'm home" leaves only the sentence-only
  // remainder to reject below).
  trimmed = stripLeadingSentenceWords(trimmed);
  // R88: a bare date/holiday answer states no place
  // ("Valentine's Day" completes no city ask; carrying
  // its region the name reads, "Christmas Florida").
  if (isDatePhraseCapture(trimmed)) return null;
  // R69: uncertainty furniture before a stated place
  // belongs to the sentence ("maybe Grand Haven",
  // "not sure, Grand Haven Michigan" state their
  // place); uncertainty alone rejects below.
  trimmed = trimmed
    .replace(
      /^(?:not sure|no idea|no clue|maybe|perhaps|probably)[,;]?\s+(?=\S)/i,
      "",
    )
    .trim();
  // R69: activity furniture before a stated place
  // belongs to the sentence ("at work in Grand Haven",
  // "on vacation in Grand Haven Michigan" state Grand
  // Haven); activity alone rejects below. A remainder
  // that is exactly a region label keeps the name
  // reading ("Work in Michigan" is Work, Michigan).
  const activityPlace = trimmed.match(
    /^(?:work|school|vacation|holiday|the store|the office|the gym|the hospital|visiting (?:family|friends)|with (?:family|friends))\s+(?:in|near|around)\s+(.+)$/i,
  );
  if (
    activityPlace &&
    knownRegionPhrase(activityPlace[1]) === null &&
    countryNameFor(activityPlace[1]) === null
  ) {
    trimmed = activityPlace[1].trim();
  }
  // R59: a request-shaped answer is a new request, never
  // the pending weather/time answer. A request verb leads
  // it ("Find the airport in Michigan", "Search for jobs
  // in Michigan", "Get directions to Grand Haven",
  // "Order pizza in Grand Haven", "Look up restaurants
  // in Michigan"), or a request noun stands before a
  // preposition and place ("directions to Michigan",
  // "hotels in Michigan", "airport in Michigan").
  // Established verb-led names carrying their region are
  // not request verbs and still read (R34); region-first
  // answers ("Florida near Miami") and a stated city
  // before its region preposition ("Grand Haven in
  // Michigan") carry no request vocabulary and read.
  const requestTokens = trimmed
    .toLowerCase()
    .split(/[^\p{L}'’-]+/u)
    .filter(Boolean);
  const REQUEST_VERBS = new Set([
    "find", "search", "get", "call", "order", "book",
    "look", "give", "take", "check", "list", "reserve",
    "buy", "rent", "hire", "schedule",
  ]);
  const REQUEST_NOUNS = new Set([
    "directions", "hotel", "hotels", "restaurant",
    "restaurants", "airport", "airports", "job", "jobs",
    "store", "stores", "shop", "shops", "pizza",
    "flight", "flights", "ticket", "tickets", "plumber",
    "plumbers", "coffee", "food", "gas", "parking",
    "room", "rooms", "rental", "rentals", "apartment",
    "apartments", "houses", "homes", "businesses",
    "places", "website", "site", "app",
  ]);
  if (
    REQUEST_VERBS.has(requestTokens[0] ?? "") ||
    requestTokens.some(
      (t, i) =>
        REQUEST_NOUNS.has(t) &&
        /^(?:in|near|around|at|to|for)$/.test(
          requestTokens[i + 1] ?? "",
        ),
    )
  ) {
    return null;
  }
  // A weather tail after a stated place ends the answer
  // (R43): "Grand Haven Michigan weather" and "Spring
  // Lake Michigan weather report" complete the ask with
  // their place; a tail with no place before it ("Weather
  // report", "Friday morning umbrella") states none and
  // rejects below. Trailing time furniture strips the
  // same way (R42).
  for (;;) {
    const stripped = stripTrailingPlaceFurniture(trimmed)
      .replace(
        /\s+(?:(?:current|local|hourly|daily)\s+)?(?:weather|temperature|forecast|conditions|rain|snow|wind|humidity|umbrella|rainy|snowy|windy)(?:\s+(?:report|conditions|outlook|update|advisory|warning|watch|speed|level|index))?\s*$/i,
        "",
      )
      .replace(/\s+(?:looking like|supposed to be like)\s*$/i, "")
      .trim();
    if (stripped === trimmed) break;
    // Residue after a lone label completes no ask:
    // "Michigan in the morning" never reduces to Michigan
    // (R37 preserved control).
    const candidate = splitPlacePhrase(stripped);
    if (
      candidate &&
      !candidate.region &&
      !candidate.country &&
      (knownRegionPhrase(candidate.city) !== null ||
        countryNameFor(candidate.city) !== null) &&
      /\s(?:in|near|around|at|for|over|on)\s/i.test(trimmed)
    ) {
      break;
    }
    trimmed = stripped;
  }
  if (!trimmed) return null;
  // R48: place structure is read before furniture
  // filters. A code-form trailing region ("Columbus IN",
  // "Toronto ON") or a comma-slot code in any case
  // ("Columbus, in") is the stated region, never the
  // preposition it lowercases to; a modal word inside a
  // name carrying its stated region ("Cape May, NJ",
  // "May Oklahoma") is the name. The candidate parse
  // decides; region-less shapes keep every filter.
  const structured = splitPlacePhrase(
    dropPrepositionBeforeRegion(stripLeadingSentenceWords(trimmed)),
  );
  const carriesRegion = Boolean(
    structured && (structured.region || structured.country),
  );
  const finalToken = trimmed.match(/(?:^|[\s,])([A-Za-z]{2,3})\s*$/)?.[1];
  const commaSlotCode =
    finalToken !== undefined &&
    /,\s*[A-Za-z]{2,3}\s*$/.test(trimmed) &&
    isKnownPlaceCode(finalToken.toLowerCase());
  // R69: a non-place reply rejects whole — uncertainty
  // ("not sure", "no idea"), negation ("not home",
  // "not in Grand Haven"), activity or state ("at
  // work", "I'm busy", "on vacation"), and a generic
  // locality noun with no stated region ("work",
  // "town", "in town") complete no ask and invent no
  // city, with or without a lead-in. A region-carried
  // genuine name keeps its word ("Work Michigan",
  // "Home Pennsylvania"), so the city check fires only
  // without a stated region/country; a non-place
  // region slot ("Grand Haven, not sure") rejects at
  // any door shape.
  const NON_PLACE_REPLY =
    /^(?:not sure|no idea|no clue|unsure|uncertain|maybe|perhaps|possibly|probably not|not(?:\s+\S.*)?|never(?:\s+\S.*)?|at (?:work|school|the store|the office|the gym|the hospital)|the (?:store|office|gym|hospital|school|dumps)|on (?:vacation|holiday|my way)|in town|downtown|uptown|busy|tired|driving|traveling|travelling|visiting(?: family| friends)?|with (?:family|friends)|away|out|lost|fine|good|happy|inside|anywhere|wherever|somewhere(?: else)?|forget it|skip it|doesn't matter|doesnt matter|work|town|school|vacation|holiday|family|friends)$/i;
  if (
    NON_PLACE_REPLY.test(trimmed) ||
    (structured &&
      !carriesRegion &&
      NON_PLACE_REPLY.test(structured.city.trim())) ||
    (structured?.region &&
      NON_PLACE_REPLY.test(structured.region.trim()))
  ) {
    return null;
  }
  // R85: a purpose phrase alone completes no ask in
  // any casing ("Church Service", "Work Tomorrow"),
  // exactly as at the extract door; a purpose-noun
  // town name still reads ("Church Point", R83).
  if (
    structured &&
    isPurposeCapture(
      trimmed.split(/[\s,]+/).filter(Boolean),
      structured,
    )
  ) {
    return null;
  }
  // A bare answer ending in a preposition is residue, not
  // a place ("Michigan in", "Florida near" — R37).
  if (
    /\s(?:in|for|at|near|around|over|on|to)\s*$/i.test(trimmed) &&
    !(finalToken && isCodeFormPlaceCode(finalToken)) &&
    !commaSlotCode
  ) {
    return null;
  }
  // Code form wins (R29): "OK" is Oklahoma and "NO" is
  // Norway, never the non-place answers they lowercase to.
  if (
    !isCodeFormPlaceCode(trimmed) &&
    NON_PLACE_ANSWERS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  // Verb/question words that can head a genuine name (tell,
  // show, why, …) are gated by the wrapper (R34), not here:
  // carrying a region they are the name, without one the
  // wrapper rejects the answer as a new topic.
  if (/\b(what|how|when|where|who|can|could|please)\b/i.test(trimmed)) {
    return null;
  }
  // R43: a bare answer carrying question/imperative or
  // weather-topic vocabulary is a new topic, never a
  // place ("Do I need an umbrella tomorrow", "Weather
  // report" after its tail strip leaves the topic word).
  // Genuine weather-word names keep their words ("Snow
  // Hill Maryland", "Wind Gap Pennsylvania" — rain/snow/
  // wind are not in this set), and "the" heads a genuine
  // name only at the start ("The Dalles Oregon").
  // Comma-slot tokens sit in the region slot (R9/R25): a
  // lowercase code there ("Portland, me") is Maine, never
  // the pronoun it spells (R48).
  const commaSlotTokens = new Set(
    trimmed
      .split(",")
      .slice(1)
      .flatMap((seg) => seg.split(/[^\p{L}'’-]+/u))
      .filter(Boolean)
      .map((t) => t.toLowerCase()),
  );
  if (
    !isCodeFormPlaceCode(trimmed) &&
    (/\b(should|would|shall|might|must|do|does|did|is|are|was|were|am|bring|pack|need|needs|wear|grab|coming|needed|any|gonna|later|weather|forecast|temperature|humidity|umbrella|conditions|report|outlook|advisory|warning|watch|supposed)\b/i.test(
      trimmed,
    ) ||
      // "may" is modal furniture only without a stated
      // region; carrying one it is the name (R48).
      (!carriesRegion && /\bmay\b/i.test(trimmed)) ||
      // Pronoun/determiner furniture, code form and
      // comma-slot codes exempt: "Columbus IN US", bare
      // "ME", and "Portland, me" are codes, never the
      // pronouns they lowercase to (R29/R48).
      trimmed
        .split(/[^\p{L}'’-]+/u)
        .filter(Boolean)
        .some(
          (t) =>
            /^(?:i|you|we|they|he|she|me|us|him|her|them|an|a)$/i.test(
              t,
            ) &&
            !isCodeFormPlaceCode(t) &&
            !(
              commaSlotTokens.has(t.toLowerCase()) &&
              isKnownPlaceCode(t.toLowerCase())
            ),
        ) ||
      // R55: a "the" inside a name carrying its stated
      // region is the name ("Lake in the Hills,
      // Illinois"), never sentence furniture; without a
      // region, or ending the city, it still rejects.
      (/\bthe\b/i.test(trimmed) &&
        !/^the\s/i.test(trimmed) &&
        // R82: a by-the-sea/ocean name form reads at
        // the bare door with or without its region
        // ("carmel by the sea" completes the ask).
        !(
          structured !== null &&
          /\bby the (?:sea|ocean)\b/i.test(structured.city)
        ) &&
        !(
          carriesRegion &&
          structured !== null &&
          /\bthe\b/i.test(structured.city) &&
          !/\bthe$/i.test(structured.city.trim())
        )))
  ) {
    return null;
  }
  // Links and addresses are never places: a scheme, a path slash,
  // an email @, or a domain-shaped token (word.word) rejects the
  // whole answer — a fresh fetch/search intent owns it instead.
  if (
    /https?:\/\//i.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("@") ||
    /\bwww\./i.test(trimmed) ||
    /[A-Za-z0-9]\.[A-Za-z]{2,}\b/.test(trimmed)
  ) {
    return null;
  }

  // A bare answer never begins with a sentence word (R18):
  // "in Spring Lake Michigan" and "over in Grand Haven" are
  // answers with their prepositions still on. Strip the stack
  // before comma structure is read, so "in Spring Lake,
  // Michigan" keeps its slots.
  const answer = dropPrepositionBeforeRegion(
    stripLeadingSentenceWords(trimmed),
  );
  // An answer that is nothing but sentence words once its
  // stack is read ("at home", "around here", "local") states
  // no place (R20) — it must not complete the pending ask
  // with a city named home/here/local.
  if (isSentenceOnlyPhrase(answer)) return null;

  if (answer.split(/[\s,]+/).filter(Boolean).length > 6) return null;
  // Comma structure wins (R12): explicit comma slots are
  // city/region/country (R9) and the first slot is the city —
  // "Victoria, BC", "Peru, Indiana", "Mexico, Missouri" must
  // never flatten into words for the leading-label strip to
  // eat. Leading stripping below is comma-free spoken order
  // only ("Michigan Spring Lake Michigan").
  if (answer.includes(",")) return splitPlacePhrase(answer);

  const zip = answer.match(/\b(\d{5})(?:-\d{4})?\b/);
  const words = answer
    .replace(/\b\d{5}(?:-\d{4})?\b/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 6) return null;

  // Strip a leading region name ("Michigan Spring Lake …",
  // "Ontario Windsor", "Western Australia Perth") — spoken
  // answers often name the region first, then repeat it. Only
  // when the remainder is a real place (round-1 claim 5): "New
  // York City" keeps its name whole, with no region asserted —
  // the phrase states none, and asserting one would misdirect
  // "Michigan City" (Indiana) to Michigan. And only when the
  // strip earns its place against the city-first reading
  // (R16): when a recognized trailing region/country already
  // accounts for every word, an inconsistent leading word
  // belongs to the city name ("Malta Bend Missouri", "FT
  // Worth Texas"). A bare region answer ("Michigan") is
  // handled by splitPlacePhrase below as city=Michigan, which
  // the geocoder resolves.
  let region: string | null = null;
  let country: string | null = null;
  // A leading country name strips the same way ("Canada
  // Toronto", "Australia Perth WA") and then governs how the
  // remaining region reads.
  for (const len of [2, 1]) {
    if (words.length <= len) continue;
    const phrase = words.slice(0, len).join(" ");
    // R50: a leading sub-country name is the region
    // ("Wales Newport" states Newport, Wales), never
    // country context alone; the region strip below
    // reads it.
    const stated = subcountryRegionFor(phrase)
      ? null
      : countryNameFor(phrase);
    if (
      stated &&
      remainderIsRealPlace(words.slice(len)) &&
      leadingStripEarnsPlace(words, {
        kind: "country",
        phrase,
        value: stated,
        country: stated,
      })
    ) {
      country = stated;
      words.splice(0, len);
      break;
    }
  }
  for (const len of [3, 2, 1]) {
    if (words.length <= len) continue;
    const phrase = words.slice(0, len).join(" ");
    // A short leading code reads as a code only when written as
    // one (uppercase) — same rule as the trailing split.
    if (
      len === 1 &&
      phrase.length <= 3 &&
      phrase !== phrase.toUpperCase()
    ) {
      continue;
    }
    // A stripped country governs how the leading region reads
    // (R8): "Canada Victoria …" never strips an Australian
    // region out from under a stated Canada.
    const known = knownRegionPhrase(phrase, country);
    if (
      known &&
      remainderIsRealPlace(words.slice(len)) &&
      leadingStripEarnsPlace(
        words,
        {
          kind: "region",
          phrase,
          value: known.region,
          country: known.country,
        },
        country,
      )
    ) {
      region = known.region;
      country = known.country;
      words.splice(0, len);
      break;
    }
  }

  // Label removal leaves no preposition residue (R37):
  // "Michigan in Spring Lake" and "Florida near Miami"
  // state the city after the preposition, never a city
  // named "in Spring Lake". A remainder that is only
  // prepositions states no city and completes no ask
  // ("Florida near"); genuine remainders keep their names
  // ("Pennsylvania Home", "Iowa Morning Sun" — the strip
  // leaves conditional-word names whole, R20).
  if (region || country) {
    const rest = stripLeadingSentenceWords(words.join(" "))
      .split(/\s+/)
      .filter(Boolean);
    if (rest.length === 0 || rest.every(isPrepositionWord)) return null;
    words.splice(0, words.length, ...rest);
  }

  if (zip) {
    const rest =
      words.length > 0 ? splitPlacePhrase(words.join(" "), country) : null;
    // "32501, Florida" / "Florida 32501": the words beside the ZIP
    // are the region cross-check, never the city (round-2 claim 2).
    const regionOnly = rest ? knownRegionPhrase(rest.city, rest.country) : null;
    const finalCountry =
      country ?? rest?.country ?? regionOnly?.country ?? null;
    const finalRegion = region ?? rest?.region ?? regionOnly?.region ?? null;
    return finalCountry
      ? { city: zip[1], region: finalRegion, country: finalCountry }
      : { city: zip[1], region: finalRegion };
  }
  if (words.length === 0) return null;
  const place = splitPlacePhrase(words.join(" "), country);
  if (!place) return null;
  const finalCountry = country ?? place.country ?? null;
  const finalRegion = region ?? place.region;
  return finalCountry
    ? { city: place.city, region: finalRegion, country: finalCountry }
    : { city: place.city, region: finalRegion };
}

/** The deterministic asks whose answer is a bare place. */
const WEATHER_CITY_ASK = "what city should I check?";
const TIME_CITY_ASK = "which city should I use?";
/** Answer-time clarification asks (Larry, Dec 24, 2026): a bare
 * place reply completes the original forecast, type/day carried. */
const WEATHER_CLARIFY_ASKS = [
  "Which city and state or country should I use?",
  "Tell me the state or country and I will check that one.",
];

/**
 * A reply that is only a state/region or only a country
 * ("Michigan", "Ontario", "Canada", "England") — the answer
 * shape the ambiguous-city clarification asks for. Polite
 * suffixes are furniture, never part of the label
 * ("Michigan, thanks" is still Michigan). Null for anything
 * carrying its own city ("Grand Haven, Michigan" is a full
 * replacement, never this shape).
 */
function regionOrCountryOnlyReply(
  message: string,
): { region: string | null; country: string | null } | null {
  let clean = message.trim().replace(/[.!?]+$/, "").trim();
  // Existing polite-suffix vocabulary (R27/R56/R62), stripped
  // at this door like every other door.
  for (;;) {
    const stripped = clean
      .replace(
        /[,\s]+(?:thanks a lot|thank you very much|thank you so much|thanks so much|thank you|thanks|please)$/i,
        "",
      )
      .trim();
    if (stripped === clean) break;
    clean = stripped;
  }
  if (!clean) return null;
  const region = knownRegionPhrase(clean);
  if (region) return { region: region.region, country: region.country };
  const country = countryNameFor(clean);
  if (country) return { region: null, country };
  return null;
}

/**
 * One explicit pending-clarification state (Larry, Dec 24,
 * 2026), bound to the prompt that created it: the original
 * city, intent, forecast type/duration. Permission status is
 * revalidated at execution before any location leaves the
 * building, so a permission change across turns is honored.
 * Derived deterministically from history: the last assistant
 * prompt is the state; the originating request is found by
 * walking back only through clarification prompt/reply pairs.
 * A completed answer, a cancellation, or any new request
 * breaks the chain — stale cities never recombine. State and
 * country replies refine the pending city; corrections
 * replace only the relevant fields; a full place reply
 * replaces the location whole.
 */
interface PendingClarification {
  tool: "weather" | "time";
  /** City the prompt is about; null for a plain city ask. */
  city: string | null;
  weatherType: "current" | "hourly" | "daily";
  weatherDayOffset: number;
}

function clarificationPromptTool(content: string): "weather" | "time" | null {
  if (
    content.includes(WEATHER_CITY_ASK) ||
    WEATHER_CLARIFY_ASKS.some((ask) => content.includes(ask))
  ) {
    return "weather";
  }
  if (content.includes(TIME_CITY_ASK)) return "time";
  return null;
}

/** The city a clarification prompt itself names, if any:
 * ambiguous ("more than one Spring Lake —") and no-match /
 * uncertain prompts quote the asserted city. A plain city
 * ask names none — history must never supply one. */
function promptNamedCity(content: string): string | null {
  const ambiguous = content.match(/more than one (.+?) —/);
  if (ambiguous) return ambiguous[1].trim();
  const quoted = content.match(/"([^"]+)"/);
  if (quoted && WEATHER_CLARIFY_ASKS.some((ask) => content.includes(ask))) {
    return quoted[1].trim();
  }
  return null;
}

function derivePendingClarification(
  history: ConversationTurn[],
): PendingClarification | null {
  if (history.length === 0) return null;
  const last = history[history.length - 1];
  if (last.role !== "assistant") return null;
  const tool = clarificationPromptTool(last.content);
  if (!tool) return null;
  // Walk back through clarification prompt/reply pairs to the
  // originating request. The first user turn that is not a
  // bare place reply to a clarification prompt is the origin;
  // anything older is stale and never consulted.
  let originText = "";
  for (let i = history.length - 2; i >= 0; i--) {
    const turn = history[i];
    if (turn.role !== "user") continue;
    const before = history[i - 1];
    const isClarificationReply =
      before?.role === "assistant" &&
      clarificationPromptTool(before.content) !== null &&
      parsePlaceAnswer(turn.content) !== null &&
      !detectWeatherIntent(turn.content);
    if (isClarificationReply) continue;
    originText = turn.content;
    break;
  }
  const namedCity = promptNamedCity(last.content);
  // The originating weather request may state the city when
  // the prompt does not name it; a city ask (weather or time)
  // has no pending city by construction.
  const isCityAsk =
    last.content.includes(WEATHER_CITY_ASK) ||
    last.content.includes(TIME_CITY_ASK);
  const originPlace =
    !isCityAsk && detectWeatherIntent(originText)
      ? extractExplicitPlace(originText)
      : null;
  return {
    tool,
    city: namedCity ?? originPlace?.city ?? null,
    weatherType: detectWeatherIntent(originText) ?? "current",
    weatherDayOffset: extractWeatherDayOffset(originText),
  };
}

/**
 * Resolve a bare place reply against its pending
 * clarification state: a state/country-only reply refines
 * the pending city — "weather in Spring Lake" + "Michigan"
 * is Spring Lake, Michigan, never a city named Michigan,
 * and never a stale city from an older exchange. With no
 * pending city there is nothing to refine, so the reply
 * completes nothing and clarification stands. A full place
 * reply wins as stated; a city-only reply is unchanged and
 * ambiguity-checked downstream, never first-match served.
 */
function resolveClarificationPlace(
  message: string,
  pending: PendingClarification,
): ExplicitPlace | null {
  const parsed = parsePlaceAnswer(message);
  if (!parsed) return null;
  if (parsed.region) return parsed;
  const regionOnly = regionOrCountryOnlyReply(message);
  if (!regionOnly) return parsed;
  if (!pending.city) return null;
  if (pending.city.toLowerCase() === parsed.city.toLowerCase()) {
    return parsed;
  }
  return regionOnly.country
    ? { city: pending.city, region: regionOnly.region, country: regionOnly.country }
    : { city: pending.city, region: regionOnly.region };
}

/**
 * When the immediately preceding assistant turn asked which city
 * (weather or time) and the current message is a bare place, the
 * pending ask completes with that place — it does not start over
 * in the agent loop. Returns the tool to complete + the place.
 */
export function detectPlaceAnswerFollowUp(
  message: string,
  history?: ConversationTurn[],
): {
  tool: "weather" | "time";
  place: ExplicitPlace;
  weatherType: "current" | "hourly" | "daily";
  weatherDayOffset: number;
} | null {
  if (!history || history.length === 0) return null;
  const pending = derivePendingClarification(history);
  if (!pending) return null;
  const place = resolveClarificationPlace(message, pending);
  if (!place) return null;
  return {
    tool: pending.tool,
    place,
    weatherType: pending.weatherType,
    weatherDayOffset: pending.weatherDayOffset,
  };
}

/**
 * Extracts a place from conversation history by scanning prior
 * user messages for explicit city mentions in weather context, and
 * for bare place answers to a city ask. Used for follow-ups like
 * "What about tomorrow?" after "weather in Grand Haven".
 * Clarification replies resolve only against the pending state
 * bound to their own prompt — never a stale city.
 */
function extractPlaceFromHistory(history: ConversationTurn[]): ExplicitPlace | null {
  const recent = history.slice(-6);
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (turn.role !== "user") continue;
    const explicit = extractExplicitPlace(turn.content);
    if (explicit) return explicit;
    const prev = recent[i - 1];
    if (prev?.role === "assistant" && clarificationPromptTool(prev.content)) {
      const pending = derivePendingClarification(recent.slice(0, i));
      if (pending) {
        const answered = resolveClarificationPlace(turn.content, pending);
        if (answered) return answered;
      }
    }
  }
  return null;
}

export interface ToolMetadata {
  tool: ToolId;
  provider: string;
  realtime: boolean;
  location: string | null;
}

export interface ToolExecutionResult {
  /** True when a tool fired and produced a result (success or error) */
  executed: boolean;
  /** The tool that fired, or "none" */
  toolId: ToolId;
  /** Formatted text to return to the user (the tool's answer) */
  text: string;
  /** Structured metadata for the response payload */
  metadata: ToolMetadata;
  /** The raw tool response (for callers that need structured data) */
  raw?: WeatherToolResponse | WebSearchToolResponse | WebFetchToolResponse;
}

/* ── Intent detection ───────────────────────────────────────────── */

/**
 * Weather topic words (R64): a keyword fires only
 * standing as a word — plural topic nouns included
 * ("rains", "forecasts", "temperatures") — never as
 * the stem of a compound noun sharing it ("How
 * humidifiers work", "raincoats", "snowboards",
 * "windmills", "weatherproof" state no weather
 * intent). R61 interrogative adjective forms gate the
 * extract door like their anchor forms ("Spring Lake
 * Michigan is it humid?" states its place); "humid"
 * alone stays out of scope (closed limit L3).
 */
const WEATHER_KEYWORD_PATTERN =
  /\b(?:weather|temperatures?|forecasts?|rains?|raining|rainy|snows?|snowing|snowy|winds?|windy|humidity|what should i wear|how hot|how cold|is it hot|is it cold|how windy|how humid|is it windy|is it humid|umbrellas?)\b/iu;

function hasWeatherKeyword(message: string): boolean {
  return WEATHER_KEYWORD_PATTERN.test(message);
}

const WEB_SEARCH_KEYWORDS = [
  "search for",
  "search up",
  "nearest",
  "closest",
  "google",
  "look up",
  "find online",
  "what's the latest",
  "what is the latest",
  "what's happening",
  "what is happening",
  "in the news",
  "current events",
  "who won",
  "who is winning",
  "what's the score",
  "stock price",
  "stock market",
  "crypto price",
  "bitcoin price",
  "eth price",
  "latest news",
  "breaking news",
  "trending",
  "what's new",
  "recently",
  "this week in",
  "current price of",
  "price of",
  "how much is",
  "when is the next",
  "who is the current",
  "what year did",
  "what happened",
];

/**
 * Detects whether a user message expresses weather intent.
 * Returns the weather request type, or null if no weather intent.
 */
export function detectWeatherIntent(message: string): "current" | "hourly" | "daily" | null {
  if (!hasWeatherKeyword(message)) return null;

  // Refine: "forecast" or "tomorrow" or "this week" → daily
  if (/\b(?:forecasts?|tomorrow|week|weekend)\b/i.test(message)) {
    return "daily";
  }
  // "hourly" or "next few hours" → hourly
  if (/\b(?:hourly|next few hours|rest of the day)\b/i.test(message)) {
    return "hourly";
  }
  return "current";
}

/**
 * Detects whether a user message expresses web search intent.
 * Returns true if the message should trigger a web search.
 */
/** Extract the first http(s) URL from a message, or null. */
export function extractFetchUrl(message: string): string | null {
  const match = message.match(/https?:\/\/[^\s<>"')\]]+/i);
  if (!match) return null;
  // Trim trailing sentence punctuation that isn't part of the URL.
  return match[0].replace(/[.,;:!?]+$/, "");
}

const WEB_FETCH_VERBS =
  /\b(fetch|read|open|visit|summarize|summarise|check|load|get|show|pull|grab|download)\b/i;

/**
 * Detects an explicit "fetch this URL" intent: the message contains an
 * http(s) URL and either asks to fetch/read/open/summarize it, or the
 * message is (essentially) just the URL itself.
 */
export function detectWebFetchIntent(message: string): boolean {
  const url = extractFetchUrl(message);
  if (!url) return false;
  const rest = message.replace(url, "").trim();
  if (rest.length <= 3) return true; // bare URL (plus punctuation)
  return WEB_FETCH_VERBS.test(rest);
}

const EXPLICIT_SEARCH_PATTERNS = [
  /\bsearch\s+(?:the\s+)?(?:web|internet|online)\b/i,
  /\bweb\s+search\b/i,
  /\bgoogle\s+(?:it|this|that)\b/i,
  /\blook\s+it\s+up\s+online\b/i,
  // Larry 2026-12-13: plain spoken search asks are explicit too.
  // "can you search up the nearest dog groomer" must run the search
  // tool, never reach a model that refuses live search.
  /\b(?:can|could)\s+you\s+(?:search|google|look\s+up|find)\b/i,
  /\bsearch\s+up\b/i,
  /\b(?:nearest|closest)\b/i,
  // Local places (Larry 2026-12-13: never invent locations): any
  // near-me / where-is / places-in ask forces real web search.
  /\bnear\s+(?:me|by)\b/i,
  /\bwhere\s+(?:is|are|can i find)\b.*\b(?:in|near|around)\b/i,
  /\b(?:places?|locations?|shops?|stores?|restaurants?|businesses)\s+(?:in|near|around)\b/i,
  /\b(?:open now|hours for|address of|phone number for)\b/i,
];

/**
 * Detects an EXPLICIT instruction to search the web ("search the web",
 * "search online", "google it", "look it up online"). An explicit
 * directive from the user outranks keyword shortcuts like the weather
 * tool: if they said to search, we search — even when the question is
 * about the weather.
 */
export function detectExplicitWebSearchIntent(message: string): boolean {
  return EXPLICIT_SEARCH_PATTERNS.some((re) => re.test(message));
}

/**
 * Which forecast day the user asked about, as an offset into the daily
 * forecast (0 = today). "day after tomorrow" → 2, "tomorrow" → 1.
 */
export function extractWeatherDayOffset(message: string): number {
  const lower = message.toLowerCase();
  if (/\bday after tomorrow\b/.test(lower)) return 2;
  if (/\btomorrow\b/.test(lower)) return 1;
  return 0;
}

export function detectWebSearchIntent(message: string): boolean {
  const lower = message.toLowerCase();
  // Don't fire for weather queries (those are handled by weather tool)
  if (hasWeatherKeyword(message)) return false;
  // Don't fire for coding/project queries
  if (/\b(code|function|bug|error|build|deploy|component|typescript|python|node)\b/i.test(lower)) return false;
  return WEB_SEARCH_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Extracts a search query from the user message.
 * Strips the trigger phrase and returns the remaining text as the query.
 */
export function extractSearchQuery(message: string): string {
  const patterns = [
    /(?:search\s+(?:the\s+)?(?:web|internet|online)\s+for)\s+(.+)/i,
    /(?:search up|search for|google|look up|find online)\s+(.+)/i,
    /(?:what's the latest|what is the latest|what's happening|what is happening)\s+(?:on|with|in|about)?\s*(.+)/i,
    /(?:what's the|what is the|current)\s+(?:price of|cost of)?\s*(.+)/i,
    /(?:who won|who is winning|what's the score)\s+(.+)/i,
    /(?:latest news|breaking news|in the news)\s+(?:about|on|regarding)?\s*(.+)/i,
    /(?:what happened|what's new|trending)\s+(.+)/i,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1] && match[1].trim().length > 2) {
      return match[1].trim();
    }
  }

  // Fallback: use the full message as the query
  return message.trim();
}

/* ── Search query construction (context-separated) ──────────────── */

const REFERENCE_PRONOUN = /\b(it|its|that|this)\b/i;

/**
 * True when a short message leans on a pronoun whose antecedent lives
 * in an earlier turn ("What is its phone number?"). A message that
 * names its own subject is self-contained even when it also contains a
 * pronoun ("…for Grand Haven State Park…and where you found it") — its
 * query must be built from its own words alone.
 */
export function hasDanglingReference(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length >= 80) return false;
  if (!REFERENCE_PRONOUN.test(trimmed)) return false;
  const withoutFirstWord = trimmed.replace(/^\S+\s+/, "");
  if (/[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/.test(withoutFirstWord)) return false;
  return true;
}

/**
 * Extract ONLY the referent of the most recent substantive user turn —
 * the single piece of context a referential follow-up needs. Returns a
 * noun-phrase-sized string ("Grand Haven State Park"), never the prior
 * turn's full text: history is mined for the referent, not spliced
 * into the query. Mirrors the weather lane's extractPlaceFromHistory.
 */
export function extractSearchReferent(
  history: ConversationTurn[],
): string | null {
  const recent = history.slice(-6);
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (turn.role !== "user") continue;
    const text = turn.content.trim();
    if (text.length <= 3) continue;

    // A prior search turn yields its topic through the same extractor
    // ("Search for electric bikes" → "electric bikes").
    const extracted = extractSearchQuery(text);
    const base = (extracted !== text ? extracted : text)
      .replace(/^(tell me about|i want to know about|show me|find me)\s+/i, "")
      .replace(/\?+\s*$/, "")
      .trim();
    if (!base) continue;

    // Prefer the longest capitalized phrase — the named thing the user
    // was talking about ("Grand Haven State Park").
    const phrases = base.match(/[A-Z][A-Za-z'.]*(?:\s+[A-Z][A-Za-z'.]*)+/g);
    if (phrases && phrases.length > 0) {
      return phrases.reduce((a, b) => (b.length > a.length ? b : a));
    }
    // No named entity: a short topic phrase is the referent; a long
    // sentence is not a referent at all.
    if (base.length <= 60) return base;
  }
  return null;
}

/**
 * The turn resolver annotates messages for the LLM ("[Context: …] …",
 * "… — referring to: …"). Those annotations are conversation
 * understanding, not user text, and a deterministic tool query must
 * never be built from them — an extractor pattern matching inside the
 * annotation is exactly how a prior weather question became the head
 * of a park phone-number query in production. Strip the known shapes
 * so the separation holds at the tool layer even if a caller passes
 * resolved text.
 */
function stripResolverAnnotations(message: string): string {
  return message
    .replace(/^\[Context:[^\]]*\]\s*/, "")
    .replace(/\s+—\s+(?:referring to|in the context of):[\s\S]*$/, "")
    .trim();
}

/**
 * Build the web-search query for a turn. The query is constructed from
 * the CURRENT user message; history contributes only the referent when
 * the message carries a dangling reference, substituted for the
 * pronoun — never whole prior turns. A self-contained message (an
 * explicit search included) passes through extractSearchQuery exactly
 * as before.
 */
export function buildSearchQuery(
  message: string,
  history?: ConversationTurn[],
): string {
  const current = stripResolverAnnotations(message);

  // What-about place swap: rebuild the prior search with the new place
  // ("dog grooming prices in Spring Lake Michigan" + "Grand Haven" ->
  // "dog grooming prices in Grand Haven Michigan").
  if (history && history.length > 0 && isWhatAboutFollowUp(current)) {
    const place = current
      .replace(/^(what about|how about|and in|what about in|how about in)\s+/i, "")
      .replace(/\?+\s*$/, "")
      .trim();
    const prior = [...history].reverse().find(
      (t) => t.role === "user" && detectWebSearchIntent(t.content),
    );
    if (place && prior) {
      const priorQuery = extractSearchQuery(stripResolverAnnotations(prior.content)).replace(/\?+\s*$/, "").trim();
      const swapped = priorQuery.replace(
        /\b(?:in|at|near)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*/,
        `in ${place}`,
      );
      return swapped !== priorQuery ? swapped : `${priorQuery} ${place}`;
    }
  }

  if (history && history.length > 0 && hasDanglingReference(current)) {
    const referent = extractSearchReferent(history);
    if (referent) {
      const substituted = current.replace(/\b(its|it|that|this)\b/i, referent);
      const cleaned = extractSearchQuery(substituted)
        .replace(
          /^(what is|what's|what are|who is|where is|when is|when does|how much is)\s+/i,
          "",
        )
        .replace(/\?+\s*$/, "")
        .trim();
      if (cleaned.length > 2) return cleaned;
    }
  }

  return extractSearchQuery(current);
}

/**
 * A search follow-up: a short, question-shaped message whose subject
 * is a pronoun pointing at an earlier turn ("What is its phone
 * number?" after asking about a park).
 */
/** "What about in Grand Haven?" / "How about Holland?" — short place swap. */
export function isWhatAboutFollowUp(message: string): boolean {
  const trimmed = message.trim();
  return trimmed.length <= 60 && /^(what about|how about|and in|what about in|how about in)\b/i.test(trimmed);
}

function isReferentialSearchFollowUp(message: string): boolean {
  if (!hasDanglingReference(message)) return false;
  const trimmed = message.trim();
  return (
    trimmed.endsWith("?") ||
    /^(what|what's|when|where|who|how|is|does|do|can)\b/i.test(trimmed)
  );
}

/**
 * Detects any tool intent from the message.
 * Returns the tool id + refined intent, or null if no tool matches.
 * When history is provided, also detects weather follow-ups like
 * "What about tomorrow?" after a weather-related turn.
 */
export function detectToolIntent(
  message: string,
  history?: ConversationTurn[],
): {
  tool: ToolId;
  weatherType?: "current" | "hourly" | "daily";
  weatherDayOffset?: number;
  timePlace?: string | null;
  /** Bare place answering a pending city ask (weather/time). */
  placeAnswer?: ExplicitPlace;
} | null {
  // An explicit "search the web" directive outranks every keyword
  // shortcut — the user named the tool they want used.
  if (detectExplicitWebSearchIntent(message)) {
    return { tool: "web_search" };
  }

  const weatherType = detectWeatherIntent(message);
  if (weatherType)
    return {
      tool: "weather",
      weatherType,
      weatherDayOffset: extractWeatherDayOffset(message),
    };

  // Current-time/date questions are real-time data, like weather —
  // but with NO provider to ask: the answer is computed from the
  // server clock in the place's IANA timezone (time-tool). They must
  // never fall through to the model lanes or to web search: a search
  // snippet's clock is frozen at crawl time (production evidence,
  // 2026-12-05: "time in London" answered ~22 minutes stale from a
  // Time.is fragment, and ~48 minutes off in a lane that had no
  // browsing at all). Deterministic interception here is what makes
  // the behaviour identical across every lane and mode.
  const timeIntent = detectTimeIntent(message);
  if (timeIntent) return { tool: "time", timePlace: timeIntent.place };

  // Check for explicit URL fetch intent ("read https://…", a bare URL, …)
  // BEFORE the pending-ask completion: a fresh fetch intent always
  // wins over the pending ask (claim 3 — a pasted link after "what
  // city?" is a link, never a city). Runs before web search too: a
  // concrete URL is a more specific instruction than a keyword match.
  if (detectWebFetchIntent(message)) {
    return { tool: "web_fetch" };
  }

  // Bare place answering the pending "what city?" ask (Larry,
  // 2026-12-23): completes that ask deterministically, carrying
  // the pending question's weather type and day offset (claim 2).
  // Without this the answer fell into the agent loop and sat in
  // Thinking until he stopped it. Runs after self-contained
  // weather/time/fetch intents so a fresh question always wins
  // over the pending ask.
  const placeAnswer = detectPlaceAnswerFollowUp(message, history);
  if (placeAnswer) {
    return placeAnswer.tool === "weather"
      ? {
          tool: "weather",
          weatherType: placeAnswer.weatherType,
          weatherDayOffset: placeAnswer.weatherDayOffset,
          placeAnswer: placeAnswer.place,
        }
      : {
          tool: "time",
          timePlace: [
            placeAnswer.place.city,
            placeAnswer.place.region,
            placeAnswer.place.country,
          ]
            .filter(Boolean)
            .join(", "),
          placeAnswer: placeAnswer.place,
        };
  }

  // Check for web search intent
  if (detectWebSearchIntent(message)) {
    return { tool: "web_search" };
  }

  // NOTE (Defect A revision, 2026-12-03): plain factual questions
  // deliberately do NOT fire a deterministic tool here — the pinned
  // executor contract is that general-knowledge questions are answered
  // by the agent lanes, not pre-empted by the fast path (which also
  // stole weather follow-ups). The Defect A failure — a lane reply
  // that only NARRATES a lookup and closes as completed — is fixed
  // where it happens: the messages route's prose tool-intent
  // completion guard executes the ANNOUNCED search for real
  // (executeAnnouncedWebSearch), and an affirmation after such a
  // stall executes the same announced search against the original
  // question (resolveAffirmationToolTarget). No unprompted firing.

  // Check for browser screenshot intent ("screenshot example.com").
  // Runs after weather/web-search so those keep priority on overlap.
  if (detectScreenshotIntent(message)) {
    return { tool: "browser_screenshot" };
  }

  // Check for weather follow-up with temporal keywords (no explicit weather word)
  if (history && history.length > 0) {
    const lower = message.toLowerCase();
    const isTemporalFollowup =
      /\b(tomorrow|today|this week|next week|hourly|rest of the day|next few hours|forecast)\b/i.test(lower) &&
      !hasWeatherKeyword(message);

    if (isTemporalFollowup) {
      const recent = history.slice(-6);
      const hasWeatherContext = recent.some(
        (t) => t.role === "user" && hasWeatherKeyword(t.content),
      );

      if (hasWeatherContext) {
        const type =
          lower.includes("tomorrow") ||
          lower.includes("this week") ||
          lower.includes("next week") ||
          lower.includes("forecast")
            ? "daily"
            : lower.includes("hourly") ||
                lower.includes("next few hours") ||
                lower.includes("rest of the day")
              ? "hourly"
              : "current";
        return {
          tool: "weather",
          weatherType: type,
          weatherDayOffset: extractWeatherDayOffset(message),
        };
      }
    }
  }

  // "What about in Grand Haven?" after a lookup (Larry, 2026-12-11):
  // the follow-up names a new place for the SAME search. Without this
  // it fell through to the model, which invented prices with no
  // sources. Only fires when a recent user turn actually searched.
  if (history && history.length > 0 && isWhatAboutFollowUp(message)) {
    const recent = history.slice(-6);
    const searchedBefore = recent.some(
      (t) => t.role === "user" && detectWebSearchIntent(t.content),
    );
    if (searchedBefore) return { tool: "web_search" };
  }

  // Search follow-up: a short referential question ("What is its phone
  // number?") whose subject was named in a recent turn. Runs last so
  // self-contained intents and the weather follow-up keep priority.
  // The query is built by buildSearchQuery, which substitutes only the
  // extracted referent — history text is never spliced into the query.
  if (history && history.length > 0 && isReferentialSearchFollowUp(message)) {
    if (extractSearchReferent(history)) {
      return { tool: "web_search" };
    }
  }

  return null;
}

/* ── Tool execution ─────────────────────────────────────────────── */

/**
 * Detects tool intent and, if matched, executes the tool with the
 * authenticated user's context. Returns a ToolExecutionResult.
 *
 * Callers should check `result.executed` — if true, return `result.text`
 * directly to the client and skip LLM generation. If false, proceed
 * with normal LLM chat.
 */
export async function detectAndExecuteTool(
  userId: string,
  message: string,
  options?: {
    clientIp?: string;
    headers?: Headers;
    history?: ConversationTurn[];
    now?: Date;
    /**
     * Web browsing switch from the chat composer (Larry, 2026-12-11).
     * False = web_search / web_fetch / browser_screenshot never run;
     * the turn falls through to the model, which is told browsing is
     * off. Weather/time are local realtime answers, not browsing,
     * and are unaffected. Undefined = browsing allowed.
     */
    webBrowsingEnabled?: boolean;
    /**
     * The sending device's IANA timezone (browser Intl), when the
     * client provides it. A bare "what time is it?" answers in the
     * user's own zone instead of interrogating for a city — the
     * device clock's zone is known location context, not a guess.
     * Validated before use; an invalid value is ignored.
     */
    clientTimeZone?: string;
  },
): Promise<ToolExecutionResult> {
  // Incomplete search ask (Larry 2026-12-13): clarify, never deny,
  // never run a garbage search. Settles here deterministically.
  if (detectIncompleteSearchAsk(message)) {
    return {
      executed: true,
      toolId: "clarify",
      text: incompleteSearchClarification(message),
      metadata: { tool: "clarify", provider: "", realtime: false, location: null },
    };
  }
  const intent = detectToolIntent(message, options?.history);
  if (!intent) {
    return {
      executed: false,
      toolId: "none",
      text: "",
      metadata: { tool: "none", provider: "", realtime: false, location: null },
    };
  }

  if (intent.tool === "weather") {
    return executeWeatherTool(userId, message, intent.weatherType ?? "current", intent.weatherDayOffset ?? 0, options?.headers, options?.history, intent.placeAnswer);
  }

  if (intent.tool === "time") {
    return executeTimeTool(userId, intent.timePlace ?? null, options?.headers, options?.now, options?.clientTimeZone);
  }

  if (
    options?.webBrowsingEnabled === false &&
    (intent.tool === "web_search" ||
      intent.tool === "web_fetch" ||
      intent.tool === "browser_screenshot")
  ) {
    return {
      executed: false,
      toolId: "none",
      text: "",
      metadata: { tool: "none", provider: "", realtime: false, location: null },
    };
  }

  if (intent.tool === "web_fetch") {
    return executeWebFetchTool(userId, message, options?.headers);
  }

  if (intent.tool === "web_search") {
    return executeWebSearchTool(userId, message, options?.headers, options?.history);
  }

  if (intent.tool === "browser_screenshot") {
    return executeBrowserScreenshotTool(userId, message);
  }

  return {
    executed: false,
    toolId: "none",
    text: "",
    metadata: { tool: "none", provider: "", realtime: false, location: null },
  };
}


/**
 * Answer-time place validation (Larry, Dec 24, 2026): an
 * uncertain or invalid asserted location must ask for
 * clarification, never produce confident wrong-location
 * weather. Extraction may assert a residual-class shape
 * (closed limit L9); this gate is the last check before an
 * answer. Deterministic, existing vocabularies only — no
 * new word lists. Returns a clarification question, or
 * null when the place may answer.
 */
function uncertainPlaceClarification(
  place: ExplicitPlace,
  message: string,
): string | null {
  const ask = (what: string) =>
    `I want to get the right place — ${what} Which city and state or country should I use?`;
  if (!validateAssertedPlace(place)) {
    return ask(`"${place.city}" does not read as a place name.`);
  }
  if (isDatePhraseCapture(place.city) || isForecastPhraseCapture(place.city)) {
    return ask(`"${place.city}" reads as when, not where.`);
  }
  const cityTokens = place.city.split(/[\s,]+/).filter(Boolean);
  if (
    cityTokens.some(
      (t) =>
        isSentenceWord(t) ||
        (DISCOURSE_FILLER_WORDS as readonly string[]).includes(
          t.toLowerCase(),
        ),
    )
  ) {
    return ask(`"${place.city}" has sentence words in it.`);
  }
  // A region slot carrying a whole place before the region
  // ("yes" + region "Spring Lake Michigan") is a residual
  // capture, not a stated region.
  if (place.region) {
    const regionTokens = place.region.split(/\s+/).filter(Boolean);
    for (let i = 1; i < regionTokens.length; i++) {
      if (knownRegionPhrase(regionTokens.slice(i).join(" "), place.country)) {
        return ask(
          `"${place.city}, ${place.region}" does not split cleanly into a city and region.`,
        );
      }
    }
  }
  const lowerMessage = message.toLowerCase();
  const lowerCity = place.city.toLowerCase();
  // Directional-final town shortened by extraction ("Combe
  // Down, England" asserted as Combe): the message carries
  // a longer name than the asserted city.
  const escapedCity = lowerCity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const directional = new RegExp(
    "\\b" + escapedCity + "\\s+(?:down|up|over|out|back)\\b",
  );
  if (directional.test(lowerMessage)) {
    return ask(
      `the name in your message looks longer than "${place.city}".`,
    );
  }
  // A lowercase noun right after the weather keyword, with
  // no place preposition ("Spring Lake Michigan weather
  // alert" asserted as city "alert"), is a topic word.
  const topic = new RegExp(
    "\\b(?:weather|forecast|temperature)\\s+" + escapedCity + "\\b",
  );
  const titleCity = place.city.replace(/\b\p{L}/gu, (c) =>
    c.toUpperCase(),
  );
  const capitalizedTopic = new RegExp(
    "\\b(?:weather|forecast|temperature)\\s+" +
      titleCity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
      "\\b",
  );
  if (topic.test(lowerMessage) && !capitalizedTopic.test(message)) {
    return ask(`"${place.city}" reads as a weather topic, not a place.`);
  }
  return null;
}

/**
 * Geocoder certainty for an asserted place: no exact match
 * in the stated region/country, or several same-name places
 * with no region to choose between them, asks instead of
 * serving the first result's weather (Larry, Dec 24, 2026).
 */
async function geocodeCertaintyClarification(
  place: ExplicitPlace,
): Promise<string | null> {
  const ask = (what: string) =>
    `I want to get the right place — ${what} Which city and state or country should I use?`;
  let results;
  try {
    results = await geocodeCity(place.city, 10);
  } catch {
    return ask(`I could not verify "${place.city}" just now.`);
  }
  if (/^\d+$/.test(place.city.trim())) {
    return results.length > 0
      ? null
      : ask(`I could not find "${place.city}".`);
  }
  const exact = results.filter(
    (r) =>
      r.name.localeCompare(place.city, undefined, {
        sensitivity: "base",
      }) === 0,
  );
  const region = normalizeRegion(place.region, place.country);
  const matching = exact.filter(
    (r) =>
      (!region || regionMatchesAdmin1(region, r.admin1, place.country)) &&
      countryMatches(place.country, r.country, r.countryCode),
  );
  if (matching.length === 0) {
    const where = [place.region, place.country].filter(Boolean).join(", ");
    return ask(
      where
        ? `I could not find "${place.city}" in ${where}.`
        : `I could not find "${place.city}".`,
    );
  }
  // No region to choose between same-name places: clarify,
  // never serve the first geographic match — a country reply
  // ("United States") narrows the country, not the city.
  if (!region) {
    const distinct = new Map<string, string>();
    for (const r of matching) {
      const label = r.admin1 ? `${r.name}, ${r.admin1}` : r.name;
      distinct.set(`${r.admin1 ?? ""}|${r.country}`, label);
    }
    if (distinct.size > 1) {
      const options = [...distinct.values()].slice(0, 4).join(", or ");
      return `There is more than one ${place.city} — did you mean ${options}? Tell me the state or country and I will check that one.`;
    }
  }
  return null;
}

/**
 * Executes the weather tool for a user.
 * Handles all failure modes honestly:
 *   - Missing location → asks for city
 *   - Capability disabled → reports disabled
 *   - Provider failure → reports the actual error
 */
async function executeWeatherTool(
  userId: string,
  message: string,
  type: "current" | "hourly" | "daily",
  dayOffset: number,
  headers?: Headers,
  history?: ConversationTurn[],
  placeAnswer?: ExplicitPlace,
): Promise<ToolExecutionResult> {
  // 1. A bare place answering the pending city ask wins, then an
  //    explicit place stated in the message itself.
  const explicitPlace = placeAnswer ?? extractExplicitPlace(message);

  // 2. Try to extract location from conversation history (for follow-ups)
  const historyPlace = explicitPlace ? null : extractPlaceFromHistory(history ?? []);

  // 3. Load user context (saved location, Vercel geo, capabilities)
  const ctx = await getUserContext(userId, {
    capabilities: ["weather.current", "weather.hourly", "weather.daily"],
    headers,
  });

  // 4. Permission before any location leaves the building
  //    (Larry, Dec 24, 2026): a disabled weather capability
  //    returns its disabled message — no geocode preflight, no
  //    clarification, no city sent to an external provider.
  //    location_not_set is not a denial here: an asserted place
  //    or the city ask below supplies the location.
  const capability =
    type === "current"
      ? "weather.current"
      : type === "hourly"
        ? "weather.hourly"
        : "weather.daily";
  const perm = checkPermission(ctx, capability);
  if (!perm.allowed && perm.reason !== "location_not_set") {
    return {
      executed: true,
      toolId: "weather",
      text: perm.message,
      metadata: {
        tool: "weather",
        provider: "open_meteo",
        realtime: true,
        location: null,
      },
    };
  }

  // 5. Answer-time validation: an uncertain asserted place
  //    asks for clarification, never confident wrong weather.
  const overridePlace = explicitPlace ?? historyPlace;
  if (overridePlace) {
    const clarification =
      uncertainPlaceClarification(overridePlace, message) ??
      (await geocodeCertaintyClarification(overridePlace));
    if (clarification) {
      return {
        executed: true,
        toolId: "weather",
        text: clarification,
        metadata: {
          tool: "weather",
          provider: "open_meteo",
          realtime: true,
          location: null,
        },
      };
    }
  }

  // 5. Override location if explicit or history city found (this request only)
  if (overridePlace) {
    ctx.location = {
      city: overridePlace.city,
      region: overridePlace.region,
      country: overridePlace.country ?? null,
      latitude: null,
      longitude: null,
      source: "confirmed",
    };
  }

  // 5. If still no location, ask conversationally (not a settings error)
  if (!hasLocation(ctx)) {
    return {
      executed: true,
      toolId: "weather",
      text: "Sure — what city should I check?",
      metadata: {
        tool: "weather",
        provider: "open_meteo",
        realtime: true,
        location: null,
      },
    };
  }

  // 6. Fetch weather via the existing tool
  const result = await fetchWeatherForUser(ctx, { type, dayOffset });

  // Resolve the location name for metadata
  const locationName = ctx.location.city
    ?? (ctx.location.latitude != null && ctx.location.longitude != null
      ? `${ctx.location.latitude.toFixed(2)}, ${ctx.location.longitude.toFixed(2)}`
      : null);

  const metadata: ToolMetadata = {
    tool: "weather",
    provider: "open_meteo",
    realtime: true,
    location: locationName,
  };

  if (result.success) {
    return {
      executed: true,
      toolId: "weather",
      text: result.formatted,
      metadata,
      raw: result,
    };
  }

  // Failure — but still "executed" (we tried, and we have an honest error)
  return {
    executed: true,
    toolId: "weather",
    text: result.error,
    metadata,
    raw: result,
  };
}

/**
 * Executes the current-time tool for a user.
 *
 * The answer is COMPUTED (server clock → IANA timezone), never
 * fetched and never modelled. Resolution failures are honest:
 * an unresolvable place gets a clarifying answer, not a guess —
 * the turn still settles here so no lane downstream can invent
 * a time from snippets or memory.
 */
async function executeTimeTool(
  userId: string,
  place: string | null,
  headers?: Headers,
  now?: Date,
  clientTimeZone?: string,
): Promise<ToolExecutionResult> {
  const metadata: ToolMetadata = {
    tool: "time",
    provider: "server_clock",
    realtime: true,
    location: place,
  };

  const ctx = await getUserContext(userId, {
    capabilities: ["time.current"],
    headers,
  });

  const perm = checkPermission(ctx, "time.current");
  if (!perm.allowed) {
    return { executed: true, toolId: "time", text: perm.message, metadata };
  }

  let timeZone: string | null = null;
  let placeLabel: string | null = null;

  if (place) {
    timeZone = await resolveTimeZoneForPlace(place);
    placeLabel = place;
  } else if (ctx.timezone && isValidTimeZone(ctx.timezone)) {
    // Placeless ask ("what time is it?") — the user's own saved zone.
    timeZone = ctx.timezone;
    placeLabel = `your timezone (${ctx.timezone})`;
  } else if (clientTimeZone && isValidTimeZone(clientTimeZone)) {
    // No saved zone — the sending device's own zone. Known context
    // from the user's phone, never a guessed city.
    timeZone = clientTimeZone;
    placeLabel = `your timezone (${clientTimeZone})`;
  } else if (ctx.location.city) {
    // Saved city + region + country together: the region and
    // country disambiguate same-name cities exactly as stated
    // ones do (Perth, WA, AU is never Washington).
    const savedPlace = [
      ctx.location.city,
      ctx.location.region,
      ctx.location.country,
    ]
      .filter(Boolean)
      .join(", ");
    timeZone = await resolveTimeZoneForPlace(savedPlace);
    placeLabel = savedPlace;
  }

  if (!timeZone || !placeLabel) {
    await recordToolCall(userId, {
      capabilityId: "time.current",
      provider: "server_clock",
      action: "time.current",
      success: false,
      inputSummary: { place },
      outputSummary: { error: "timezone_unresolved" },
    });
    return {
      executed: true,
      toolId: "time",
      text: place
        ? `I couldn't match "${place}" to a timezone, so I won't guess the time there. Name a city — "London", "Tokyo", "New York" — and I'll compute it exactly.`
        : "Sure — which city should I use? I compute the time from the server clock, so I need a place to pin it to.",
      metadata,
    };
  }

  const instant = now ?? new Date();
  const text = formatTimeAnswer({ placeLabel, timeZone, now: instant });

  await recordToolCall(userId, {
    capabilityId: "time.current",
    provider: "server_clock",
    action: "time.current",
    success: true,
    inputSummary: { place },
    outputSummary: { timeZone, utc: instant.toISOString() },
  });

  return { executed: true, toolId: "time", text, metadata };
}

/**
 * Executes the web fetch tool for a user: reads the content of the URL
 * named in the message via the SSRF-safe agent-core fetch.
 */
async function executeWebFetchTool(
  userId: string,
  message: string,
  headers?: Headers,
): Promise<ToolExecutionResult> {
  const url = extractFetchUrl(message);
  if (!url) {
    return {
      executed: false,
      toolId: "none",
      text: "",
      metadata: { tool: "none", provider: "", realtime: false, location: null },
    };
  }

  const ctx = await getUserContext(userId, {
    capabilities: ["web.fetch"],
    headers,
  });

  const result = await executeWebFetch(ctx, url);

  const metadata: ToolMetadata = {
    tool: "web_fetch",
    provider: "agent_core_safe_fetch",
    realtime: true,
    location: null,
  };

  if (result.success) {
    return {
      executed: true,
      toolId: "web_fetch",
      text: result.formatted,
      metadata,
      raw: result,
    };
  }

  return {
    executed: true,
    toolId: "web_fetch",
    text: `I couldn't fetch that page: ${result.error}`,
    metadata,
    raw: result,
  };
}

/**
 * Executes the web search tool for a user.
 * Uses Brave when BRAVE_SEARCH_API_KEY is configured; otherwise the
 * keyless agent-core search (see web-search-tool.ts) — search no longer
 * silently no-ops when the optional key is absent.
 */
async function executeWebSearchTool(
  userId: string,
  message: string,
  headers?: Headers,
  history?: ConversationTurn[],
): Promise<ToolExecutionResult> {
  const query = buildSearchQuery(message, history);

  const ctx = await getUserContext(userId, {
    capabilities: ["web.search"],
    headers,
  });

  const result: WebSearchToolResponse = await executeWebSearch(ctx, query);

  const metadata: ToolMetadata = {
    tool: "web_search",
    provider: result.success ? result.provider : "brave_search",
    realtime: true,
    location: null,
  };

  if (result.success) {
    return {
      executed: true,
      toolId: "web_search",
      text: result.formatted,
      metadata,
      raw: result,
    };
  }

  return {
    executed: true,
    toolId: "web_search",
    text: result.error,
    metadata,
    raw: result,
  };
}

/**
 * Execute the web search a text-lane reply ANNOUNCED but never ran
 * (Defect A completion guard in the messages route). The query is
 * rebuilt from the user's original message — never from the model's
 * narration — using the same deterministic search path as the fast
 * path. Callers must check `raw.success`: executeWebSearchTool reports
 * `executed: true` even when the provider failed (its text is then the
 * provider error), and only a successful result may replace the
 * narration as the turn's answer.
 */
export async function executeAnnouncedWebSearch(
  userId: string,
  message: string,
  options?: { headers?: Headers; history?: ConversationTurn[] },
): Promise<ToolExecutionResult> {
  return executeWebSearchTool(userId, message, options?.headers, options?.history);
}

/**
 * Executes the agent-browser one-shot screenshot for a user.
 * Honest by design: every failure (beta gate, missing API key, bad URL,
 * navigation failure) returns the real cause as text — never an image.
 * On success the screenshot is embedded as a data URL; the Studio client
 * already routes data:image message content to the Media tab.
 */
async function executeBrowserScreenshotTool(
  userId: string,
  message: string,
): Promise<ToolExecutionResult> {
  const metadata: ToolMetadata = {
    tool: "browser_screenshot",
    provider: "browserbase",
    realtime: true,
    location: null,
  };

  const rawUrl = extractScreenshotUrl(message);
  if (!rawUrl) {
    return {
      executed: true,
      toolId: "browser_screenshot",
      text: 'Which site should I screenshot? Send a URL, like "screenshot example.com".',
      metadata,
    };
  }

  const result = await runOneShotScreenshot(userId, rawUrl);
  if (!result.ok || !result.screenshotDataUrl) {
    return {
      executed: true,
      toolId: "browser_screenshot",
      text: result.message,
      metadata,
    };
  }

  const label = result.pageTitle
    ? `${result.url} ("${result.pageTitle}")`
    : result.url;
  return {
    executed: true,
    toolId: "browser_screenshot",
    text:
      `Here's a snapshot of ${label} — captured just now (a snapshot, not a live view):\n\n` +
      `![screenshot of ${result.url}](${result.screenshotDataUrl})`,
    metadata,
  };
}
