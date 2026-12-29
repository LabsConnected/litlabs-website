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
  executeWebFetchContent,
  type WebSearchToolResponse,
  type WebFetchToolResponse,
} from "./web-search-tool";
import { extractOfficialStoreHoursEvidence } from "./store-hours-official-page";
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
import type { ConversationTurn } from "./turn-resolver";
import {
  detectIncompleteSearchAsk,
  incompleteSearchClarification,
} from "./search-intent";
import {
  countryNameFor,
  knownRegionPhrase,
  leadingStripEarnsPlace,
  splitPlacePhrase,
  type ExplicitPlace,
} from "./place-region";

export type { ExplicitPlace };

/* ── Types ──────────────────────────────────────────────────────── */

export type ToolId = "weather" | "time" | "web_search" | "web_fetch" | "browser_screenshot" | "clarify" | "none";

/* ── Explicit location extraction ──────────────────────────────── */

/**
 * Extracts an explicit place from a weather-related message.
 * Matches patterns like "weather in Grand Haven", "weather like in
 * Spring Lake Michigan", "temperature in 49456".
 */
export function extractExplicitPlace(message: string): ExplicitPlace | null {
  const lower = message.toLowerCase();
  if (!WEATHER_KEYWORDS.some((kw) => lower.includes(kw))) return null;

  // Unicode place names and stated ZIPs are place tokens too
  // (round-2 claim 2): "Tromsø", "São Paulo", "32501, Florida",
  // "Florida 32501" all capture whole; splitPlacePhrase owns the
  // city/region/country reading and the forecast terminators.
  const token = String.raw`(?:[\p{L}][\p{L}\p{M}'’-]*|\d{5}(?:-\d{4})?)`;
  const capture = `(${token}(?:[\\s,]+${token}){0,4})`;
  const patterns = [
    new RegExp(
      String.raw`\b(?:weather|temperature|forecast|rain|snow|wind|humidity|umbrella)\b[^.!?]*?\b(?:in|for|at|near)\s+` +
        capture,
      "iu",
    ),
    new RegExp(
      String.raw`\b(?:how hot|how cold|is it hot|is it cold|is it raining|is it snowing)\b[^.!?]*?\b(?:in|at)\s+` +
        capture,
      "iu",
    ),
    new RegExp(
      String.raw`\b(?:what's|whats|what is)\s+(?:the\s+)?weather\b[^.!?]*?\b(?:in|like in|for|at)\s+` +
        capture,
      "iu",
    ),
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1]) {
      const place = splitPlacePhrase(match[1]);
      if (place) return place;
    }
  }

  return null;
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
  const trimmed = message.trim().replace(/[?.!]+$/, "").trim();
  if (!trimmed || trimmed.length > 60) return null;
  if (NON_PLACE_ANSWERS.has(trimmed.toLowerCase())) return null;
  // A question is a new topic, not an answer.
  if (/\?/.test(message)) return null;
  if (/\b(what|why|how|when|where|who|can|could|please|tell|show|build|make|change|read)\b/i.test(trimmed)) {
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

  if (trimmed.split(/[\s,]+/).filter(Boolean).length > 6) return null;
  // Comma structure wins (R12): explicit comma slots are
  // city/region/country (R9) and the first slot is the city —
  // "Victoria, BC", "Peru, Indiana", "Mexico, Missouri" must
  // never flatten into words for the leading-label strip to
  // eat. Leading stripping below is comma-free spoken order
  // only ("Michigan Spring Lake Michigan").
  if (trimmed.includes(",")) return splitPlacePhrase(trimmed);

  const zip = trimmed.match(/\b(\d{5})(?:-\d{4})?\b/);
  const words = trimmed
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
    const stated = countryNameFor(phrase);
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
  const last = history[history.length - 1];
  if (last.role !== "assistant") return null;
  const tool = last.content.includes(WEATHER_CITY_ASK)
    ? "weather"
    : last.content.includes(TIME_CITY_ASK)
      ? "time"
      : null;
  if (!tool) return null;
  const place = parsePlaceAnswer(message);
  if (!place) return null;
  // Completing the ask answers the question that was asked
  // (claim 2): the pending user question's weather type and day
  // offset ride along — "weather tomorrow?" + a city is tomorrow's
  // forecast, never current weather.
  const pending = history[history.length - 2];
  const pendingText =
    pending?.role === "user" ? pending.content : "";
  return {
    tool,
    place,
    weatherType: detectWeatherIntent(pendingText) ?? "current",
    weatherDayOffset: extractWeatherDayOffset(pendingText),
  };
}

/**
 * Extracts a place from conversation history by scanning prior
 * user messages for explicit city mentions in weather context, and
 * for bare place answers to a city ask. Used for follow-ups like
 * "What about tomorrow?" after "weather in Grand Haven".
 */
function extractPlaceFromHistory(history: ConversationTurn[]): ExplicitPlace | null {
  const recent = history.slice(-6);
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (turn.role !== "user") continue;
    const explicit = extractExplicitPlace(turn.content);
    if (explicit) return explicit;
    const prev = recent[i - 1];
    if (prev?.role === "assistant" && prev.content.includes(WEATHER_CITY_ASK)) {
      const answered = parsePlaceAnswer(turn.content);
      if (answered) return answered;
    }
  }
  return null;
}

export interface ToolMetadata {
  tool: ToolId;
  provider: string;
  realtime: boolean;
  location: string | null;
  /** Live-check target (query/URL) when location does not identify it. */
  target?: string | null;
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

const WEATHER_KEYWORDS = [
  "weather",
  "temperature",
  "forecast",
  "rain",
  "snow",
  "wind",
  "humidity",
  "what should i wear",
  "how hot",
  "how cold",
  "is it hot",
  "is it cold",
  "umbrella",
];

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
  const lower = message.toLowerCase();
  if (!WEATHER_KEYWORDS.some((kw) => lower.includes(kw))) return null;

  // Refine: "forecast" or "tomorrow" or "this week" → daily
  if (lower.includes("forecast") || lower.includes("tomorrow") || lower.includes("this week") || lower.includes("week")) {
    return "daily";
  }
  // "hourly" or "next few hours" → hourly
  if (lower.includes("hourly") || lower.includes("next few hours") || lower.includes("rest of the day")) {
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
  /\b(?:can|could)\s+you\s+(?:search|google|look\s+(?:it\s+|this\s+|that\s+)?up|online|find)\b/i,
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
/**
 * Explicit LOCAL source scope (PR #1378 round 3 audit): "look this up
 * in the project files", "search the codebase", "check in my docs".
 * The named source wins over generic look-up/search verbs — only an
 * explicit WEB directive (web/internet/online/google) overrides it.
 * Matrix: look up online = web; look up in project = local; search
 * the web for X = web even if X mentions project files.
 */
export function hasLocalScopeLookup(message: string): boolean {
  return (
    /\b(?:in|from|inside|within|through)\s+(?:the\s+|my\s+|this\s+|our\s+)?(?:project(?:\s+files?)?|codebase|repo(?:sitory)?|workspace|files?|code|docs?|documentation|memory|brain|notes?)\b/i.test(message) ||
    /\b(?:search|look(?:\s+\w+)?\s+up|check|find|grep)\b[^?]*\b(?:project\s+files?|codebase|repository)\b/i.test(message)
  );
}

const EXPLICIT_WEB_DIRECTIVE =
  /\b(?:search\s+(?:the\s+)?(?:web|internet|online)|web\s+search|google\b|online|on\s+the\s+(?:web|internet))\b/i;

export function detectExplicitWebSearchIntent(message: string): boolean {
  if (hasLocalScopeLookup(message) && !EXPLICIT_WEB_DIRECTIVE.test(message)) {
    return false;
  }
  // "hours for" is an explicit-search pattern, but planning / website-edit /
  // Studio-UI hours questions are not searches ("How many hours for this
  // project?"). A real search directive still wins.
  if (
    isNonSearchHoursQuestion(message) &&
    !/\b(search|google|look\s+(?:it\s+|this\s+|that\s+)?up|online)\b/i.test(message)
  ) {
    return false;
  }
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

/**
 * Store/business hours are live facts (Larry, 2026-12-26: "what time
 * does Best Buy open tomorrow" fell through to the free model lanes,
 * which failed the whole turn instead of searching). Route them to
 * web search deterministically, like weather/time.
 */
/**
 * Hours questions that are NOT store-hours lookups (PR #1378 review):
 * planning estimates ("How many hours for a simple one-page website?"),
 * website-content edits ("Change the business hours for my website"),
 * and Studio UI ("When does the preview open?").
 */
// Physical "site" compounds (round 9): a construction/job/work/
// building/vaccination/testing site is a place, and a site office is
// the physical office at one — never the user's website, even with a
// possessive ("our construction site"). A digital noun right after
// the phrase ("our construction site page") names an artifact about
// the place instead, so it is excluded here and handled below.
const PHYSICAL_SITE_PHRASE =
  /\b(?:(?:vaccination|testing|construction|job|work|building)\s+site|site\s+office)\b(?!\s+(?:page|website|web\s?site|homepage|app)\b)/;
const PHYSICAL_FACILITY = new RegExp(
  `${PHYSICAL_SITE_PHRASE.source}|\\b(?:clinic|library|store|shop|restaurant|cafe|museum|park|office|pharmacy|school|church|gym|pool|cent(?:er|re)|station|airport|hospital|market|branch|location|facility|building|salon|bakery|diner|bar|hotel|motel|theat(?:er|re)|cinema|bank|post\\s+office|fire\\s+station|police\\s+station)\\b`,
);

export function isNonSearchHoursQuestion(message: string): boolean {
  const lower = message.toLowerCase().replace(/\bhome\s?page\b/g, "homepage");
  // Hard non-search classes first: planning estimates, timesheets,
  // content edits, and unambiguous Studio-UI artifacts.
  if (
    /\bhow many hours\b/.test(lower) ||
    /\bhow long\b[^?]*\b(take|build|make|create|develop|design)\b/.test(lower) ||
    /\b(change|update|edit|set|add|remove|fix)\b[^?]*\bhours\b/.test(lower) ||
    // Modal edit intent with hours named first (round 6): "What
    // hours should I set for my store on my website?" is a Studio
    // edit, not a lookup. Non-modal "hours are set for the library"
    // still searches below. Presentation verbs (show/list/display)
    // are edits only with publishing intent (round 7): first-person under any modal
    // ("What hours can we list for our store on the homepage?") or an
    // explicit digital target ("show on my store page"). Reporting
    // an external place's hours ("What hours do you show for Best
    // Buy tomorrow?") is a lookup.
    /\bhours\b[^?]*\b(?:should|do|can|could|would)\s+(?:i|we|you)\s+(?:set|put|change|update|edit|add|use)\b/.test(lower) ||
    /\bhours\b[^?]*\b(?:should|do|can|could|would)\s+(?:i|we)\s+(?:show|list|display)\b/.test(lower) ||
    /\bhours\b[^?]*\b(?:should|do|can|could|would)\s+(?:i|we|you)\s+(?:show|list|display)\b[^?]*\b(?:on|in)\s+(?:my|our|the|this)\s+(?:[a-z'-]+\s+){0,2}?(?:website|web\s?site|homepage|page|app|site|project)\b/.test(lower) ||
    /\bhours\b[^?]*\bshould\s+be\s+(?:on|in|for)\b[^?]*\b(?:website|web\s?site|homepage|page|app|site)\b/.test(lower) ||
    /\bwhen\s+(?:you|i|we)\s+(?:open|close)\b/.test(lower) ||
    /\b(?:i|we)\s+worked\b[^?]*\bhours\b/.test(lower) ||
    /\bhours\b[^?]*\b(?:timesheet|worked)\b/.test(lower) ||
    /\btimesheet\b/.test(lower) ||
    /\b(preview|board|chat|panel|window|button|deploy|terminal|files?|code)\b[^?]*\b(open|opens|close|closes)\b/.test(lower) ||
    /\b(open|close)\b[^?]*\b(preview|board|panel|window|terminal)\b/.test(lower)
  ) {
    return true;
  }
  // Digital-artifact subject adjacency (round 6): the artifact noun
  // directly carries the open/close/launch verb — "my store page
  // open", "the library app close", "feature go live" — or the hours
  // are FOR the artifact ("hours on Sunday for my store page"). This
  // must run BEFORE source attribution: a day qualifier ("What time
  // on Sunday does my store page open?") otherwise lets the
  // attribution pattern consume "on Sunday ... page" and hide the
  // artifact subject. Attribution digital nouns carry no such verb
  // ("according to its website"), so real lookups still search.
  const adjacency = lower.match(
    /\b(?:homepage|page|website|web\s?site|app|feature|project)\s+(?:go\s+)?(?:open|opens|close|closes|launch|launches|live)\b/,
  );
  if (
    // "registration in its app open" — the app is a location for an
    // external feature, not the subject; attribution below searches.
    // Own-app state is handled by the my/our block after this.
    (adjacency?.index !== undefined &&
      !/\b(?:in|on)\s+(?:its|their)\s*$/.test(lower.slice(0, adjacency.index))) ||
    // Hours FOR the artifact: the artifact noun is the object of
    // "for" ("hours for my shop page"). A longer for-phrase ending
    // in a source clause ("hours for the library on its contact
    // page", round 7) names the place first and the page only as
    // where its hours are reported — attribution below searches.
    /\bhours\b[^?]*\bfor\s+(?:(?:my|our|the|this)\s+)?(?:[a-z'-]+\s+){0,2}?(?:homepage|page|app|feature|project)\b/.test(lower)
  ) {
    return true;
  }
  // Physical-site phrase vs own artifact (rounds 9-10): the phrase
  // alone does not decide — the SUBJECT does. "Our construction site
  // open" is a place that opens and searches, but "the job site
  // signup form on our website still open" asks about a feature on
  // the user's own artifact and stays in Studio. Order: feature /
  // hours located on the own artifact first, then the place as
  // subject, then generic own-artifact state, then any remaining
  // physical phrase.
  // Bare "site" is digital only when it is not the noun of a
  // physical compound: "hours on our site" stays in Studio, but
  // "hours on our construction site" and "registration on our
  // vaccination site" name places and search (round 11).
  const OWN_ARTIFACT =
    "(?:app|website|web\\s?site|homepage|page|project|(?:(?<!vaccination\\s)(?<!testing\\s)(?<!construction\\s)(?<!job\\s)(?<!work\\s)(?<!building\\s)site(?!\\s+office\\b)))";
  const FEATURE =
    "(?:signup|sign-up|registration|enrollment|appointment|booking|application|form)";
  // Feature located on the own artifact, either order: "signup form
  // on our website", "registration for our construction site close
  // on our website", "on our website, is the registration form
  // open". Their/its artifacts never match the my/our possessive.
  if (
    new RegExp(
      `\\b${FEATURE}\\b[^?]*\\b(?:in|on)\\s+(?:my|our)\\s+(?:[a-z'-]+\\s+){0,2}?${OWN_ARTIFACT}\\b`,
    ).test(lower) ||
    new RegExp(
      `\\b(?:in|on)\\s+(?:my|our)\\s+(?:[a-z'-]+\\s+){0,2}?${OWN_ARTIFACT}\\b[^?]*\\b${FEATURE}\\b[^?]*\\b(?:open|opens|close|closes|live|hours)\\b`,
    ).test(lower) ||
    // Hours shown on the own artifact, either order: "hours listed
    // for the job site signup on our website", "on our homepage,
    // what hours are shown for our construction site". An explicit
    // source clause ("hours for our construction site according to
    // our website") has no in/on location and still searches below.
    new RegExp(
      `\\bhours\\b[^?]*\\b(?:in|on)\\s+(?:my|our)\\b[^?]*${OWN_ARTIFACT}\\b`,
    ).test(lower) ||
    new RegExp(
      `\\b(?:in|on)\\s+(?:my|our)\\s+(?:[a-z'-]+\\s+){0,2}?${OWN_ARTIFACT}\\b[^?]*\\bhours\\b`,
    ).test(lower)
  ) {
    return true;
  }
  // Place as subject: the physical phrase itself carries the
  // open/close verb (allowing still/now/will/is between), or the
  // hours are FOR the place with no own-artifact location above.
  // This beats generic own-artifact state so a reporting source
  // ("what time does our website say our construction site opens",
  // "on our website, what time does our construction site open")
  // still searches.
  if (
    new RegExp(
      `${PHYSICAL_SITE_PHRASE.source}\\s+(?:(?:still|now|will|is|are|actually|really|going\\s+to)\\s+){0,3}(?:open|opens|opening|close|closes|closing|hours)\\b`,
    ).test(lower) ||
    new RegExp(
      `\\bhours\\b[^?]*\\bfor\\s+(?:(?:my|our|the|this)\\s+)?(?:[a-z'-]+\\s+){0,2}?${PHYSICAL_SITE_PHRASE.source}`,
    ).test(lower)
  ) {
    return false;
  }
  // Own-artifact state (round 8): a feature inside the user's own
  // app/site being open or closed ("Is registration in my app still
  // open today?") is Studio state. This must run BEFORE source
  // attribution, which otherwise reads "in my app" as a reporting
  // source and searches. An explicit source clause ("according to
  // my app, when does Best Buy open?") is excluded and still
  // searches via attribution below. A match whose artifact noun is
  // the "site" of a physical compound ("our construction site
  // open", "our site office open") names the place, not the
  // website, so it never counts as own-artifact state.
  const ownArtifactMatches = lower.matchAll(
    /\b(?:my|our)\s+(?:([a-z'-]+)\s+)?(?:([a-z'-]+)\s+)?(app|website|web\s?site|homepage|page|site|project|feature)\b[^?]*\b(?:open|opens|close|closes|live|hours)\b/g,
  );
  for (const match of ownArtifactMatches) {
    const [, firstWord, secondWord, artifact] = match;
    const modifier = secondWord ?? firstWord;
    const isPhysicalSiteArtifact =
      artifact === "site" &&
      (/\b(?:vaccination|testing|construction|job|work|building)$/.test(
        modifier ?? "",
      ) ||
        /^\s+office\b/.test(lower.slice(match.index + match[0].indexOf("site") + 4)));
    if (
      !isPhysicalSiteArtifact &&
      !/\b(?:according to|per)\s*$/.test(lower.slice(0, match.index))
    ) {
      return true;
    }
  }
  // Any remaining physical phrase is a place until proven digital
  // (round 9): "opening hours at our construction site" searches.
  if (PHYSICAL_SITE_PHRASE.test(lower)) return false;
  // Source attribution (round 5): "What time does the library open
  // according to its website?" — the website only REPORTS the hours;
  // the place opens. When the digital noun appears only inside an
  // attribution clause (according to / on / from ... website/page/app)
  // and the subject before it names no digital artifact, this is a
  // live-fact lookup, not a Studio question. Hard classes above
  // (edits, planning, preview) still win.
  const attribution = lower.match(
    /\b(?:according to|per|on|from|in)\b[^?]*\b(?:website|web\s?site|homepage|page|app)\b/,
  );
  if (
    attribution?.index !== undefined &&
    !/\b(?:homepage|page|website|web\s?site|app|feature|project)\b/.test(
      lower.slice(0, attribution.index),
    )
  ) {
    return false;
  }
  // Digital-artifact subject (round 4): a facility word MODIFYING a
  // page/website/app/feature/project names the artifact, not the
  // place — "When does my store page open?", "library app hours",
  // "clinic website launch" are Studio questions. This must run
  // BEFORE the physical override, or "store" steals the turn into
  // web search. A bare facility ("when does the store open") has no
  // digital noun and still searches below.
  if (
    /\b(?:homepage|page|website|app|feature|project)\b[^?]*\b(open|opens|close|closes|launch|live|hours)\b/.test(lower) ||
    /\bhours\b[^?]*\b(?:homepage|page|website|app|feature|project)\b/.test(lower) ||
    /\b(?:open|close|launch)\b[^?]*\b(?:homepage|page|website|app|feature|project)\b/.test(lower)
  ) {
    return true;
  }
  // Physical place override (round 3): "the Northside vaccination
  // site", "the library", "construction site" are live-fact lookups,
  // never Studio artifacts — even though "site" also names a website.
  if (PHYSICAL_FACILITY.test(lower)) return false;
  return (
    /\bhours\b[^?]*\b(my|the|this)\s+(website|homepage|page|project|app)\b/.test(lower) ||
    // "site" is digital only with digital context: possessive, launch
    // verbs, or web vocabulary. Bare "the site open tomorrow" is a
    // place until proven digital.
    /\bhours\b[^?]*\bmy\s+(?:web)?site\b/.test(lower) ||
    /\b(my|our)\s+(?:web)?site\b[^?]*\b(open|opens|close|closes|launch|live)\b/.test(lower) ||
    /\b(?:web)?site\b[^?]*\b(?:go(?:es)?\s+live|launch(?:es)?|deploy(?:s|ed)?|publish(?:es|ed)?)\b/.test(lower) ||
    /\b(homepage|page|website|app|feature|project)\b[^?]*\b(open|opens|close|closes)\b/.test(lower)
  );
}

export function detectStoreHoursIntent(message: string): boolean {
  const lower = message.toLowerCase();
  if (isNonSearchHoursQuestion(message)) return false;
  if (/\b(code|function|bug|error|build|deploy|component|typescript|python|node)\b/.test(lower)) return false;
  return (
    /\b(what time|when)\b[^?]*\b(open|opens|opening|close|closes|closing)\b/.test(lower) ||
    /\b(hours|opening hours|business hours)\b[^?]*\b(for|at|of)\b/.test(lower) ||
    // Possessive: "What are Best Buy's hours today?"
    /['’]s\s+(?:opening\s+|business\s+)?hours\b/.test(lower) ||
    // Fragment: "Best Buy hours tomorrow" / "library hours today"
    /\bhours\b[^?]*\b(today|tomorrow|tonight|now|this weekend)\b/.test(lower) ||
    /\bis\b[^?]*\bopen\b[^?]*\b(now|today|tomorrow|tonight)\b/.test(lower) ||
    // Follow-up: "What time does it close that day?"
    /\bwhat time does it\b[^?]*\b(open|close)\b/.test(lower)
  );
}


export type StoreHoursTurn =
  | { kind: "clarify"; business: string; dateLabel: string; text: string }
  | { kind: "search"; business: string; place: string; dateLabel: string; query: string; ask: "open" | "close" | "hours"; weekday: string | null };

const STORE_DAY_WORDS = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"];
const STORE_MONTHS: Record<string, number> = { january:0,jan:0,february:1,feb:1,march:2,mar:2,april:3,apr:3,may:4,june:5,jun:5,july:6,jul:6,august:7,aug:7,september:8,sep:8,sept:8,october:9,oct:9,november:10,nov:10,december:11,dec:11 };
const US_STATES: Record<string,string> = { alabama:"AL",alaska:"AK",arizona:"AZ",arkansas:"AR",california:"CA",colorado:"CO",connecticut:"CT",delaware:"DE","district of columbia":"DC",florida:"FL",georgia:"GA",hawaii:"HI",idaho:"ID",illinois:"IL",indiana:"IN",iowa:"IA",kansas:"KS",kentucky:"KY",louisiana:"LA",maine:"ME",maryland:"MD",massachusetts:"MA",michigan:"MI",minnesota:"MN",mississippi:"MS",missouri:"MO",montana:"MT",nebraska:"NE",nevada:"NV","new hampshire":"NH","new jersey":"NJ","new mexico":"NM","new york":"NY","north carolina":"NC","north dakota":"ND",ohio:"OH",oklahoma:"OK",oregon:"OR",pennsylvania:"PA","rhode island":"RI","south carolina":"SC","south dakota":"SD",tennessee:"TN",texas:"TX",utah:"UT",vermont:"VT",virginia:"VA",washington:"WA","west virginia":"WV",wisconsin:"WI",wyoming:"WY" };

const CA_PROVINCES: Record<string,string> = { alberta:"AB","british columbia":"BC",manitoba:"MB","new brunswick":"NB","newfoundland and labrador":"NL","nova scotia":"NS","northwest territories":"NT",nunavut:"NU",ontario:"ON","prince edward island":"PE",quebec:"QC",saskatchewan:"SK",yukon:"YT" };

function hasStoreDateWord(message: string): boolean {
  return /\b(today|tomorrow|tonight|day after tomorrow|this weekend|christmas|new year|thanksgiving|halloween|independence day|fourth of july|sunday|monday|tuesday|wednesday|thursday|friday|saturday|january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(message);
}

function storeHoursDate(message: string, now: Date, timeZone: string): { label: string; queryDate: string; weekday: string | null } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", weekday: "long" }).formatToParts(now);
  const get=(t:string)=>parts.find(x=>x.type===t)?.value ?? "";
  const base = new Date(Date.UTC(Number(get("year")), Number(get("month"))-1, Number(get("day"))));
  const lower=message.toLowerCase();
  const fmt=(target:Date)=>({
    label:target.toLocaleDateString("en-US",{weekday:"long",month:"long",day:"numeric",year:"numeric",timeZone:"UTC"}),
    queryDate:target.toLocaleDateString("en-US",{weekday:"long",month:"long",day:"numeric",year:"numeric",timeZone:"UTC"}).replace(/,/g,""),
    weekday:target.toLocaleDateString("en-US",{weekday:"long",timeZone:"UTC"}),
  });
  if (/\bthis weekend\b/.test(lower)) {
    const sat=new Date(base.getTime()+((6-base.getUTCDay()+7)%7)*86400000);
    const sun=new Date(sat.getTime()+86400000);
    const s=fmt(sat), u=fmt(sun);
    return { label:`this weekend (${s.label} - ${u.label})`, queryDate:`this weekend Saturday ${s.queryDate} Sunday ${u.queryDate}`, weekday:null };
  }
  const explicit=lower.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*(\d{4}))?\b/);
  if (explicit) {
    let year=explicit[3]?Number(explicit[3]):base.getUTCFullYear();
    let target=new Date(Date.UTC(year,STORE_MONTHS[explicit[1]],Number(explicit[2])));
    if(!explicit[3] && target.getTime()<base.getTime()-86400000) target=new Date(Date.UTC(++year,STORE_MONTHS[explicit[1]],Number(explicit[2])));
    return fmt(target);
  }
  const holiday=(month:number,day:number)=>{
    let target=new Date(Date.UTC(base.getUTCFullYear(),month,day));
    if(target.getTime()<base.getTime()-86400000) target=new Date(Date.UTC(base.getUTCFullYear()+1,month,day));
    return fmt(target);
  };
  if(/\bchristmas eve\b/.test(lower)) return holiday(11,24);
  if(/\bchristmas( day)?\b/.test(lower)) return holiday(11,25);
  if(/\bnew year'?s eve\b/.test(lower)) return holiday(11,31);
  if(/\bnew year'?s day\b/.test(lower)) return holiday(0,1);
  if(/\b(independence day|fourth of july|july 4th)\b/.test(lower)) return holiday(6,4);
  if(/\bhalloween\b/.test(lower)) return holiday(9,31);
  if(/\bthanksgiving\b/.test(lower)) {
    const first=new Date(Date.UTC(base.getUTCFullYear(),10,1));
    const fourthThu=1+((4-first.getUTCDay()+7)%7)+21;
    return holiday(10,fourthThu);
  }
  let offset=0;
  if (/\bday after tomorrow\b/.test(lower)) offset=2;
  else if (/\btomorrow\b/.test(lower)) offset=1;
  else {
    const named=STORE_DAY_WORDS.findIndex(d=>new RegExp(`\\b${d}\\b`).test(lower));
    if (named>=0) offset=(named-base.getUTCDay()+7)%7;
  }
  return fmt(new Date(base.getTime()+offset*86400000));
}

// "Lake in the Hills" is one city; "Muskegon in the morning" is a
// city plus a time phrase. The connector reading wins only when the
// noun after "in the" is not a temporal or generic-facility word.
const STORE_IN_THE_NON_CITY_NOUNS = new Set([
  "morning","afternoon","evening","night","day","week","weekend","month","year","future","past",
  "summer","winter","spring","fall","autumn","area","neighborhood","neighbourhood","mall","store",
  "center","centre","building","parking","lot","meantime","end","beginning","middle","front","back",
]);
function isInTheCityConnector(words: string[], i: number): boolean {
  return i>0 && /^in$/i.test(words[i]) && /^the$/i.test(words[i+1] ?? "")
    && !!words[i+2] && !STORE_IN_THE_NON_CITY_NOUNS.has(words[i+2].toLowerCase())
    && !/^(?:open|opens|opening|close|closes|closing|hours|tomorrow|today|tonight|on|this|weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i.test(words[i+2]);
}
// Geographic suffixes that complete a city name: "Apple Valley" is
// one city, never host "Apple" + place "Valley" (and a bare-city
// reply "Apple Valley" to an Apple clarification is the city, not
// business + "Valley").
const STORE_GEOGRAPHIC_SUFFIX_WORDS = new Set([
  "valley","city","harbor","harbour","falls","springs","beach","park","heights",
  "grove","ridge","point","island","lake","hills","mountain","mountains","river",
  "creek","shore","shores","town","village","landing","crossing","junction","gap",
  "bay","way",
]);
function isGeographicSuffixRemainder(words: string[]): boolean {
  return words.length===1 && STORE_GEOGRAPHIC_SUFFIX_WORDS.has(words[0].toLowerCase());
}
// Schedule modifiers ride before "hours", never inside a city:
// "Best Buy Holiday Hours" names no branch, "Best Buy Muskegon
// Holiday Hours" places Muskegon. A region-pinned city keeps the
// name ("Holiday, Florida").
const STORE_SCHEDULE_MODIFIER_WORDS = new Set([
  "holiday","christmas","thanksgiving","easter","halloween","store","opening","closing","business","regular","special","main","usual",
]);
// Temporal adverbs ride beside the verb, never inside a city or
// business name: "in Muskegon usually open" places Muskegon.
const STORE_TEMPORAL_ADVERB_WORDS = new Set([
  "usually","typically","normally","generally","ordinarily","commonly",
]);
// Departments ride after a chain name in any casing and are part
// of the asked business: "walmart pharmacy" is not the main store.
const STORE_DEPARTMENT_PHRASES = [
  "auto care center","auto center","tire center","garden center","photo center","vision center","health clinic",
  "pharmacy","optical","vision","clinic","bakery","deli","salon","bank","fuel","garden","photo","tire","auto",
];
function departmentSuffixAfter(text: string, place?: string | null): string {
  const words=text.trim().split(/\s+/).filter(Boolean);
  // The place riding after the chain is not a department:
  // "Best Buy Garden City" places Garden City, it does not ask
  // about a Best Buy Garden department.
  const placeCity=(place ?? "").split(",")[0].trim().toLowerCase();
  if(placeCity && words.slice(0,placeCity.split(" ").length).map(w=>w.toLowerCase()).join(" ")===placeCity) return "";
  for(const phrase of STORE_DEPARTMENT_PHRASES){
    const pw=phrase.split(" ");
    if(words.slice(0,pw.length).map(w=>w.toLowerCase()).join(" ")!==phrase) continue;
    // A department word completed by a geographic suffix is a
    // city ("Garden Grove"), not a department. A real department
    // phrase ("garden center") already consumed both words.
    const next=words[pw.length]?.toLowerCase().replace(/[^a-z]/g,"");
    if(pw.length===1 && next && STORE_GEOGRAPHIC_SUFFIX_WORDS.has(next)) return "";
    return words.slice(0,pw.length).join(" ");
  }
  return "";
}
// A known chain riding at the head of a place phrase is the host
// store, not part of the city: "at Best Buy Muskegon" -> Muskegon.
// Multi-word hosts strip after any preposition (no city starts with
// "Best Buy"); single-word hosts only after "at", so a real city
// like "Target Lake" after "in" survives — and not even after "at"
// when the remainder is a geographic suffix ("at Apple Valley").
function stripKnownHostPrefix(city: string, prep: string): string | null {
  const words=city.split(/\s+/);
  const lower=words.map(w=>w.toLowerCase().replace(/’/g,"'"));
  if(STORE_KNOWN_BUSINESS_NAMES.has(lower.join(" "))) return null;
  const names=[...STORE_KNOWN_BUSINESS_NAMES].sort((a,b)=>b.split(" ").length-a.split(" ").length);
  for(const name of names){
    const nameWords=name.split(" ");
    if(words.length<=nameWords.length) continue;
    if(lower.slice(0,nameWords.length).join(" ")!==name) continue;
    if(nameWords.length===1 && prep!=="at") continue;
    if(nameWords.length===1 && isGeographicSuffixRemainder(words.slice(1))) continue;
    let rest=words.slice(nameWords.length);
    // A department or organization continuation is a longer
    // business name, not a city: "at Apple Federal Credit Union
    // in Fairfax" and "at Walmart Pharmacy in Muskegon" name no
    // place in the at-phrase; the later in-phrase does. But
    // "Federal Way" is a city: federal only continues an
    // organization name before an organization noun.
    if(departmentSuffixAfter(rest.join(" "))
      || /^(?:credit|union)$/i.test(rest[0])
      || (/^federal$/i.test(rest[0])
        && /^(?:credit|union|bank|reserve|building|plaza|express)$/i.test(rest[1] ?? ""))) return null;
    // "at Best Buy Outlet Muskegon": branch format is not the city.
    // "at Best Buy Outlet" alone still names no place.
    if(/^(?:supercenter|marketplace|market|store|stores|outlet|location|branch|express|center|centre)$/i.test(rest[0])) rest=rest.slice(1);
    if(!rest.length || STORE_KNOWN_BUSINESS_NAMES.has(rest.join(" ").toLowerCase())) return null;
    return rest.join(" ");
  }
  return city;
}

export function extractStoreHoursPlace(message: string): string | null {
  const address=message.match(/\b\d{1,6}\s+[A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3}\s+(?:Ave|Avenue|St|Street|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Pkwy|Parkway)\b/);
  if(address) return address[0];
  const zip=message.match(/\b\d{5}(?:-\\d{4})?\b/); if(zip) return zip[0];
  // An explicit preposition is the strongest place boundary in the
  // message, so it outranks the bare "city, region" guess below. The
  // bare pattern alone reads "Best Buy in Muskegon, Michigan" as city
  // "Best Buy in Muskegon" + region Michigan, which then makes the
  // formatter reject a genuine "Best Buy Muskegon, MI" result. Bare
  // answers with no preposition ("Muskegon, Michigan") still fall
  // through to the comma pattern.
  const placeRe=/\b(in|at|near)\s+([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,6})(?:\s*,\s*([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2}))?/gi;
  const matches: RegExpMatchArray[]=[];
  for(let mm=placeRe.exec(message); mm; mm=placeRe.exec(message)){ matches.push([mm[0],mm[2],mm[3],mm[1].toLowerCase()] as unknown as RegExpMatchArray); placeRe.lastIndex=mm.index+mm[1].length; }
  let m: RegExpMatchArray | undefined; let city="";
  for(const cand of matches){
    const words=cand[1].split(/\s+/);
    // A weekday/month word leading a multi-word place is part of the
    // city ("Friday Harbor"), not a date boundary. It only stops the
    // place when it stands alone or trails the city ("Muskegon Friday").
    const stopAt=words.findIndex((w,i)=>{
      if(i>0 && /^(?:in|at|near)$/i.test(w)) return !isInTheCityConnector(words,i);
      if(STORE_TEMPORAL_ADVERB_WORDS.has(w.toLowerCase())) return true;
      if(STORE_SCHEDULE_MODIFIER_WORDS.has(w.toLowerCase())) {
        if(i>0) return true;
        // A place-capable modifier right after the preposition is
        // the city when a verb or date follows ("in Holiday open
        // tomorrow" is Holiday, Florida); only a following
        // "hours"/"season" makes it a schedule phrase. A modifier
        // completed by a geographic suffix is likewise a place
        // ("in Business Bay open tomorrow"), never a schedule.
        const placeCapable=/^(?:holiday|christmas|thanksgiving|easter|halloween)$/i.test(w)
          || STORE_GEOGRAPHIC_SUFFIX_WORDS.has((words[i+1] ?? "").toLowerCase());
        if(!placeCapable) return true;
        if(/^(?:hours|season)$/i.test(words[i+1] ?? "")) return true;
        return false;
      }
      if(!/^(?:open|opens|opening|close|closes|closing|hours|tomorrow|today|tonight|on|this|weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i.test(w)) return false;
      const dateWord=STORE_DAY_WORDS.includes(w.toLowerCase()) || w.toLowerCase() in STORE_MONTHS;
      if(i===0 && dateWord && words.length>1 &&
        !/^(?:open|opens|opening|close|closes|closing|hours|tomorrow|today|tonight|on|this|weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i.test(words[1])) return false;
      return true;
    });
    const rawCity=(stopAt>=0 ? words.slice(0,stopAt) : words).join(" ").trim();
    if(!rawCity || /^(?:the|a|an|my|this|that|me|us|here|there|home)$/i.test(rawCity.split(/\s+/)[0])) continue;
    // "Geek Squad at Best Buy in Muskegon": the at-phrase names the
    // host store, the in-phrase names the place. A known business
    // after a preposition is never the city itself: with no later
    // place phrase ("Geek Squad at Best Buy") there is no place yet
    // and the turn clarifies instead of searching an unnamed branch.
    // A city riding after the host ("at Best Buy Muskegon, MI") is
    // the place.
    const c=stripKnownHostPrefix(rawCity,cand[3]);
    if(!c) continue;
    m=cand; city=c; break;
  }
  if(m) {
    let state: string | undefined=m[2]?.trim().replace(/[.?!]+$/,"");
    if(state) {
      // "in Muskegon, Michigan, on Friday": state capture stops at Michigan.
      state=state.replace(/\s+(?:on|tomorrow|today|tonight|open|opens|opening|close|closes|closing|hours|holiday|usually|typically|normally|generally|ordinarily|commonly|usual|main|sunday|monday|tuesday|wednesday|thursday|friday|saturday|this|weekend)\b.*$/i,"").trim();
      // Keep non-US regions (Toronto, Ontario / Paris, France) so the search
      // and formatter stay pinned to the right place; drop only date words.
      if(STORE_DAY_WORDS.includes(state.toLowerCase()) || state.toLowerCase() in STORE_MONTHS) state=undefined;
    }
    return state ? `${city}, ${state}` : city;
  }
  const trimmedPlace=message.trim().replace(/[.?!]+$/,"");
  const bare=/^(?:in|at|near)\b/i.test(trimmedPlace) ? null : trimmedPlace.match(/^([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,5})\s*,\s*([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2})$/);
  if(bare && !STORE_DAY_WORDS.includes(bare[2].toLowerCase()) && !(bare[2].toLowerCase() in STORE_MONTHS)) {
    const region=bare[2].toLowerCase();
    const capitalized=/^[A-Z]/.test(bare[1]) && /^[A-Z]/.test(bare[2]);
    const bareCity=stripKnownHostPrefix(bare[1],"in");
    if(bareCity && (capitalized || region in US_STATES || region in CA_PROVINCES || Object.values(US_STATES).includes(bare[2].toUpperCase()) || Object.values(CA_PROVINCES).includes(bare[2].toUpperCase()))) return `${bareCity}, ${bare[2]}`;
  }
  // No-preposition business + city in a direct hours ask: "Jack in
  // the Box Austin hours tomorrow", "Best Buy Muskegon hours". The
  // known business name is the boundary; the capitalized words
  // riding after it, before the hours/date words, are the place.
  // Business names match any casing; the city must be genuinely
  // capitalized, or "Geek Squad at Best Buy open tomorrow" reads
  // "at Best Buy" as the place instead of clarifying.
  if(/\b(?:hours|open|opens|opening|close|closes|closing)\b/i.test(message)) {
    const names=[...STORE_KNOWN_BUSINESS_NAMES].filter(n=>n.includes(" ")).sort((a,b)=>b.length-a.length)
      .map(n=>n.split("").map(c=>/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}]` : c==="'" ? "['’]" : c.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join(""));
    const m2=message.match(new RegExp(`\\b(?:${names.join("|")})\\s+([A-Z][A-Za-z.'-]*(?:\\s+[A-Z][A-Za-z.'-]*){0,2})(?:\\s*,\\s*([A-Za-z][A-Za-z.'-]*(?:\\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2}))?(?:\\s+(?:[Uu]sually|[Tt]ypically|[Nn]ormally|[Gg]enerally|[Oo]rdinarily|[Cc]ommonly|[Uu]sual))?\\s+(?:[Hh]ours|[Oo]pen|[Oo]pens|[Oo]pening|[Cc]lose|[Cc]loses|[Cc]losing|[Tt]oday|[Tt]omorrow|[Tt]onight|[Oo]n\\s+(?:[Ss]unday|[Mm]onday|[Tt]uesday|[Ww]ednesday|[Tt]hursday|[Ff]riday|[Ss]aturday))\\b`));
    if(m2 && !STORE_KNOWN_BUSINESS_NAMES.has(m2[1].toLowerCase())) {
      const cityWords=m2[1].split(/\s+/).filter(w=>!/^(?:hours|open|opens|close|closes|today|tomorrow|tonight)$/i.test(w)
        && !STORE_TEMPORAL_ADVERB_WORDS.has(w.toLowerCase()));
      if(cityWords.length>1 && /^(?:supercenter|marketplace|market|store|stores|outlet|location|branch|express|center|centre)$/i.test(cityWords[0])) cityWords.shift();
      // Trailing schedule/date words are not the city ("Muskegon
      // Holiday Hours", "Muskegon Sunday open"); stripping them all
      // ("Holiday Hours") names no place and clarifies.
      while(cityWords.length && (STORE_SCHEDULE_MODIFIER_WORDS.has(cityWords[cityWords.length-1].toLowerCase())
        || STORE_DAY_WORDS.includes(cityWords[cityWords.length-1].toLowerCase()))) cityWords.pop();
      // Region capture can swallow the verb ("Muskegon, MI open",
      // "Muskegon, Michigan hours"): keep only the region itself.
      let region: string | undefined=m2[2]?.trim().replace(/[.?!]+$/,"")
        .replace(/\s+(?:on|tomorrow|today|tonight|open|opens|opening|close|closes|closing|hours|holiday|usually|typically|normally|generally|ordinarily|commonly|usual|main|sunday|monday|tuesday|wednesday|thursday|friday|saturday|this|weekend)\b.*$/i,"").trim();
      if(region && (STORE_DAY_WORDS.includes(region.toLowerCase()) || region.toLowerCase() in STORE_MONTHS)) region=undefined;
      // City + region with no comma ("Muskegon Michigan hours",
      // "Austin Texas hours"): a trailing state/province name is
      // the region, not part of the city.
      if(!region && cityWords.length>1){
        for(const take of [2,1]){
          if(cityWords.length<=take) continue;
          // A state name completing the city is not a region:
          // "Port Washington" and "West New York" stay whole
          // instead of splitting to Port, Washington / West,
          // New York and verifying the wrong branch.
          if(cityWords.length-take===1
            && /^(?:port|west|east|north|south|new|fort|lake|mount|mt|saint|st|san|santa|grand|little|big|upper|lower|central)$/i.test(cityWords[0])) continue;
          const tail=cityWords.slice(-take).join(" ").toLowerCase();
          if(tail in US_STATES || tail in CA_PROVINCES){
            region=cityWords.splice(-take).join(" ");
            break;
          }
        }
      }
      if(cityWords.length
        && !/^(?:at|in|near|the)$/i.test(cityWords[0])
        && !/^(?:supercenter|marketplace|market|store|stores|outlet|location|branch|express|center|centre)$/i.test(cityWords[0])) {
        return region ? `${cityWords.join(" ")}, ${region}` : cityWords.join(" ");
      }
    }
  }
  return null;
}

function extractStoreBusiness(message: string, place: string | null): string {
  let text=message.replace(/[.?!]+$/,"").trim();
  // "What are the hours at Best Buy Muskegon tomorrow?": the chain
  // after "hours at" IS the asked business, not a host store to
  // strip. Only when no known business rides before "hours" —
  // "Geek Squad hours at Best Buy" asks about Geek Squad.
  const knownNamePattern=[...STORE_KNOWN_BUSINESS_NAMES].sort((a,b)=>b.length-a.length)
    .map(n=>n.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/'/g,"['’]")).join("|");
  // "Hours of/for Geek Squad at Best Buy" asks about Geek Squad;
  // the host after "at" must not win. A department riding after
  // the chain ("hours for walmart pharmacy") stays attached.
  // A known chain can be only the head of a longer business name
  // ("Apple Federal Credit Union", "Subway Sandwiches"): words
  // riding after it, before a preposition/date/schedule word, are
  // part of the name unless they are the place itself ("Best Buy
  // Muskegon", "Best Buy Garden City") or a branch format.
  const longerBusiness=(known: string, after: string): string => {
    // A possessive riding after the chain is grammar, not part
    // of a longer name ("Best Buy's hours").
    let rest=after.trim().replace(/^['’]s\b/i,"").trim();
    const dept=departmentSuffixAfter(rest, place);
    if(dept) rest=rest.slice(dept.length).trim();
    const placeCity=(place ?? "").split(",")[0].trim().toLowerCase();
    const continuation: string[] = [];
    for(const raw of rest.split(/\s+/).filter(Boolean)){
      const w=raw.replace(/[^A-Za-z'.-]/g,"");
      const lw=w.toLowerCase();
      if(!w
        || /^(?:in|at|near|on|this|weekend|today|tomorrow|tonight|now|open|opens|opening|close|closes|closing|hours|hour)$/i.test(lw)
        || /^(?:supercenter|marketplace|market|store|stores|outlet|location|branch|express|center|centre)$/i.test(lw)
        || STORE_SCHEDULE_MODIFIER_WORDS.has(lw)
        || STORE_TEMPORAL_ADVERB_WORDS.has(lw)
        || STORE_DAY_WORDS.includes(lw)
        || lw in STORE_MONTHS) break;
      continuation.push(w);
    }
    const base=dept ? `${known} ${dept}` : known;
    if(!continuation.length) return base;
    const contLower=continuation.join(" ").toLowerCase();
    if(placeCity && (contLower===placeCity || contLower.startsWith(`${placeCity} `)
      || `${known.toLowerCase()} ${contLower}`===placeCity)) return base;
    return `${base} ${continuation.join(" ")}`;
  };
  const hoursOf=text.match(new RegExp(`\\bhours?\\s+(?:of|for)\\s+(?:the\\s+)?(${knownNamePattern})\\b`,"i"));
  if(hoursOf?.index!==undefined) {
    return longerBusiness(hoursOf[1], text.slice(hoursOf.index+hoursOf[0].length));
  }
  const hoursAt=text.match(new RegExp(`\\bhours?\\b[^?]*?\\bat\\s+(?:the\\s+)?(${knownNamePattern})\\b`,"i"));
  if(hoursAt?.index!==undefined
    && !new RegExp(`\\b(?:${knownNamePattern})\\b`,"i").test(text.slice(0,hoursAt.index))) {
    return longerBusiness(hoursAt[1], text.slice(hoursAt.index+hoursAt[0].length));
  }
  if(place) {
    const esc=place.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    text=text.replace(new RegExp(`\\b(?:in|at|near)\\s+${esc}`,"i")," ").replace(new RegExp(`^${esc}$`,"i")," ");
  }
  text=text.replace(/\b\d{1,6}\s+[A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3}\s+(?:Ave|Avenue|St|Street|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Pkwy|Parkway)\b/g," ");
  // A host store after at/in is not the asked business: "Geek Squad
  // at Best Buy Muskegon" asks about Geek Squad, "Apple at Best Buy"
  // asks about Apple. The place phrase was already removed above, so
  // a known chain still riding after at/in is the host.
  const hostNames=[...STORE_KNOWN_BUSINESS_NAMES].sort((a,b)=>b.length-a.length)
    .map(n=>n.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/'/g,"['’]"));
  text=text.replace(new RegExp(`\\b(?:at|in)\\s+(?:${hostNames.join("|")})(?=\\s|$)`,"gi")," ");
  // Possessive-s is part of some brand names (Trader Joe's,
  // McDonald's, Lowe's) and grammar in others (Best Buy's hours).
  // Keep it only when the full name is a known brand.
  const stripPossessive=(name:string)=>{
    const trimmed=name.trim();
    if(!/['’]s$/i.test(trimmed)) return trimmed;
    return STORE_KNOWN_BUSINESS_NAMES.has(trimmed.toLowerCase().replace(/’/g,"'"))
      ? trimmed : trimmed.replace(/['’]s$/i,"");
  };
  // A known chain name still in the text (host already stripped
  // above) is the asked business: "Jack in the Box Austin hours"
  // is Jack in the Box, not the capitalized phrase "Box Austin".
  const knownInText=text.match(new RegExp(`\\b(?:${knownNamePattern})\\b`,"i"));
  if(knownInText?.index!==undefined) {
    return longerBusiness(stripPossessive(knownInText[0]), text.slice(knownInText.index+knownInText[0].length));
  }
  const phrases=text.match(/[A-Z][A-Za-z'.]*(?:\s+(?:[A-Z][A-Za-z'.]*|&))+/g) ?? [];
  const cleaned=phrases.map(x=>{
      let phrase=stripPossessive(x.replace(/^(?:What Time Does|When Does|What Are|What|When|How|I Mean The|I Mean|The)\s+/i,"")).trim();
      // A city riding after the business with no preposition is
      // the place, not part of the name ("Joe's Pizza Muskegon").
      if(place && phrase.toLowerCase().endsWith(` ${place.split(",")[0].toLowerCase()}`)) {
        phrase=phrase.slice(0,-place.split(",")[0].length).trim();
      }
      return phrase;
    })
    .filter(x=>x.length>2 && !STORE_DAY_WORDS.includes(x.toLowerCase()) && !/^(?:Is It|What Time|When Does)$/i.test(x));
  if(cleaned.length) return cleaned.sort((a,b)=>b.length-a.length)[0];
  const stripped=stripPossessive(text.replace(/^(?:what time does|when does|what are|what is|is|i mean the|i mean|the)\s+/i,"")
    .replace(/\b(?:open|opens|opening|close|closes|closing|hours|today|tomorrow|tonight|now|this weekend)\b.*$/i,"")
    .replace(/\s+(?:on\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i,"")
    .replace(/[\s.?!]+$/,"").trim());
  return stripped && !/^(?:it|that|this)$/i.test(stripped) ? stripped : "that store";
}

const STORE_FRAGMENT_ACTION_WORDS = new Set([
  "google","search","find","list","show","check","look","browse","tell","give","get","fetch","pull","open",
]);
const STORE_FRAGMENT_PREDICATE_WORDS = new Set([
  "is","are","was","were","has","have","had","hiring","hires","hire","sells","sell","sold",
  "offers","offer","carries","carry","stocks","stock","provides","provide","makes","make",
  "does","do","did","can","could","will","would","should","opens","closes",
]);
const STORE_FRAGMENT_NON_PLACES = new Set([
  "src","app","apps","component","components","file","files","project","projects","workspace",
  "code","repo","repository","directory","folder","index","main","public","lib","library",
]);

function parseStoreHoursFragment(message: string): { business: string; place: string } | null {
  // Every preposition is a candidate boundary, because both sides
  // can carry one: "Costco in Lake in the Hills" keeps the
  // connector city whole (first boundary), while "Jack in the Box
  // in Austin" keeps the connector business whole (second). A
  // known business name wins; otherwise the first valid boundary.
  const text=message.trim().replace(/[.?!]+$/,"").replace(/^the\s+/i,"");
  const candidates: Array<{ business: string; place: string; known: boolean }> = [];
  for(const prep of text.matchAll(/\s+(in|at|near)\s+/gi)) {
    const business=text.slice(0,prep.index).trim();
    const tail=text.slice(prep.index+prep[0].length).trim();
    const tailMatch=tail.match(/^([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,5})(?:\s*,\s*([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2}))?$/);
    if(!tailMatch || !/^[A-Za-z][A-Za-z.'&-]*(?:\s+[A-Za-z][A-Za-z.'&-]*){0,4}$/.test(business)) continue;
    const rawCity=tailMatch[1].trim();
    // Host store riding in the place phrase ("Geek Squad at Best Buy
    // Muskegon, MI") strips to the city; a host alone names no place.
    const city=stripKnownHostPrefix(rawCity,prep[1].toLowerCase());
    if(!city) continue;
    const businessWords=business.toLowerCase().split(/\s+/);
    const cityWords=city.split(/\s+/);
    const cityLower=cityWords.map(w=>w.toLowerCase());
    // Imperative action phrases are new requests, not branch answers:
    // "Google thrift stores in Muskegon", "List files in src". A one-word
    // business that happens to share the verb ("Google in Mountain View")
    // still parses; resolveStoreHoursTurn checks it against the pending ask.
    if(businessWords.length>1 && STORE_FRAGMENT_ACTION_WORDS.has(businessWords[0])) continue;
    if(businessWords.some(w=>STORE_FRAGMENT_PREDICATE_WORDS.has(w))) continue;
    // Plausible-city grammar: 1-6 words, any casing, connectors allowed
    // ("City of Industry", "san luis obispo", "Truth or Consequences",
    // "Lake in the Hills"). What rejects a place is meaning, not
    // capitalization: predicate verbs, code/workspace tokens, or
    // deictic/date words swallowed as a city ("Muskegon sells TVs",
    // "src", "Muskegon near me").
    if(cityWords.length>6 || city.length>48) continue;
    if(cityLower.some((w,i)=>STORE_FRAGMENT_PREDICATE_WORDS.has(w) || STORE_FRAGMENT_NON_PLACES.has(w) ||
      STORE_TEMPORAL_ADVERB_WORDS.has(w) ||
      (/^(?:me|us|here|there|near|today|tomorrow|tonight|open|opens|close|closes|hours)$/.test(w))
      || ((w==="in" || w==="the") && !isInTheCityConnector(cityWords,w==="in"?i:i-1)))) continue;
    candidates.push({
      business,
      place: tailMatch[2] ? `${city}, ${tailMatch[2].trim()}` : city,
      known: STORE_KNOWN_BUSINESS_NAMES.has(business.toLowerCase().replace(/\u2019/g,"'")),
    });
  }
  const chosen=candidates.find(c=>c.known) ?? candidates[0];
  return chosen ? { business: chosen.business, place: chosen.place } : null;
}

// Conversational pivots and Studio nouns are never a city answer, even
// though they share the bare noun-phrase shape ("weather", "thank you",
// "new project"). City names that double as common words (Page, Mobile,
// Hope, Price) are deliberately absent: in pending-clarification
// context they read as the place the user was asked for.
const STORE_CITY_REPLY_NON_CITIES = new Set([
  "yes","no","ok","okay","sure","maybe","thanks","thank","please","hello","hi","hey","bye",
  "weather","forecast","news","help","cancel","stop","retry","nevermind",
  "settings","preview","terminal","browser","deploy","build","website","homepage","feature",
  "account","login","password","phone","number","address","directions","map","nearby","closest","nearest",
  "what","when","where","why","how","who","which",
  "store","stores","shop","mall","branch","location","outlet","supercenter","marketplace",
  "later","again","soon","already","still","just","only","also","too","very","really","actually",
  "happy","birthday","merry","christmas","congratulations","congrats","sorry","excuse","pardon",
  "moment","second","minute","never","mind","hold","hang",
  // Hedge words: "I don't know", "dunno", "doesn't matter", "anywhere"
  // answer the clarification with no place at all, never a city.
  "dunno","idk","anywhere","whatever","whichever","unsure","know","matter",
  "don't","dont","doesn't","doesnt",
  "usually","typically","normally","generally","ordinarily","commonly","usual","main",
]);
const STORE_CITY_REPLY_NON_CITY_PHRASES = new Set([
  "good morning","good afternoon","good evening","good night",
  "see you","see you later","never mind","one moment","hold on","hang on",
  "i don't know","don't know","i dunno","doesn't matter","it doesn't matter",
  "anywhere is fine","not sure","i'm not sure","no idea","i have no idea",
  "you pick","you choose","up to you","either one","any one",
]);
// A bare chain name answering "which city?" is a business correction
// with no place yet, never a city ("Target", "Walmart").
const STORE_KNOWN_BUSINESS_NAMES = new Set([
  "best buy","geek squad","target","walmart","costco","kroger","meijer","home depot","lowe's","lowes",
  "amazon","google","apple","microsoft","walgreens","cvs","cvs pharmacy","discount tire","mavis discount tire","belle tire","america's tire","tire discounters","bank of america","olive garden","rite aid","dollar general",
  "family dollar","dollar tree","aldi","trader joe's","whole foods","safeway","publix",
  "mcdonald's","mcdonalds","starbucks","subway","domino's","pizza hut","taco bell","wendy's","burger king",
  "jack in the box",
]);
// Chain names that can ride along in a no-preposition fragment
// ("Target Muskegon"). Common-word brands that also lead real city
// names ("Apple Valley") are excluded so a city answer still parses.
const STORE_KNOWN_BUSINESS_FRAGMENT_NAMES = [
  "best buy","geek squad","home depot","dollar general","family dollar","dollar tree",
  "trader joe's","whole foods","rite aid","pizza hut","taco bell","burger king","jack in the box",
  "target","walmart","costco","kroger","meijer","lowe's","lowes","walgreens","cvs",
  "mcdonald's","mcdonalds","starbucks","domino's","wendy's",
];

/**
 * Bare city reply to a pending branch clarification: "Muskegon",
 * "Grand Rapids", "I mean Muskegon", "Muskegon, Michigan",
 * "Muskegon tomorrow". Shape only — resolveStoreHoursTurn still
 * requires the pending clarification, so a bare city with no pending
 * ask never hijacks the turn. Returns the place text, or null when
 * the message is a sentence, a pivot, or a business name.
 */
function parseBareCityReply(message: string): string | null {
  let text=message.trim().replace(/[.?!]+$/,"").trim();
  if(!text || text.length>60 || /\?/.test(message)) return null;
  text=text.replace(/^(?:i mean|the one|that one)\b\s*/i,"").trim();
  text=text.replace(/^(?:in|at|near)\s+/i,"").trim();
  // Polite edges are not part of the place ("Muskegon please",
  // "please Muskegon, thanks").
  text=text.replace(/^please[,\s]+/i,"").replace(/[,\s]+(?:please|thanks|thank you)$/i,"").trim();
  if(STORE_CITY_REPLY_NON_CITY_PHRASES.has(text.toLowerCase().replace(/’/g,"'"))) return null;
  // Optional date suffix ("Muskegon tomorrow", "Muskegon on Friday"):
  // the date rides in the original message for storeHoursDate.
  // A trailing temporal adverb is likewise not part of the city
  // ("Muskegon usually").
  text=text.replace(/\s+(?:usually|typically|normally|generally|ordinarily|commonly)$/i,"").trim();
  text=text.replace(/\s+(?:on\s+)?(?:today|tomorrow|tonight|sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i,"").trim();
  text=text.replace(/\s+(?:usually|typically|normally|generally|ordinarily|commonly)$/i,"").trim();
  // Hedge phrase with a date riding along ("you pick tomorrow").
  if(STORE_CITY_REPLY_NON_CITY_PHRASES.has(text.toLowerCase().replace(/’/g,"'"))) return null;
  if(!text) return null;
  // Date-only reply ("Friday") names no city. A weekday leading a
  // multi-word place ("Friday Harbor") or pinned by a region
  // ("Friday, Washington") still parses below.
  if(STORE_DAY_WORDS.includes(text.toLowerCase())) return null;
  const comma=text.match(/^(.+?)\s*,\s*([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2})$/);
  const city=(comma ? comma[1] : text).trim();
  const region=comma?.[2]?.trim();
  if(region && (STORE_DAY_WORDS.includes(region.toLowerCase()) || region.toLowerCase() in STORE_MONTHS)) return null;
  const words=city.split(/\s+/);
  if(words.length>6 || city.length<2 || city.length>48) return null;
  if(!words.every(w=>/^[A-Za-z][A-Za-z.'-]*$/.test(w))) return null;
  const lower=words.map(w=>w.toLowerCase().replace(/’/g,"'"));
  if(/^(?:of|or|de|la|le)$/.test(lower[0])) return null;
  if(lower.some((w,i)=>STORE_FRAGMENT_PREDICATE_WORDS.has(w) || STORE_FRAGMENT_ACTION_WORDS.has(w) ||
    STORE_FRAGMENT_NON_PLACES.has(w) || STORE_CITY_REPLY_NON_CITIES.has(w) ||
    (/^(?:me|us|here|there|near|at|on|for|to|from|with|and|a|an|my|our|it|that|this|today|tomorrow|tonight|open|opens|closed|close|closes|hours)$/.test(w))
    || ((w==="in" || w==="the") && !isInTheCityConnector(words,w==="in"?i:i-1)))) return null;
  if(STORE_KNOWN_BUSINESS_NAMES.has(lower.join(" "))) return null;
  return region ? `${city}, ${region}` : city;
}

export function isStoreHoursFollowUpCandidate(message: string): boolean {
  const trimmed=message.trim();
  // A finite/action verb makes it a sentence or a new request, not a
  // fragment answering the clarification ("...is hiring", "...sells TVs").
  if(/\b(?:is|are|was|were|has|have|hiring|sells|offers|carries|stocks|provides)\b/i.test(trimmed)) return false;
  // City-only reply ("Muskegon") and ZIP/address-only replies carry no
  // preposition or comma for extractStoreHoursPlace to pin. Shape only:
  // resolveStoreHoursTurn requires the pending clarification.
  if(parseBareCityReply(trimmed)) return true;
  if(/^\d{5}(?:-\d{4})?$/.test(trimmed)) return true;
  if(/^\d{1,6}\s+[A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3}\s+(?:Ave|Avenue|St|Street|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Pkwy|Parkway)[.?!]?$/.test(trimmed)) return true;
  if(!extractStoreHoursPlace(trimmed)) return false;
  return /^(?:i mean|the one|that one|in|at|near)\b/i.test(trimmed)
    || /^[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,2}\s*,\s*(?:[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?|[A-Z]{2})[.?!]?$/.test(trimmed)
    // Whole-message fragment answering a branch clarification:
    // "Best Buy in Muskegon" / "the Target in Muskegon, Michigan."
    // resolveStoreHoursTurn still requires a pending clarification and,
    // for this bare fragment form, the same business that was asked about.
    || parseStoreHoursFragment(trimmed) !== null;
}

export function resolveStoreHoursTurn(message: string, history: ConversationTurn[] = [], now: Date = new Date(), timeZone = "America/New_York"): StoreHoursTurn | null {
  const lastUserIdx=history.map((t,i)=>t.role==="user"?i:-1).filter(i=>i>=0).pop() ?? -1;
  const priorUser=lastUserIdx>=0 ? history[lastUserIdx] : undefined;
  const pendingClarify=priorUser && detectStoreHoursIntent(priorUser.content) &&
    history.slice(lastUserIdx+1).some(t=>t.role==="assistant" && /which city or branch/i.test(t.content));
  const explicitCorrection=/^(?:i mean|the one|that one)\b/i.test(message.trim());
  const fragment=parseStoreHoursFragment(message);
  const pendingBusiness=history.slice(lastUserIdx+1)
    .map(t=>t.role==="assistant" ? t.content.match(/which city or branch of (.+?) should/i)?.[1]?.trim() : undefined)
    .find(Boolean) ?? (priorUser ? extractStoreBusiness(priorUser.content, extractStoreHoursPlace(priorUser.content)) : undefined);
  const BRANCH_SUFFIXES=new Set(["supercenter","marketplace","market","store","stores","outlet","location","branch","express","center","centre"]);
  const normBusiness=(s:string)=>{
    const words=s.toLowerCase().replace(/^the\s+/,"").replace(/['’]s$/,"").replace(/[^a-z0-9]+/g," ").trim().split(" ").filter(Boolean);
    // Branch-format suffixes name the same business: "Walmart Supercenter"
    // answers a pending "Walmart" clarification and vice versa.
    while(words.length>1 && BRANCH_SUFFIXES.has(words[words.length-1])) words.pop();
    return words.join(" ");
  };
  // A bare business-in-city fragment only answers the pending clarification
  // when it names that same business. A different business is a new topic
  // unless the user explicitly corrects ("I mean the Target in ...").
  const fragmentMatchesPending=!fragment || explicitCorrection || !pendingClarify || !pendingBusiness ||
    pendingBusiness==="that store" || normBusiness(fragment.business)===normBusiness(pendingBusiness);
  // City-only reply ("Muskegon" after "Which city or branch of Best
  // Buy...?"): the place is the whole reply, the business and date
  // inherit from the pending ask. The pending business may ride along
  // without a preposition ("Best Buy Muskegon" / "Muskegon Best Buy");
  // the business alone ("Best Buy") names no place and never resolves.
  const bareCity=parseBareCityReply(message);
  let bareCityPlace: string | null = null;
  let bareCityIsBusinessOnly=false;
  let bareCityIsDifferentBusiness=false;
  let correctedBusiness: string | null = null;
  // A different known store riding along without a preposition
  // ("Target Muskegon" answering a Best Buy clarification) is a new
  // topic, never a bogus place for the pending business. An explicit
  // correction ("I mean Target Muskegon") resolves to that store.
  if(bareCity) {
    const commaAt=bareCity.indexOf(",");
    const cityPart=(commaAt>=0 ? bareCity.slice(0,commaAt) : bareCity).trim();
    const regionPart=commaAt>=0 ? bareCity.slice(commaAt+1).trim() : "";
    const words=cityPart.split(/\s+/);
    const normWord=(w:string)=>w.toLowerCase().replace(/’/g,"'");
    for(const name of STORE_KNOWN_BUSINESS_FRAGMENT_NAMES) {
      const nameWords=name.split(" ");
      if(words.length<=nameWords.length) continue;
      const prefix=words.slice(0,nameWords.length).map(normWord).join(" ")===name;
      const suffix=!prefix && words.slice(-nameWords.length).map(normWord).join(" ")===name;
      if(!prefix && !suffix) continue;
      const businessText=(prefix ? words.slice(0,nameWords.length) : words.slice(-nameWords.length)).join(" ");
      const remainder=(prefix ? words.slice(nameWords.length) : words.slice(0,-nameWords.length)).join(" ");
      // "Apple Valley" / "Target Lake" is one city, not a chain
      // riding along with a geographic suffix as the place.
      if(prefix && nameWords.length===1 && isGeographicSuffixRemainder(words.slice(1))) continue;
      if(pendingBusiness && pendingBusiness!=="that store" && normBusiness(businessText)===normBusiness(pendingBusiness)) {
        bareCityPlace=regionPart ? `${remainder}, ${regionPart}` : remainder;
      } else if(explicitCorrection) {
        correctedBusiness=businessText;
        bareCityPlace=regionPart ? `${remainder}, ${regionPart}` : remainder;
      } else {
        bareCityIsDifferentBusiness=true;
      }
      break;
    }
  }
  if(bareCity && !bareCityPlace && !bareCityIsDifferentBusiness && pendingBusiness && pendingBusiness!=="that store" && !bareCity.includes(",")) {
    const cityWords=bareCity.split(/\s+/);
    const pendingWords=normBusiness(pendingBusiness).split(" ").filter(Boolean);
    const normWords=(ws:string[])=>normBusiness(ws.join(" "));
    if(normWords(cityWords)===pendingWords.join(" ")) {
      bareCityIsBusinessOnly=true;
    } else if(cityWords.length>pendingWords.length && normWords(cityWords.slice(0,pendingWords.length))===pendingWords.join(" ")
      && !(pendingWords.length===1 && isGeographicSuffixRemainder(cityWords.slice(1)))) {
      bareCityPlace=cityWords.slice(pendingWords.length).join(" ");
    } else if(cityWords.length>pendingWords.length && normWords(cityWords.slice(-pendingWords.length))===pendingWords.join(" ")) {
      bareCityPlace=cityWords.slice(0,-pendingWords.length).join(" ");
    }
  }
  if(bareCity && !bareCityPlace && !bareCityIsBusinessOnly) bareCityPlace=bareCity;
  const isFollowUp=Boolean(priorUser && detectStoreHoursIntent(priorUser.content) && isStoreHoursFollowUpCandidate(message) && fragmentMatchesPending && !bareCityIsBusinessOnly && !bareCityIsDifferentBusiness && (pendingClarify || explicitCorrection));
  const direct=detectStoreHoursIntent(message);
  if(!direct && !isFollowUp) return null;
  const source=isFollowUp && priorUser ? priorUser.content : message;
  // A bare-city reply's place outranks the generic extractor, which
  // reads "I mean Muskegon, Michigan" as city "I mean Muskegon".
  let place=(isFollowUp && bareCityPlace ? bareCityPlace : extractStoreHoursPlace(message)) ?? (isFollowUp ? extractStoreHoursPlace(source) : null);
  // Pronoun follow-up ("Is it open tomorrow?"): business is the referent
  // from history, never "Is it". A named local facility searches directly;
  // a chain referent still clarifies branch.
  let referent: string | null = null;
  if(direct && !isFollowUp && /\b(it|that|this)\b/i.test(message) && hasDanglingReference(message)) {
    referent=extractSearchReferent(history);
    if(referent && !place && /\b(library|museum|clinic|hospital|school|park|zoo|aquarium|theater|theatre|church)\b/i.test(referent)) place=referent;
  }
  const currentBusiness=extractStoreBusiness(message, place);
  const sourceBusiness=extractStoreBusiness(source, place);
  // A bare-city reply names no business: inherit the pending one.
  // Extracting from the reply reads the city itself as the business
  // ("I mean Muskegon" / "Muskegon tomorrow" -> business "Muskegon").
  const business = referent ?? correctedBusiness ?? (isFollowUp && bareCityPlace && place===bareCityPlace
    ? (pendingBusiness && pendingBusiness!=="that store" ? pendingBusiness : sourceBusiness)
    : isFollowUp
    ? (currentBusiness!=="that store" && !/^(?:the one|that one)$/i.test(currentBusiness) ? currentBusiness : sourceBusiness)
    : currentBusiness);
  // A weekday inside the place name ("Friday Harbor") is not a date.
  // Scan for a date only outside the place text; a real date suffix
  // ("Friday Harbor on Friday", "Muskegon tomorrow") still wins, and
  // otherwise the pending ask's date inherits.
  const messageWithoutPlace=place
    ? message.replace(new RegExp(place.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"i")," ")
    : message;
  const dateMessage=hasStoreDateWord(messageWithoutPlace) ? messageWithoutPlace : (isFollowUp ? source : messageWithoutPlace);
  const date=storeHoursDate(dateMessage, now, isValidTimeZone(timeZone) ? timeZone : "America/New_York");
  const askText=`${source} ${message}`.toLowerCase();
  const ask: "open"|"close"|"hours" = /\b(close|closes|closing)\b/.test(message.toLowerCase()) || (isFollowUp && /\b(close|closes|closing)\b/.test(source.toLowerCase()))
    ? "close" : (/\bhours\b/.test(askText) && !/\b(open|opens|opening)\b/.test(askText) ? "hours" : "open");
  if(!place) return {kind:"clarify",business,dateLabel:date.label,text:`Which city or branch of ${business} should I check for ${date.label}? Hours vary by location, so I won't guess from another store.`};
  return {kind:"search",business,place,dateLabel:date.label,ask,weekday:date.weekday,query:`${business} ${place.replace(/,/g,"")} store hours ${date.queryDate.replace(/,/g,"")} opening closing time`};
}

export type StoreHoursSearchResult = { title: string; url: string; description: string };

export function formatStoreHoursSearchResult(
  turn: Extract<StoreHoursTurn,{kind:"search"}>,
  results: StoreHoursSearchResult[],
  probe?: { officialBranchUrls: string[] },
): string {
  const norm=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]+/g," ").trim().split(" ").map(w=>({avenue:"ave",street:"st",road:"rd",boulevard:"blvd",drive:"dr",lane:"ln",court:"ct",parkway:"pkwy"} as Record<string,string>)[w] ?? w).join(" ");
  // "Auto care center" evidence may name the department "Auto
  // Center": the care token must not filter that result out.
  // "Mavis Discount Tire" evidence may name the chain "Mavis
  // Tires & Brakes": the distinctive Mavis token pins the chain,
  // and a Discount Tire result without it never matches.
  const businessTokens=norm(turn.business)==="mavis discount tire" ? ["mavis"]
    : norm(turn.business).split(" ").filter(t=>t.length>2)
    .filter((t,i,all)=>!(t==="care" && all[i-1]==="auto" && all[i+1]==="center"));
  const placeParts=turn.place.split(",").map(x=>x.trim());
  const city=placeParts[0].toLowerCase();
  const stateRaw=placeParts[1] ?? "";
  const stateName=Object.keys(US_STATES).find(k=>US_STATES[k]===stateRaw.toUpperCase())
    ?? Object.keys(CA_PROVINCES).find(k=>CA_PROVINCES[k]===stateRaw.toUpperCase())
    ?? stateRaw.toLowerCase();
  const stateAbbr=US_STATES[stateRaw.toLowerCase()] ?? CA_PROVINCES[stateRaw.toLowerCase()] ?? stateRaw.toUpperCase();
  const isAddress=/^\d/.test(turn.place) || turn.place===turn.business;
  // Geek Squad hours may vary from the host store's. Asked about
  // Best Buy, Geek Squad evidence is excluded below; asked about
  // Geek Squad directly, only Geek Squad evidence may verify — the
  // parent store's page mentioning Geek Squad services is not it.
  const askedGeekSquad=/\bgeek\s*squad\b/i.test(turn.business);
  // Evidence is read per schedule segment, not per result. A store
  // snippet mentioning "Geek Squad services available during store
  // hours. Tuesday: 10:00 AM - 9:00 PM" carries STORE hours; only an
  // explicit Geek Squad schedule ("Geek Squad hours Tuesday: ...",
  // "Geek Squad Tuesday: ...") is department evidence. A snippet
  // carrying both schedules answers each ask from its own segment.
  const geekWeekday="monday|tuesday|wednesday|thursday|friday|saturday|sunday";
  const isGeekScheduleSegment=(seg:string)=>{
    if(!/\bgeek\s*squad\b/i.test(seg)) return false;
    if(/\bgeek\s*squad\b[^.!?]*\b(?:services?|repairs?|support)\b[^.!?]*\bduring store hours\b/i.test(seg)) return false;
    if(/\b(?:visit|see)\s+geek\s*squad\b[^.!?]*\bduring store hours\b/i.test(seg)) return false;
    return new RegExp(`\\bgeek\\s*squad(?:['’]s)?\\s*(?:department\\s*)?(?:store\\s*)?hours?\\b`,"i").test(seg)
      || new RegExp(`\\bgeek\\s*squad\\b[^.!?]{0,50}\\b(?:${geekWeekday})(?![a-z])`,"i").test(seg)
      || /\bgeek\s*squad\b[^.!?]{0,30}\b(?:opens?|closes?|closed)\b/i.test(seg)
      || /\bhours?\s+(?:for|of)\s+geek\s*squad\b/i.test(seg)
      || /\bgeek\s*squad\b[^.!?]{0,50}\bhours?\s*:/i.test(seg);
  };
  const segmentHasSchedule=(seg:string)=>
    new RegExp(`\\b(?:${geekWeekday})(?![a-z])|\\bhours?\\s*:|\\bclosed\\b|\\d{1,2}:\\d{2}\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?\\s*[-–]`, "i").test(seg);
  const isStoreScheduleSegment=(seg:string)=>
    segmentHasSchedule(seg)
    && !isGeekScheduleSegment(seg)
    && ((/\bbest\s*buy\b/i.test(seg) && !/\bgeek\s*squad\b/i.test(seg))
      || /\bduring store hours\b/i.test(seg)
      // "Main Store Hours" explicitly heads the main store's
      // schedule, unlike a bare "Store Hours" heading on the
      // department page, which heads the department's own list.
      // It never inherits a Geek Squad label.
      || /\bmain\s+store\s+hours?\b/i.test(seg)
      || /^\s*(?:the\s+)?main\s+store\b/i.test(seg)
      // An explicit store subject is store evidence even after a
      // Geek Squad schedule: "Geek Squad hours: Tuesday: 11-7.
      // The store is closed on Wednesday." must not inherit the
      // department label.
      || /^\s*(?:the\s+)?store(?!\s+hours\b)\b/i.test(seg)
      || /\bstore\s+(?:is|was|will|remains?|opens?|closes?|closed)\b/i.test(seg));
  // A department schedule heading ("Pharmacy counter hours:",
  // "Garden Center Hours:") heads that department's list, never
  // the main store's — wherever it rides in the snippet. A
  // department word completing the asked brand ("CVS Pharmacy
  // Hours:", "Olive Garden Hours:", "Discount Tire Hours:") heads
  // the store itself, so the brand phrase is blanked before the
  // heading test.
  // A department owns its schedule in heading form ("Pharmacy
  // Hours:", "Pharmacy: Tuesday"), abbreviated form ("Pharmacy
  // Hrs:"), and prose form ("Pharmacy counter opens Tuesday",
  // "Garden Center is closed Tuesday") alike. A department
  // mention without a schedule verb or heading ("Pharmacy
  // services available during store hours") owns nothing.
  const deptNameAlt="auto\\s+care\\s+center|auto\\s+center|tire\\s+center|garden\\s+center|photo\\s+center|vision\\s+center|optical\\s+center|health\\s+clinic|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire|auto";
  const deptHeadingRe=new RegExp(`\\b(${deptNameAlt})(?:\\s+(?:counter|department|center|station))?(?:\\s+store)?(?:\\s*(?:hours?|hrs)\\b|\\s*:|\\s+[-–]\\s*(?=(?:${geekWeekday}|closed|\\d))|\\s+(?=(?:${geekWeekday})\\b)|\\s+(?:is\\s+|will\\s+be\\s+)?(?:open|opens|opening|closed|closes|closing)\\b)`,"i");
  // A department word completing a brand name is the store
  // itself, not a department inside another store: "Discount
  // Tire", "Olive Garden", and "CVS Pharmacy" ask for the
  // store's schedule (CVS store hours, not the pharmacy
  // counter's), exactly like "NAPA Auto Parts". The shorthand
  // "CVS" asks for the same store.
  const brandDeptNames=new Set(["discount tire","mavis discount tire","olive garden","cvs pharmacy","cvs","belle tire","america's tire","tire discounters","bank of america"]);
  const brandKey=turn.business.trim().toLowerCase().replace(/’/g,"'");
  const askedDept=brandDeptNames.has(brandKey) ? undefined
    : brandKey
    .match(/\b(auto care center|auto center|tire center|garden center|photo center|vision center|optical center|health clinic|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire|auto)(?:\s+department)?$/)?.[1];
  const blankBrand=(seg:string)=>{
    // A department ask ("Walmart pharmacy") blanks only the
    // host name: blanking the whole asked name erases the
    // department heading itself ("Walmart Pharmacy Hours:")
    // and the owner scan misses that schedule.
    const brand=(askedDept
      ? turn.business.trim().replace(new RegExp(`\\s+${askedDept.replace(/\s+/g,"\\s+")}(?:\\s+department)?$`,"i"),"")
      : turn.business.trim());
    if(!brand) return seg;
    const blank=(m:string)=>" ".repeat(m.length);
    // Brand words join with a slash as often as a space
    // ("CVS/pharmacy Hours:"); the shorthand "CVS" still heads
    // the full "CVS Pharmacy Hours:" store schedule, while a
    // bare "Pharmacy Hours:" stays the counter's.
    let out=seg;
    if(brandKey==="cvs" || brandKey==="cvs pharmacy")
      out=out.replace(/\bcvs[\s/]+pharmacy\b/gi,blank);
    out=out.replace(new RegExp(`\\b${brand.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/\s+/g,"[\\s/]+")}\\b`,"gi"),blank);
    // "Tire Hours:" / "Tire Center Hours:" at a tire brand and
    // "Bank Hours:" / "Bank Center Hours:" at Bank of America
    // head the store itself; the department word is part of
    // the brand, not a department inside it.
    if(brandDeptNames.has(brandKey)){
      for(const token of ["tire","bank"])
        if(new RegExp(`\\b${token}\\b`).test(brandKey))
          out=out.replace(new RegExp(`\\b${token}(?:\\s+(?:center|counter|department))?(?:\\s+store)?(?:\\s*(?:hours?|hrs)\\b|\\s*:|\\s+(?:is\\s+)?(?:open|opens|closed|closes)\\b)`,"gi"),blank);
    }
    return out;
  };
  const deptHeadingIndex=(seg:string)=>blankBrand(seg).search(deptHeadingRe);
  // Every department owner in a segment, with its normalized
  // identity: "auto care center" and "auto center" are one
  // department, "garden center" answers a "garden" ask, and a
  // second department riding in the same segment is a boundary
  // the first department's evidence must not cross.
  const normDeptName=(name:string)=>{
    const n=name.toLowerCase().replace(/\s+/g," ").trim();
    if(n==="auto care center" || n==="auto center") return "auto";
    if(n==="health clinic") return "clinic";
    return n.replace(/\s+center$/,"");
  };
  const deptOwnerMatches=(seg:string)=>{
    const blanked=blankBrand(seg);
    const re=new RegExp(deptHeadingRe.source,"gi");
    const out: Array<{index:number;name:string}>=[];
    for(const m of blanked.matchAll(re)) out.push({index:m.index ?? 0,name:normDeptName(m[1])});
    return out;
  };
  const storeHeadingIndex=(seg:string)=>seg.search(/\b(?:main\s+)?store\s+hours?\b/i);
  // The store owns its schedule in prose form too: "the store
  // opens Tuesday ..." after a department schedule is the
  // store's part of a mixed segment.
  const storeOwnerIndex=(seg:string)=>{
    const re=/\b(?:main\s+)?store\s+(?:hours?|hrs)\b|\b(?:the\s+)?store\s+(?:is|was|will|remains?|opens?|closes?|closed)\b|\bstore\s*:\s*(?=(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|closed)\b)/gi;
    for(const m of seg.matchAll(re)){
      const idx=m.index ?? 0;
      // "Geek Squad Store Hours:" and "Pharmacy Store Hours:"
      // head that owner's list, not the main store's. A brand
      // heading ("Discount Tire Store Hours:") heads the store.
      if(/\bstore\s+(?:hours?|hrs)\b/i.test(m[0])){
        const before=seg.slice(0,idx).trimEnd().toLowerCase().replace(/’/g,"'");
        const brandEnds=brandDeptNames.has(brandKey)
          && (before.endsWith(brandKey) || (brandKey==="cvs" && before.endsWith("cvs pharmacy")));
        if(!brandEnds && new RegExp(`\\b(?:geek\\s+squad(?:\\s+department)?(?:'s)?|(?:${deptNameAlt})(?:\\s+(?:counter|department|center))?)$`,"i").test(before)) continue;
      }
      return idx;
    }
    return -1;
  };
  // A bare "Store Hours:" heading is not explicit store
  // ownership: on the department page it heads the
  // department's own list. "Main Store Hours" and store prose
  // ("the store opens ...") are explicit.
  const hasExplicitStoreOwner=(seg:string)=>{
    const re=/\b(?:main\s+)?store\s+(?:hours?|hrs)\b|\b(?:the\s+)?store\s+(?:is|was|will|remains?|opens?|closes?|closed)\b|\bstore\s*:\s*(?=(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|closed)\b)/gi;
    for(const m of seg.matchAll(re))
      if(!/^(?:store\s+(?:hours?|hrs))$/i.test(m[0].trim())) return true;
    return false;
  };
  const geekOwnerIndex=(seg:string)=>isGeekScheduleSegment(seg) ? seg.search(/\bgeek\s*squad\b/i) : -1;
  const isDeptScheduleSegment=(seg:string)=>
    segmentHasSchedule(seg) && deptHeadingIndex(seg)>=0 && storeOwnerIndex(seg)<0;
  // A schedule riding before the department heading is the
  // store's even without the literal "Store Hours" label:
  // "Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: ...", "The
  // store is open Tuesday: 6:00 AM - 11:00 PM and pharmacy
  // hours: ...", and "Tuesday: Closed Pharmacy Hours: ..."
  // carry both schedules in one segment.
  const scheduleBeforeDept=(seg:string)=>{
    const deptIdx=deptHeadingIndex(seg);
    if(deptIdx<=0) return false;
    const before=seg.slice(0,deptIdx);
    return /\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]/i.test(before)
      || new RegExp(`\\b(?:${geekWeekday})\\b[^.!?]{0,30}\\bclosed\\b`,"i").test(before)
      || /\bopens?\b[^.!?]{0,60}\bcloses?\b/i.test(before);
  };
  // Main-store evidence from a segment carrying both schedules:
  // keep only the store-owned part, bounded by the next
  // department or Geek Squad owner, and drop a
  // department-only part.
  const storeEvidenceSegment=(seg:string)=>{
    const otherIdxs=[...deptOwnerMatches(seg).map(m=>m.index),geekOwnerIndex(seg)].filter(i=>i>=0);
    if(!otherIdxs.length) return seg;
    const firstOther=Math.min(...otherIdxs);
    const storeIdx=storeOwnerIndex(seg);
    if(storeIdx>firstOther){
      // A bare store heading with no schedule between the
      // other owner and it heads that owner's list ("Geek
      // Squad Muskegon, MI Store Hours: Tuesday: ..."), not
      // the main store's.
      if(/^\s*(?:main\s+)?store\s+(?:hours?|hrs)\b/i.test(seg.slice(storeIdx))
        && !/\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]|\bclosed\b/i.test(seg.slice(firstOther,storeIdx))) return "";
      const nextOther=otherIdxs.filter(i=>i>storeIdx).sort((a,b)=>a-b)[0];
      return seg.slice(storeIdx,nextOther ?? undefined);
    }
    const before=seg.slice(0,firstOther);
    if(storeIdx>=0 || scheduleBeforeDept(seg)
      || /\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]/i.test(before)
      || new RegExp(`\\b(?:${geekWeekday})\\b[^.!?]{0,30}\\bclosed\\b`,"i").test(before)) return before;
    return "";
  };
  // Competing-chain ownership inside a segment: "Mavis
  // Discount Tire ... Tuesday: 7-8 Discount Tire ... Tuesday:
  // 8-6" answers a Discount Tire ask from the genuine part
  // only, and a passing competing mention ("near Mavis
  // Discount Tire.") does not poison a genuine result. A
  // competing title or host still rejects the whole result in
  // the matching filter below.
  const chainOwners=(seg:string)=>{
    const key=norm(turn.business);
    const genuine: number[]=[];
    const competing: number[]=[];
    if(key!=="discount tire" && key!=="mavis discount tire") return {genuine,competing};
    // A passing mention ("near Mavis Discount Tire", "across
    // from Discount Tire") is not schedule ownership.
    const passing=(idx:number)=>/\b(?:near|next\s+to|across\s+from|beside|adjacent\s+to|by)\s+$/i.test(seg.slice(Math.max(0,idx-20),idx));
    for(const m of seg.matchAll(/\bmavis\s+(?:discount\s+tire|tires?)\b/gi)){
      const idx=m.index ?? 0;
      if(!passing(idx)) (key==="mavis discount tire" ? genuine : competing).push(idx);
    }
    for(const m of seg.matchAll(/\btire\s+discounters\b/gi)){
      const idx=m.index ?? 0;
      if(!passing(idx)) competing.push(idx);
    }
    for(const m of seg.matchAll(/\bdiscount\s+tire\b/gi)){
      const idx=m.index ?? 0;
      if(/\bmavis\s+$/i.test(seg.slice(0,idx)) || passing(idx)) continue;
      (key==="discount tire" ? genuine : competing).push(idx);
    }
    return {genuine:genuine.sort((a,b)=>a-b),competing:competing.sort((a,b)=>a-b)};
  };
  const chainSlice=(seg:string)=>{
    const {genuine,competing}=chainOwners(seg);
    if(!competing.length) return seg;
    if(!genuine.length) return "";
    const spans: string[]=[];
    for(const start of genuine){
      const end=competing.filter(i=>i>start)[0];
      spans.push(seg.slice(start,end ?? undefined).trim());
    }
    return spans.filter(Boolean).join(". ");
  };
  // Both chains named as subjects before a single schedule
  // ("Discount Tire and Mavis Discount Tire Muskegon;
  // Tuesday: ...") leave that schedule's owner ambiguous.
  // Owners separated by their own schedules are not ambiguous.
  const chainAmbiguous=(seg:string)=>{
    const {genuine,competing}=chainOwners(seg);
    if(!genuine.length || !competing.length) return false;
    const first=Math.min(genuine[0],competing[0]);
    const last=Math.max(genuine[genuine.length-1],competing[competing.length-1]);
    return !/\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]|\bclosed\b/i.test(seg.slice(first,last));
  };
  const evidenceText=(r:{title:string;url:string;description:string}):string|null=>{
    const titleGeek=/\bgeek\s*squad\b/i.test(r.title);
    const urlGeek=/geek-?squad/i.test(r.url);
    // Sentence/clause segments; month abbreviations ("Dec. 29") do
    // not split because the next word is not capitalized.
    // Heading boundaries: a named heading ("Geek Squad Store
    // Hours:", "Best Buy Store Hours:", "Main Store Hours:")
    // starts its own segment whole — the splitter must not cut
    // between the owner and "Store", orphaning the label and
    // leaving a bare "Store Hours:" list to inherit or read as
    // the store's. Bare "Store Hours:" still starts a segment.
    // The official page disclaimer "Geek Squad hours may vary
    // from Store hours" is not a schedule. Flattened search
    // snippets run it into the store's dated list with no
    // sentence break, and the department label then poisons the
    // whole segment: live Muskegon returned couldn't verify
    // despite the official dated list riding in the same result.
    // Strip the disclaimer wherever it rides; a real Geek Squad
    // schedule elsewhere in the snippet is untouched.
    const description=r.description.replace(/\b(?:geek\s*squad(?:\u00ae)?|auto\s+care\s+center|auto\s+center|tire\s+center|garden\s+center|photo\s+center|vision\s+center|optical\s+center|health\s+clinic|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire|auto|holiday|department)\s+hours?\s+(?:may\s+)?(?:vary|differ)(?:\s+from\s+(?:the\s+)?store(?:'s)?(?:\s+hours?)?|\s+by\s+(?:location|store|branch))?\.?/gi," ");
    // Chain ownership rides with each segment: slicing a
    // competing segment away entirely orphaned its unlabeled
    // continuation schedule ("Discount Tire; Mavis Discount
    // Tire; Tuesday: 7-8" verified Mavis hours for Discount
    // Tire). A competing-only segment stays, labeled
    // competing, and its continuations inherit that label.
    const rawSegments=description.split(new RegExp(`(?<=[.!?])\\s+(?=[A-Z])|\\s*[;|]\\s*|,\\s+(?=(?:geek\\s*squad|best\\s*buy|main\\s+store\\s+hours|store hours)\\b)|(?<!\\bmain|\\bgeek\\s+squad(?:\\s+department)?(?:['’]s)?|\\bbest\\s*buy|\\b(?:pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire|auto|center|counter|department))\\s+(?=(?:main\\s+store|store)\\s+hours?(?:\\s*:|\\s+(?:${geekWeekday})\\b))|\\s+(?=(?:geek\\s+squad(?:['’]s)?\\s+(?:department\\s+)?(?:store\\s+)?|best\\s*buy\\s+(?:store\\s+)?)hours?(?:\\s*:|\\s+(?:${geekWeekday})\\b))|\\s+(?=(?:best\\s*buy|geek\\s*squad)(?:\\s+in)?(?:\\s+(?!services?\\b|repairs?\\b|support\\b|available\\b|during\\b)[A-Z][\\w.'-]*){1,4}(?:,\\s*[A-Z][\\w.'-]*)?\\s+store\\s+hours?(?:\\s*:|\\s+(?:${geekWeekday})\\b))`,"i"))
      .filter(Boolean)
      .map(seg=>{
        const {genuine,competing}=chainOwners(seg);
        const lastGenuine=genuine[genuine.length-1] ?? -1;
        const lastCompeting=competing[competing.length-1] ?? -1;
        return {
          seg: chainSlice(seg) || seg,
          chainLast: lastGenuine<0 && lastCompeting<0 ? null : lastCompeting>lastGenuine ? "competing" as const : "genuine" as const,
          chainHasGenuine: genuine.length>0,
          chainAmbiguous: chainAmbiguous(seg),
        };
      });
    // An owner-and-city heading is one segment whole: "Best Buy
    // Muskegon, Michigan Store Hours: Tuesday: ..." on the Geek
    // Squad page heads the STORE's schedule. The splitter cuts
    // before "Store Hours" because the city rides between owner
    // and heading, orphaning the Best Buy label and leaving a
    // bare list the department page would claim as its own.
    // Rejoin a bare "Store Hours" segment to a preceding
    // schedule-free owner-and-place segment ("Best Buy Muskegon",
    // "Geek Squad Federal Way, Washington", lowercase forms).
    const ownerPlaceTail=/(?:best\s*buy|geek\s*squad)(?:\s+in)?(?:\s+(?!services?\b|repairs?\b|support\b|available\b|during\b)(?:[A-Z][\w.'-]*|\d[\w.'-]*))+(?:,\s*(?:[A-Z][\w.'-]*|[A-Z]{2}))?\.?$/i;
    const ownerPlaceTailLower=/(?:best\s*buy|geek\s*squad)(?:\s+in)?(?:\s+(?!services?\b|repairs?\b|support\b|available\b|during\b)[a-z][\w.'-]*){1,3}(?:,\s*[a-z][\w.'-]*)?\.?$/;
    const segments: typeof rawSegments=[];
    for(const item of rawSegments){
      const prev=segments[segments.length-1];
      if(prev
        && new RegExp(`^\\s*store\\s+hours?(?:\\s*:|\\s+(?:${geekWeekday})\\b)`,"i").test(item.seg)
        && !segmentHasSchedule(prev.seg)
        && (ownerPlaceTail.test(prev.seg.trim()) || ownerPlaceTailLower.test(prev.seg.trim()))){
        prev.seg=`${prev.seg.trim().replace(/\.$/,"")} ${item.seg.trim()}`;
      } else segments.push(item);
    }
    // Semicolon schedule lists inherit their opening label:
    // "Geek Squad hours Tuesday: 11-7; Wednesday: 11-7" makes the
    // Wednesday segment department evidence, and "store hours
    // Tuesday: 10-9; Wednesday: 10-9" makes it store evidence. A
    // services mention during store hours labels what follows as
    // the store's. An explicit label always overrides inheritance;
    // a non-schedule segment resets it.
    const labeledSegments: Array<{ seg: string; label: "geek" | "store" | "dept" | "competing" | null; deptName: string | null }> = [];
    let currentLabel: "geek" | "store" | "dept" | "competing" | null = null;
    let currentDeptName: string | null = null;
    for(const item of segments){
      const seg=item.seg;
      let label: "geek" | "store" | "dept" | "competing" | null;
      const owners=deptOwnerMatches(seg);
      let deptName: string | null = owners[0]?.name ?? null;
      // A competing-chain segment, or both chains named before
      // one schedule, owns nothing for the asked chain; its
      // unlabeled continuations inherit the competing label.
      if(item.chainAmbiguous || (item.chainLast==="competing" && !item.chainHasGenuine)) label="competing";
      else if(isGeekScheduleSegment(seg)) label="geek";
      // A department-owned schedule ("Pharmacy counter hours:
      // Tuesday: 9-7; Wednesday: 9-7", "Pharmacy opens
      // Tuesday ...") labels its continuation segments as that
      // department's. A segment carrying both owners reads as
      // the store's; storeEvidenceSegment keeps only the
      // store-owned part and the department slice keeps only
      // the department-owned part.
      else if(owners.length && (storeOwnerIndex(seg)>=0 || scheduleBeforeDept(seg))) label="store";
      else if(isDeptScheduleSegment(seg)) label="dept";
      // A bare "Store Hours" heading is not store evidence by
      // itself: on the department page it heads the department's
      // own dated list. Explicit store subjects and services
      // during store hours label the segment as the store's.
      else if(isStoreScheduleSegment(seg)
        || /\bgeek\s*squad\b[^.!?]*\bduring store hours\b/i.test(seg)
        // A "Store Hours:" heading after an explicit Geek Squad
        // or department schedule switches back to the store's
        // list; as the opening heading it stays unlabeled and the
        // page title decides whose schedule it heads.
        || ((currentLabel==="geek" || currentLabel==="dept") && new RegExp(`^\\s*store hours(?:\\s*:|\\s+(?:${geekWeekday})\\b)`,"i").test(seg))) label="store";
      else if(segmentHasSchedule(seg)){ label=currentLabel; deptName=label==="dept" ? currentDeptName : deptName; }
      else label=null;
      labeledSegments.push({ seg, label, deptName });
      // Continuations inherit the LAST explicit owner in the
      // segment, not its label: "Store Hours: Monday: 6-11
      // Pharmacy Hours: Monday: 9-7; Tuesday: 9-7" makes the
      // Tuesday segment the pharmacy's, and the reverse order
      // makes it the store's.
      const lastDept=owners[owners.length-1];
      const storeIdx=storeOwnerIndex(seg);
      const geekIdx=geekOwnerIndex(seg);
      // The last chain owner in the segment owns what follows:
      // a genuine name resets a competing continuation, and a
      // competing name claims the unlabeled schedule after it.
      if(item.chainAmbiguous || item.chainLast==="competing"){ currentLabel="competing"; currentDeptName=null; }
      else if(label===null){ currentLabel=null; currentDeptName=null; }
      // An explicit department heading after the chain name
      // ("Discount Tire Muskegon, Michigan Auto Center Hours:
      // Monday: ...; Tuesday: ...") owns its continuations;
      // the genuine chain name must not relabel them as the
      // main store's hours.
      else if(lastDept && lastDept.index>storeIdx && lastDept.index>geekIdx){ currentLabel="dept"; currentDeptName=lastDept.name; }
      // "Geek Squad Muskegon, MI Store Hours: Tuesday: ..."
      // heads the department list: the store heading inside a
      // Geek segment with no schedule before it is Geek
      // Squad's, and Wednesday inherits Geek Squad.
      else if(label==="geek" && geekIdx>=0
        && (storeIdx<0 || !/\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]|\bclosed\b/i.test(seg.slice(geekIdx,storeIdx)))){ currentLabel="geek"; currentDeptName=null; }
      else if(geekIdx>storeIdx && geekIdx>=0){ currentLabel="geek"; currentDeptName=null; }
      else if(item.chainLast==="genuine"){ currentLabel="store"; currentDeptName=null; }
      else if(label==="store" || hasExplicitStoreOwner(seg)){ currentLabel="store"; currentDeptName=null; }
      else { currentLabel=label; currentDeptName=label==="dept" ? deptName : null; }
    }
    const geekSegments=labeledSegments.filter(x=>x.label==="geek").map(x=>x.seg);
    // Overlapping departments: a pharmacy/optical/etc. ask reads
    // only that department's schedule, never the main store's. A
    // disclaimer alone is not department evidence. The department
    // word must trail the business name ("Walmart pharmacy",
    // "Walmart auto center"): inside a longer name it is part of
    // the store itself ("NAPA Auto Parts", "Advance Auto Parts"),
    // and treating it as a department discarded the store's own
    // opening schedule.
    if(askedDept && !askedGeekSquad){
      // Walmart names the department both ways: an "auto care
      // center" ask reads an "Auto Center Hours" heading and the
      // reverse, never the main store's schedule.
      const deptRe=/^auto (?:care )?center$/.test(askedDept)
        ? /\bauto\s+(?:care\s+)?center\b/i
        : new RegExp(`\\b${askedDept.replace(/\s+/g,"\\s+")}\\b`,"i");
      const askedDeptName=normDeptName(askedDept);
      // The department's part of a segment runs from its own
      // owner heading/prose to the next owner: another
      // department, the store, or Geek Squad. Slicing at the
      // first department word instead let a store schedule, or
      // a second department's schedule riding after the asked
      // department's heading, verify the asked department.
      const deptSlice=(seg:string)=>{
        const owners=deptOwnerMatches(seg);
        const own=owners.find(o=>o.name===askedDeptName);
        if(!own) return "";
        // A store heading immediately completing the
        // department heading ("Pharmacy Store Hours:") is not
        // a boundary; a store owner after the department
        // schedule is.
        let storeBoundary=-1;
        for(let offset=own.index+1; offset<seg.length;){
          const rel=storeOwnerIndex(seg.slice(offset));
          if(rel<0) break;
          const candidate=offset+rel;
          if(/^\s*(?:main\s+)?store\s+(?:hours?|hrs)\b/i.test(seg.slice(candidate))
            && !/\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*[-–]|\bclosed\b/i.test(seg.slice(own.index,candidate))){
            offset=candidate+5;
            continue;
          }
          storeBoundary=candidate;
          break;
        }
        const boundaries=[
          ...owners.filter(o=>o.index>own.index && o.name!==askedDeptName).map(o=>o.index),
          storeBoundary,
          geekOwnerIndex(seg.slice(own.index+1))>=0 ? own.index+1+geekOwnerIndex(seg.slice(own.index+1)) : -1,
        ].filter(i=>i>own.index).sort((a,b)=>a-b);
        return seg.slice(own.index,boundaries[0] ?? undefined);
      };
      // Explicit department evidence: segments this department
      // owns, its continuations (the department word does not
      // repeat), and its slice of a mixed segment. A segment
      // merely mentioning the department ("Pharmacy services
      // during store hours Tuesday: 6-11", "Walmart Pharmacy
      // Muskegon Store Hours: Tuesday: 6-11") is not evidence.
      const explicit=labeledSegments.flatMap(x=>{
        if(x.label==="dept" && x.deptName===askedDeptName && segmentHasSchedule(x.seg))
          return [deptOwnerMatches(x.seg).some(o=>o.name===askedDeptName) ? deptSlice(x.seg) : x.seg];
        if(deptOwnerMatches(x.seg).some(o=>o.name===askedDeptName)) return [deptSlice(x.seg)];
        return [];
      }).filter(Boolean);
      if(explicit.length) return `${r.title} ${explicit.join(". ")}`;
      // URL slugs hyphenate the department (".../auto-care-center",
      // ".../vision-center"): normalize separators or a generic
      // title leaves the department's own page unrecognized and
      // its schedule discarded. On the department's own page an
      // unlabeled schedule is the department's only when no
      // explicit owner schedule rides in the snippet: an
      // unlabeled store schedule before the department heading,
      // or after a reset, must not fill the department's day.
      const deptPage=deptRe.test(r.title) || deptRe.test(r.url.replace(/[-_]+/g," "));
      const anyExplicitOwner=labeledSegments.some(x=>segmentHasSchedule(x.seg)
        && (x.label==="dept" || x.label==="geek" || hasExplicitStoreOwner(x.seg) || deptOwnerMatches(x.seg).length>0));
      if(deptPage && !anyExplicitOwner){
        const own=labeledSegments.filter(x=>x.label===null && segmentHasSchedule(x.seg)).map(x=>x.seg);
        return own.length ? `${r.title} ${own.join(". ")}` : null;
      }
      // A name-adjacent schedule with no explicit owner
      // anywhere ("Walmart Pharmacy Muskegon Tuesday: 9-7" on
      // the main store page) is the department's; a services
      // mention or a store heading in the segment is not.
      if(!labeledSegments.some(x=>deptOwnerMatches(x.seg).length>0)){
        const adjacent=labeledSegments.filter(x=>x.label===null && segmentHasSchedule(x.seg)
          && deptRe.test(x.seg) && storeOwnerIndex(x.seg)<0
          && !/\b(?:services?|repairs?|support|available)\b/i.test(x.seg))
          .map(x=>x.seg.slice(Math.max(0,x.seg.search(deptRe))));
        return adjacent.length ? `${r.title} ${adjacent.join(". ")}` : null;
      }
      return null;
    }
    if(askedGeekSquad){
      if(titleGeek || urlGeek){
        // The department page's own schedule is Geek Squad evidence
        // unless every schedule segment is explicitly the store's.
        // Store-labeled segments riding on the page (a store
        // closure sentence after the department schedule) are
        // excluded, never relabeled as department hours.
        const scheduleSegments=segments.map(x=>x.seg).filter(segmentHasSchedule);
        if(scheduleSegments.length && scheduleSegments.every(isStoreScheduleSegment)) return null;
        const ownSegments=labeledSegments.filter(x=>x.label!=="store").map(x=>x.seg);
        return ownSegments.length ? `${r.title} ${ownSegments.join(". ")}` : null;
      }
      return geekSegments.length ? `${r.title} ${geekSegments.join(". ")}` : null;
    }
    // A department page (title or URL) never verifies store hours,
    // even when its snippet carries a store-hours label: the dated
    // list on that page is the department's schedule.
    if(titleGeek || urlGeek) return null;
    // Same rule for other departments: a generic-titled page whose
    // URL slug names the department (".../auto-care-center",
    // ".../pharmacy") carries that department's unlabeled
    // schedule, not the main store's. Only an explicitly
    // main-store-labeled segment riding on the page is store
    // evidence. Bare "auto" is excluded: it rides inside store
    // names ("NAPA Auto Parts") that are the store itself.
    const deptPageRe=/\b(auto care center|auto center|tire center|garden center|photo center|vision center|optical center|health clinic|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire)\b/i;
    // A department word inside the asked brand ("Discount Tire",
    // "Olive Garden", "CVS Pharmacy") or inside the place city
    // ("Garden Grove") does not make this a department page:
    // strip those phrases before testing, or the store's own
    // schedule is discarded as a department's. A genuine
    // department riding after the chain ("Walmart pharmacy",
    // ".../garden-center") survives the strip and still labels.
    const stripBrandPlace=(s:string)=>{
      let out=s.replace(/[-_]+/g," ");
      // The shorthand "CVS" ask still names the "CVS Pharmacy"
      // storefront, slash form included; stripping only "CVS"
      // would leave "Pharmacy" labeling a department page.
      const phrases=[turn.business, turn.place.split(",")[0]];
      if(brandKey==="cvs" || brandKey==="cvs pharmacy") phrases.unshift("cvs pharmacy");
      for(const phrase of phrases){
        const p=phrase.trim().toLowerCase();
        if(p) out=out.replace(new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/\s+/g,"[\\s/]+")}\\b`,"gi")," ");
      }
      // A category listing ("Tire stores Muskegon") is not a
      // department page.
      out=out.replace(/\b(?:tire|garden|photo|bank|fuel|pharmacy|optical|vision|clinic|bakery|deli|salon)\s+(?:stores|locations|shops)\b/gi," ");
      return out;
    };
    // Explicit store parts of mixed segments count even when
    // the segment label is the department's or Geek Squad's;
    // storeEvidenceSegment returns "" for a department-only
    // segment, so nothing department-owned leaks through.
    const explicitStoreSegments=labeledSegments.flatMap(x=>{
      if(x.label==="store") return [storeEvidenceSegment(x.seg)];
      // A department/Geek continuation segment carries no
      // owner word of its own; only a segment that itself
      // contains the other owner plus an explicit store part
      // contributes, never the continuation whole.
      if((x.label==="dept" || x.label==="geek")
        && (deptOwnerMatches(x.seg).length>0 || geekOwnerIndex(x.seg)>=0)){
        const slice=storeEvidenceSegment(x.seg);
        return slice && slice!==x.seg ? [slice] : [];
      }
      return [];
    }).filter(Boolean);
    if(deptPageRe.test(stripBrandPlace(r.title)) || deptPageRe.test(stripBrandPlace(r.url))){
      return explicitStoreSegments.length ? `${r.title} ${explicitStoreSegments.join(". ")}` : null;
    }
    // An unlabeled name-adjacent department schedule
    // ("Walmart Pharmacy Muskegon Tuesday: 9-7") belongs to
    // that department, not the main store, unless a services
    // mention ties it to store hours.
    const nullStoreSegments=labeledSegments.filter(x=>{
      if(x.label!==null) return false;
      // Brand-owned department words are blanked first ("Tire
      // Center Hours" at Discount Tire heads the store), then
      // the place city ("Garden Grove") is stripped.
      const placePhrase=turn.place.split(",")[0].trim();
      const stripped=blankBrand(x.seg).replace(new RegExp(`\\b${placePhrase.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/\s+/g,"[\\s/]+")}\\b`,"gi")," ");
      const deptIdx=stripped.search(new RegExp(`\\b(?:${deptNameAlt})\\b`,"i"));
      if(deptIdx<0) return true;
      if(/\b(?:services?|repairs?|support|available)\b[^.!?]*\bduring store hours\b/i.test(x.seg)) return true;
      const scheduleIdx=x.seg.search(new RegExp(`\\b(?:${geekWeekday})\\b|\\d{1,2}:\\d{2}`,"i"));
      return scheduleIdx>=0 && deptIdx>scheduleIdx;
    }).map(x=>storeEvidenceSegment(x.seg)).filter(Boolean);
    const storeSegments=[...explicitStoreSegments,...nullStoreSegments];
    return storeSegments.length ? `${r.title} ${storeSegments.join(". ")}` : null;
  };
  const matching=results.filter(r=>{
    const text=`${r.title} ${r.description} ${r.url}`;
    const n=` ${norm(text)} `;
    if(!businessTokens.every(t=>n.includes(` ${t} `) || n.includes(t))) return false;
    // A different chain whose name contains the asked brand is
    // never evidence for it: "Mavis Discount Tire" and "Tire
    // Discounters" are not Discount Tire, however the tokens
    // line up. The competing chain's own page (title or host)
    // rejects the whole result; a competing mention or segment
    // inside a genuine or aggregator snippet is sliced out per
    // segment by chainSlice, not allowed to poison the rest.
    const competingChains:Record<string,{phrases:string[];hosts:string[]}>={
      "discount tire":{phrases:["mavis discount tire","tire discounters"],hosts:["mavistire.","tirediscounters."]},
    };
    const competing=competingChains[norm(turn.business)];
    if(competing && (competing.phrases.some(p=>` ${norm(r.title)} `.includes(` ${p} `))
      || competing.hosts.some(h=>r.url.toLowerCase().includes(h)))) return false;
    if(!evidenceText(r)) return false;
    if(isAddress) {
      // A street address or ZIP pins one branch: the result must carry that
      // exact address/ZIP, not merely the business name. A named facility
      // (place === business) is already pinned by the business tokens.
      if(/^\d/.test(turn.place)) return norm(text).includes(norm(turn.place));
      return true;
    }
    if(!norm(text).includes(norm(city))) return false;
    if(stateRaw) {
      const hasState=norm(text).includes(norm(stateName)) || new RegExp(`\\b${stateAbbr}\\b`).test(text);
      if(!hasState) return false;
    }
    return true;
  });
  const time="(\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?))";
  const days=turn.weekday ? [turn.weekday] : ["Saturday","Sunday"];
  const found=new Map<string,{sentence:string;source:string}>();
  // Exact target date per weekday, parsed from the turn's own label
  // ("Tuesday, December 29, 2026"; weekend labels carry both dates).
  const targetDates=new Map<string,{month:number;day:number;year:number}>();
  for(const m of turn.dateLabel.matchAll(/(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/g)){
    const month=STORE_MONTHS[m[2].toLowerCase()];
    if(month!==undefined) targetDates.set(m[1],{month,day:Number(m[3]),year:Number(m[4])});
  }
  const monthAlt="january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec";
  const datedTime="((?:1[0-2]|[1-9])(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?))";
  // Official store pages (Best Buy) render a dated list with weekday
  // and date concatenated and entries run together:
  // "MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM".
  // Only an entry whose month/day (and year, when present) exactly
  // matches the asked date verifies; a stale dated list never does.
  //
  // Concatenation can be genuinely ambiguous: "TuesdayMar. 311:00"
  // splits as Mar 3 at 11:00 or Mar 31 at 1:00, and "TuesdayDec.
  // 112:00" as Dec 1 at 12:00 or Dec 11 at 2:00. The asked date must
  // never select the split (that is circular: a stale Mar 31 list
  // would "verify" Mar 3). Instead the immediate neighbor entries in
  // the dated list prove which week it belongs to: Mar 2 / Mar 4
  // neighbors prove Mar 3, Mar 30 / Apr 1 neighbors prove Mar 31, and
  // an isolated ambiguous entry verifies neither split. Splits with
  // only one valid reading need no neighbors (Dec 29 at 10, Mar 7 at
  // 11 because Mar 71 is not a date, Feb 3 at 11 because Feb 31 is
  // not a date), and neither do explicit separators, ordinals, or
  // years.
  const weekdayAlt="Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday";
  const weekdayIdx:Record<string,number>={Sunday:0,Monday:1,Tuesday:2,Wednesday:3,Thursday:4,Friday:5,Saturday:6};
  const maxMonthDay=[31,29,31,30,31,30,31,31,30,31,30,31];
  type DatedOption={month:number;day:number;year?:number;range:[string,string]|null};
  type DatedEntry={index:number;end:number;weekday:string;ambiguous:boolean;options:DatedOption[]};
  const datedEntries=(text:string):DatedEntry[]=>{
    const re=new RegExp(`(${weekdayAlt})\\s*,?\\s*(${monthAlt})\\.?\\s*(\\d{1,2})(st|nd|rd|th)?(?:\\s*,\\s*(\\d{4}))?(\\s*[:\\-–]?\\s*)(closed|${datedTime}\\s*(?:-|–|to)\\s*${datedTime})`,"gi");
    const entries:DatedEntry[]=[];
    for(const m of text.matchAll(re)){
      const weekday=m[1][0].toUpperCase()+m[1].slice(1).toLowerCase();
      const month=STORE_MONTHS[m[2].toLowerCase()];
      const dayNum=Number(m[3]);
      const closed=/^closed$/i.test(m[7]);
      const options:DatedOption[]=[];
      if(dayNum>=1 && dayNum<=maxMonthDay[month]){
        options.push({month,day:dayNum,year:m[5]?Number(m[5]):undefined,range:closed?null:[m[8],m[9]]});
      }
      // Alternate split of a concatenated day+hour: the day's second
      // digit is the opening hour's first digit ("311:00" read as
      // day 31 at 1:00 is also day 3 at 11:00). Only when nothing
      // separates day from hour: no ordinal, no year, no separator,
      // and the parsed opening hour is a single digit 1 or 2.
      let ambiguous=false;
      const openHour=!closed && m[8].match(/^([12])(?::|\s*[ap])/i);
      if(!m[4] && !m[5] && m[6]==="" && openHour && dayNum%10===1){
        const altDay=Math.floor(dayNum/10);
        if(altDay>=1 && altDay<=maxMonthDay[month]){
          options.push({month,day:altDay,range:[`${10+Number(openHour[1])}${m[8].slice(1)}`,m[9]]});
          ambiguous=options.length>1;
        }
      }
      entries.push({index:m.index,end:m.index+m[0].length,weekday,ambiguous,options});
    }
    return entries;
  };
  // An ambiguous entry verifies only when its immediate list
  // neighbors (adjacent dated entries, run together or separated by
  // a few punctuation characters) all sit on the calendar dates the
  // asked date implies. A distant dated mention is not a neighbor,
  // and one contradicting neighbor rejects the entry.
  const neighborsProve=(text:string,entries:DatedEntry[],entry:DatedEntry,day:string,target:{month:number;day:number;year:number}):boolean=>{
    const gapOk=(gap:string)=>gap.length<=6 && /^[\s·•|,;\/\-–—]*$/.test(gap);
    const prev=[...entries].reverse().find(e=>e.end<=entry.index);
    const next=entries.find(e=>e.index>=entry.end);
    const neighbors:Array<{entry:DatedEntry;sign:number}>=[];
    if(prev && gapOk(text.slice(prev.end,entry.index))) neighbors.push({entry:prev,sign:-1});
    if(next && gapOk(text.slice(entry.end,next.index))) neighbors.push({entry:next,sign:1});
    if(!neighbors.length) return false;
    return neighbors.every(({entry:neighbor,sign})=>{
      const delta=sign<0
        ? ((weekdayIdx[day]-weekdayIdx[neighbor.weekday]+7)%7 || 7)
        : ((weekdayIdx[neighbor.weekday]-weekdayIdx[day]+7)%7 || 7);
      const expected=new Date(Date.UTC(target.year,target.month,target.day+sign*delta));
      return neighbor.options.some(o=>
        o.month===expected.getUTCMonth()
        && o.day===expected.getUTCDate()
        && (!o.year || o.year===expected.getUTCFullYear()));
    });
  };
  const datedEvidence=(text:string,day:string):{closed:boolean;range:[string,string]|null}|null=>{
    const target=targetDates.get(day);
    if(!target) return null;
    const entries=datedEntries(text);
    for(const entry of entries){
      if(entry.weekday!==day) continue;
      for(const option of entry.options){
        if(option.month!==target.month || option.day!==target.day) continue;
        if(option.year && option.year!==target.year) continue;
        if(entry.ambiguous && !neighborsProve(text,entries,entry,day,target)) continue;
        return {closed:option.range===null,range:option.range};
      }
    }
    return null;
  };
  // The same pages emit compact schema hours: grouped two-letter days
  // with 24-hour ranges ("Hours: Mo,Tu,We,Sa 10:00-21:00, Th
  // 10:00-19:00"). 00:00-00:00 is the schema's closed marker.
  const compactEvidence=(text:string,day:string):{closed:boolean;range:[string,string]|null}|null=>{
    const seg=text.match(/\bhours?\s*:\s*([^.;]+)/i)?.[1];
    if(!seg) return null;
    const abbr:Record<string,string>={Sunday:"Su",Monday:"Mo",Tuesday:"Tu",Wednesday:"We",Thursday:"Th",Friday:"Fr",Saturday:"Sa"};
    const fmt24=(h:number,min:string)=>{
      const suffix=h<12||h===24?"AM":"PM";
      const hour=h%12===0?12:h%12;
      return `${hour}:${min} ${suffix}`;
    };
    for(const m of seg.matchAll(/\b((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:\s*,\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))*)\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)){
      if(!m[1].split(",").map(x=>x.trim()).includes(abbr[day])) continue;
      const [h1,h2]=[Number(m[2]),Number(m[4])];
      if(h1>23||h2>24||Number(m[3])>59||Number(m[5])>59) continue;
      if(h1===0&&h2===0&&m[3]==="00"&&m[5]==="00") return {closed:true,range:null};
      return {closed:false,range:[fmt24(h1,m[3]),fmt24(h2,m[5])]};
    }
    return null;
  };
  // Evidence ranking: the business's own domain outranks every
  // third-party listing, whatever shape each emits and wherever
  // search ranked them. A live retest cited storeopeninghours
  // 11 AM-7 PM over the official Best Buy page's 10 AM-9 PM because
  // the aggregator came first in generic results. Within a tier,
  // exact dated beats compact schema beats generic weekday phrasing.
  // Candidates at the winning tier+strength that disagree verify
  // nothing: first-wins guessing is how wrong hours get cited.
  const hostOf=(url:string)=>{
    try{ return new URL(url).hostname.toLowerCase().replace(/^www\./,""); }
    catch{ return (url.toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^\/:?#]+)/)?.[1] ?? ""); }
  };
  const businessSlug=turn.business.toLowerCase().replace(/[^a-z0-9]+/g,"");
  const slugAliases:Record<string,string[]>={cvspharmacy:["cvs"],walmartsupercenter:["walmart"],wholefoods:["wholefoodsmarket"],wholefoodsmarket:["wholefoods"],napaautoparts:["napaonline"],oreillyautoparts:["oreillyauto"],dunkindonuts:["dunkin"],dunkin:["dunkindonuts"],geeksquad:["bestbuy"],geeksquadatbestbuy:["bestbuy","geeksquad"],targetcorporation:["target"],costcowholesale:["costco"],amazonfresh:["amazon"],
    // Possessive brands: the official domain carries the s even when
    // the ask drops it ("Trader Joe" -> traderjoes.com). Only known
    // possessive brands alias; a blanket +s would mint lookalikes.
    traderjoe:["traderjoes"],mcdonald:["mcdonalds"],lowe:["lowes"],domino:["dominos"],wendy:["wendys"]};
  // The first token alone is an official slug only when the rest of
  // the name is a generic descriptor ("CVS Pharmacy" -> cvs.com).
  // Otherwise it mints lookalikes: "Best Buy" must not make best.com
  // official, nor "Geek Squad" geek.com.
  const genericDescriptors=new Set(["pharmacy","supercenter","corporation","inc","llc","company","store","stores","market","fresh","express","warehouse","wholesale","club","outlet","superstore","hypermarket"]);
  const firstTokenSlug=businessTokens.length>1 && businessTokens.slice(1).every(t=>genericDescriptors.has(t))
    ? businessTokens[0] : "";
  const officialSlugs=new Set([businessSlug,businessTokens.join(""),firstTokenSlug,...(slugAliases[businessSlug] ?? [])].filter(x=>x.length>=3));
  // Which country a result's branch sits in. An explicit province
  // or state in the ask pins it. Province-less asks ("Toronto")
  // take the country from the evidence itself: city+region
  // adjacency first, then locale, postal/ZIP, and region names.
  // Toronto, Ontario and Toronto, Ohio are different branches, and
  // each country's official domain is official only for its own.
  const explicitCountry: "CA"|"US"|null=
    CA_PROVINCES[stateRaw.toLowerCase()] || Object.values(CA_PROVINCES).includes(stateRaw.toUpperCase()) ? "CA"
    : US_STATES[stateRaw.toLowerCase()] || Object.values(US_STATES).includes(stateRaw.toUpperCase()) ? "US"
    : null;
  const resultCountry=(r:{title:string;url:string;description:string}): "CA"|"US"|null=>{
    if(explicitCountry) return explicitCountry;
    const text=`${r.title} ${r.description}`;
    const n=` ${norm(text)} `;
    const cityNorm=norm(city);
    // City matches any casing; the region abbreviation must stay
    // uppercase so "Toronto on Tuesday" is not Ontario evidence.
    const cityPattern=city.split("").map(c=>/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("");
    const adjacent=new Set<string>();
    for(const [name,abbr] of Object.entries(CA_PROVINCES)){
      if(n.includes(` ${cityNorm} ${name} `) || new RegExp(`${cityPattern},?\\s+${abbr}\\b`).test(text)) adjacent.add("CA");
    }
    for(const [name,abbr] of Object.entries(US_STATES)){
      if(n.includes(` ${cityNorm} ${name} `) || new RegExp(`${cityPattern},?\\s+${abbr}\\b`).test(text)) adjacent.add("US");
    }
    if(adjacent.size===1) return [...adjacent][0] as "CA"|"US";
    if(adjacent.size>1) return null;
    const signals=new Set<string>();
    if(/(?:^|[\/_-])(?:en|fr)-ca(?:[\/_-]|$)/i.test(r.url)) signals.add("CA");
    if(/(?:^|[\/_-])en-us(?:[\/_-]|$)/i.test(r.url)) signals.add("US");
    if(/\bcanada\b|\bcanadian\b/i.test(text)
      || /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s?\d[ABCEGHJ-NPRSTV-Z]\d\b/.test(text)
      || Object.keys(CA_PROVINCES).some(name=>n.includes(` ${name} `))
      || /,\s*(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\b/.test(text)) signals.add("CA");
    if(/\bunited states\b|\busa\b/i.test(text)
      || /\b\d{5}(?:-\d{4})?\b/.test(text)
      || Object.keys(US_STATES).some(name=>name!=="georgia" && name!=="washington" && n.includes(` ${name} `))
      || /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\b/.test(text)) signals.add("US");
    return signals.size===1 ? [...signals][0] as "CA"|"US" : null;
  };
  const isOfficial=(r:{title:string;url:string;description:string})=>{
    const host=hostOf(r.url);
    if(!host) return false;
    const labels=host.split(".");
    // The business slug must be the registrable label: subdomains of
    // it are official (stores.bestbuy.com); lookalikes are not
    // (bestbuy.com.evil.example, evilbestbuy.com,
    // bestbuy.storeopeninghours.com).
    let suffix: string[] | null=null;
    for(let i=0;i<labels.length;i++){
      if(!officialSlugs.has(labels[i].replace(/-/g,""))) continue;
      const rest=labels.slice(i+1);
      if(rest.length===1 && /^[a-z]{2,}$/.test(rest[0])) suffix=rest;
      else if(rest.length===2 && ["co","com","org","net","ac"].includes(rest[0]) && /^[a-z]{2}$/.test(rest[1])) suffix=rest;
    }
    if(!suffix) return false;
    // A foreign operation's domain does not verify this branch:
    // bestbuy.ca does not verify a Michigan store, bestbuy.com does
    // not verify an Ontario one, and bestbuy.co.uk verifies neither.
    // With no country evidence either way (province-less ask, bare
    // snippet), each domain stays an official candidate and the
    // conflict rule above decides instead of a default country.
    const country=resultCountry(r);
    const tld=suffix[suffix.length-1];
    if(tld==="ca") return country!=="US";
    if(tld==="us") return country!=="CA";
    if(tld==="com" && suffix.length===1) return country!=="CA";
    if(tld.length===2 && !["io","co","me","tv","ai"].includes(tld)) return country===null;
    return true;
  };
  const aggregatorHosts=["storeopeninghours","hours-locations","openinghours","storehours","hoursguide","storeopeningtimes","openingtimes","findopen","yelp.","tripadvisor.","mapquest.","chamberofcommerce."];
  const tierOf=(r:{title:string;url:string;description:string})=>isOfficial(r) ? 0 : aggregatorHosts.some(h=>hostOf(r.url).includes(h)) ? 2 : 1;
  // An official page for the asked branch vetoes third-party hours
  // even when its snippet carries no parseable schedule for the
  // asked day. Selection below only sees candidates, so an official
  // result whose hours did not parse was invisible and an aggregator
  // answered alone: staging cited storeopeninghours 11 AM-7 PM for
  // Wednesday, December 30, 2026 while the official Muskegon store
  // page rode first in the sources list, and a tier-1 listing could
  // still fill the same gap. Official wins or the answer is an
  // honest couldn't-verify (the resolver fetches the official page
  // itself before settling for that). The veto is bounded to the
  // asked entity at the asked branch: a department page (Geek Squad,
  // pharmacy, ...) never vetoes main-store hours, the main store
  // page never vetoes a department ask, and another branch's
  // official page vetoes nothing here.
  const officialBranchResults=results.filter(r=>{
    if(!isOfficial(r)) return false;
    const titleUrl=`${r.title} ${r.url.replace(/[-_]+/g," ")}`;
    if(askedGeekSquad){
      if(!/\bgeek\s*squad\b/i.test(titleUrl) && !/geeksquad/i.test(r.url)) return false;
    } else if(askedDept){
      const deptRe=/^auto (?:care )?center$/.test(askedDept)
        ? /\bauto\s+(?:care\s+)?center\b/i
        : new RegExp(`\\b${askedDept.replace(/\s+/g,"\\s+")}\\b`,"i");
      if(!deptRe.test(titleUrl)) return false;
    } else {
      if(/\bgeek\s*squad\b/i.test(r.title) || /geek-?squad/i.test(r.url)) return false;
      // A department word inside the asked brand ("Discount Tire")
      // or the place city ("Garden Grove") is not a department
      // page; strip those phrases before testing, mirroring
      // evidenceText. A genuine department riding after the chain
      // (".../pharmacy") survives the strip and still labels.
      let stripped=titleUrl;
      const phrases=[turn.business,turn.place.split(",")[0]];
      if(brandKey==="cvs" || brandKey==="cvs pharmacy") phrases.unshift("cvs pharmacy");
      for(const phrase of phrases){
        const p=phrase.trim().toLowerCase();
        if(p) stripped=stripped.replace(new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/\s+/g,"[\\s/]+")}\\b`,"gi")," ");
      }
      stripped=stripped.replace(/\b(?:tire|garden|photo|bank|fuel|pharmacy|optical|vision|clinic|bakery|deli|salon)\s+(?:stores|locations|shops)\b/gi," ");
      if(/\b(auto care center|auto center|tire center|garden center|photo center|vision center|optical center|health clinic|pharmacy|optical|vision|clinic|bakery|deli|salon|bank|fuel|garden|photo|tire)\b/i.test(stripped)) return false;
    }
    const text=`${r.title} ${r.description} ${r.url}`;
    const n=` ${norm(text)} `;
    if(!businessTokens.every(t=>n.includes(` ${t} `) || n.includes(t))) return false;
    if(isAddress){
      if(/^\d/.test(turn.place)) return norm(text).includes(norm(turn.place));
      return true;
    }
    if(!norm(text).includes(norm(city))) return false;
    if(stateRaw && !(norm(text).includes(norm(stateName)) || new RegExp(`\\b${stateAbbr}\\b`).test(text))) return false;
    return true;
  });
  const officialBranchPresent=officialBranchResults.length>0;
  if(probe){
    probe.officialBranchUrls=[...new Set(officialBranchResults.map(r=>r.url).filter(Boolean))];
  }
  const toMinutes=(t:string)=>{
    const m=t.toLowerCase().match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?/);
    if(!m) return null;
    return (Number(m[1])%12+(m[3]==="p"?12:0))*60+Number(m[2] ?? 0);
  };
  type Candidate={sentence:string;source:string;tier:number;mode:number;index:number;closed:boolean;open:number|null;close:number|null;complete:number};
  const candidates=new Map<string,Candidate[]>();
  const addCandidate=(day:string,c:Candidate)=>{
    const list=candidates.get(day) ?? [];
    list.push(c);
    candidates.set(day,list);
  };
  const modeRank={dated:0,compact:1,generic:2} as const;
  for(const mode of ["dated","compact","generic"] as const){
    matching.forEach((r,index)=>{
      // Geek Squad hours may vary from the store's, in every shape:
      // each ask reads only its own schedule segments.
      const text=evidenceText(r);
      if(!text) return;
      const source=`${r.title}${r.url ? ` (${r.url})` : ""}`;
      const tier=tierOf(r);
      for(const day of days){
        const dayLabel=turn.weekday ? turn.dateLabel : day;
        const base={source,tier,mode:modeRank[mode],index};
        if(mode!=="generic"){
          const evidence=mode==="dated" ? datedEvidence(text,day) : compactEvidence(text,day);
          if(!evidence) continue;
          if(evidence.closed) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} is closed on ${dayLabel}`,closed:true,open:null,close:null,complete:2});
          else if(evidence.range) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} is open ${evidence.range[0]} - ${evidence.range[1]} on ${dayLabel}`,closed:false,open:toMinutes(evidence.range[0]),close:toMinutes(evidence.range[1]),complete:2});
          continue;
        }
        const closedDay=new RegExp(`${day}[^a-z0-9]{0,20}closed\\b`,"i").test(text)
          || new RegExp(`\\bclosed\\s*(?:on\\s+)?\\(?${day}\\)?\\b`,"i").test(text);
        // A weekday immediately followed by a month/date is the next
        // dated entry's label, not attribution for the range before
        // it ("...10:00 PMTuesdayDec. 29..." is Monday's range).
        const range=closedDay ? null : text.match(new RegExp(`${day}[^0-9]{0,30}${time}\\s*(?:-|–|to)\\s*${time}`,"i"))
          ?? text.match(new RegExp(`${time}\\s*(?:-|–|to)\\s*${time}[^a-z]{0,12}${day}(?!\\s*,?\\s*(?:${monthAlt})\\.?\\s*\\d)`,"i"));
        const opens=closedDay ? null : text.match(new RegExp(`${day}[^.]{0,40}opens?\\s+(?:at\\s+)?${time}`,"i"))
          ?? text.match(new RegExp(`opens?\\s+(?:at\\s+)?${time}[^.]{0,30}\\b${day}\\b`,"i"))
          // "The store opens Tuesday at 7:30 AM": the weekday rides
          // between the verb and the time.
          ?? text.match(new RegExp(`opens?\\s+(?:on\\s+)?${day}\\s+(?:at\\s+)?${time}`,"i"));
        const closes=closedDay ? null : text.match(new RegExp(`${day}[^.]{0,40}closes?\\s+(?:at\\s+)?${time}`,"i"))
          ?? text.match(new RegExp(`closes?\\s+(?:at\\s+)?${time}[^.]{0,30}\\b${day}\\b`,"i"))
          ?? text.match(new RegExp(`closes?\\s+(?:on\\s+)?${day}\\s+(?:at\\s+)?${time}`,"i"));
        if(closedDay) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} is closed on ${dayLabel}`,closed:true,open:null,close:null,complete:2});
        else if(range) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} is open ${range[1]} - ${range[2]} on ${dayLabel}`,closed:false,open:toMinutes(range[1]),close:toMinutes(range[2]),complete:2});
        else if(opens && closes) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} is open ${opens[1]} - ${closes[1]} on ${dayLabel}`,closed:false,open:toMinutes(opens[1]),close:toMinutes(closes[1]),complete:2});
        else if(turn.ask==="close" && closes) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} closes at ${closes[1]} on ${dayLabel}`,closed:false,open:null,close:toMinutes(closes[1]),complete:1});
        else if(turn.ask!=="close" && opens) addCandidate(day,{...base,sentence:`${turn.business} in ${turn.place} opens at ${opens[1]} on ${dayLabel}`,closed:false,open:toMinutes(opens[1]),close:null,complete:1});
      }
    });
  }
  for(const day of days){
    const list=candidates.get(day);
    if(!list?.length) continue;
    const tier=Math.min(...list.map(c=>c.tier));
    // Third-party-only evidence for this day, with the official
    // branch page present but unparseable for it, verifies
    // nothing: the honest couldn't-verify below beats citing
    // hours the official source did not confirm.
    if(officialBranchPresent && tier>0) continue;
    const inTier=list.filter(c=>c.tier===tier);
    const mode=Math.min(...inTier.map(c=>c.mode));
    const winners=inTier.filter(c=>c.mode===mode);
    const conflict=winners.some((a,i)=>winners.slice(i+1).some(b=>
      a.closed!==b.closed
      || (a.open!==null && b.open!==null && a.open!==b.open)
      || (a.close!==null && b.close!==null && a.close!==b.close)));
    if(conflict) continue;
    winners.sort((a,b)=>b.complete-a.complete || a.index-b.index);
    found.set(day,{sentence:winners[0].sentence,source:winners[0].source});
  }
  if(found.size){
    const parts=days.filter(d=>found.has(d)).map(d=>found.get(d)!);
    const sources=[...new Set(parts.map(p=>p.source))];
    return `${parts.map(p=>p.sentence).join(". ")}. Source: ${sources.join("; ")}.`;
  }
  const wanted=turn.ask==="close" ? "closing time" : "exact hours";
  return `I searched for ${turn.business} in ${turn.place} for ${turn.dateLabel}, but I couldn't verify that branch's ${wanted} from the results, so I won't guess. Try the branch ZIP or street name and I will check again.`;
}

/**
 * Store-hours answer with official-page extraction.
 *
 * Snippets alone left the exact Muskegon sequence at couldn't-verify
 * even though the official branch page publishes its schedule: the
 * snippet carried a disclaimer / a dated list ending before the
 * asked day. When snippet formatting verifies nothing and an
 * official page for the asked branch is among the results, fetch
 * that page (SSRF-safe, bounded to two candidates) and extract its
 * structured/dated schedule, then re-run the same formatter so every
 * ownership, conflict, and official-wins rule still decides. Any
 * failure — fetch error, redirect to a different branch, ambiguous
 * page, stale weekly schema for a far-off date — keeps the honest
 * couldn't-verify. Third-party pages are never fetched for this:
 * official wins or unavailable, never an aggregator fill-in.
 */
export type OfficialPageFetch = (
  url: string,
) => Promise<{ url: string; content: string } | null>;

function storeHoursTargetDates(
  turn: Extract<StoreHoursTurn, { kind: "search" }>,
): Array<{ month: number; day: number; year: number }> {
  const dates: Array<{ month: number; day: number; year: number }> = [];
  for (const match of turn.dateLabel.matchAll(
    /(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/g,
  )) {
    const month = STORE_MONTHS[match[1].toLowerCase()];
    if (month !== undefined) {
      dates.push({ month, day: Number(match[2]), year: Number(match[3]) });
    }
  }
  return dates;
}

/**
 * Same branch page after redirects: host may gain/lose a locale or
 * www label and the path a locale prefix or trailing slash, but the
 * branch-identifying path segments must survive. A redirect to a
 * city listing, homepage, or another branch rejects the fetch.
 */
function sameBranchPage(requested: string, finalUrl: string): boolean {
  try {
    const a = new URL(requested);
    const b = new URL(finalUrl);
    const registrable = (host: string) =>
      host.toLowerCase().replace(/^www\./, "").split(".").slice(-2).join(".");
    if (registrable(a.hostname) !== registrable(b.hostname)) return false;
    const segments = (url: URL) =>
      url.pathname
        .toLowerCase()
        .split("/")
        .filter(Boolean)
        .filter((segment) => !/^[a-z]{2}(?:-[a-z]{2})?$/.test(segment));
    const aSegments = segments(a);
    const bSegments = segments(b);
    if (!aSegments.length) return false;
    // The requested branch slug must still be the final page's slug.
    return aSegments[aSegments.length - 1] === bSegments[bSegments.length - 1];
  } catch {
    return false;
  }
}

export async function resolveStoreHoursSearchResult(
  turn: Extract<StoreHoursTurn, { kind: "search" }>,
  results: StoreHoursSearchResult[],
  fetchOfficialPage: OfficialPageFetch,
  now: Date = new Date(),
): Promise<string> {
  const probe = { officialBranchUrls: [] as string[] };
  const snippetAnswer = formatStoreHoursSearchResult(turn, results, probe);
  if (!snippetAnswer.includes("couldn't verify")) return snippetAnswer;
  if (!probe.officialBranchUrls.length) return snippetAnswer;

  const targetDates = storeHoursTargetDates(turn);
  // Branch-specific pages (deeper path, street slug) before city
  // listings; bounded to two fetches per turn.
  const candidates = [...probe.officialBranchUrls]
    .sort((a, b) => {
      const depth = (url: string) => {
        try {
          return new URL(url).pathname.split("/").filter(Boolean).length;
        } catch {
          return 0;
        }
      };
      return depth(b) - depth(a);
    })
    .slice(0, 2);

  for (const url of candidates) {
    let fetched: { url: string; content: string } | null = null;
    try {
      fetched = await fetchOfficialPage(url);
    } catch {
      fetched = null;
    }
    if (!fetched?.content || !sameBranchPage(url, fetched.url)) continue;

    const extracted = extractOfficialStoreHoursEvidence(fetched.content, {
      business: turn.business,
      place: turn.place,
      targetDates,
    });
    if (!extracted) continue;

    // Weekly compact schema describes the current week. It verifies
    // a near date (the exact tomorrow sequence) but never a far-off
    // or long-past one, where a holiday schedule could differ and
    // only exact dated evidence may answer.
    if (extracted.compact && !extracted.exactDated && targetDates.length) {
      const nowDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const near = targetDates.every((target) => {
        const diffDays =
          (Date.UTC(target.year, target.month, target.day) - nowDay) / 86_400_000;
        return diffDays >= -1 && diffDays <= 8;
      });
      if (!near) continue;
    }

    const augmented = results.map((result) =>
      result.url === url
        ? {
            ...result,
            url: fetched.url,
            description: `${result.description}. ${extracted.evidence}`,
          }
        : result,
    );
    const answer = formatStoreHoursSearchResult(turn, augmented);
    if (!answer.includes("couldn't verify")) return answer;
  }
  return snippetAnswer;
}

export function planningEstimateAnswer(message: string): string | null {
  const lower=message.toLowerCase();
  if(/\b(?:has|have|had)\b[^?]*\b(?:been|live|online|existed)\b/.test(lower)) return null;
  if(/\b(?:been live|been online|how old|age of|since when|ago)\b/.test(lower)) return null;
  if(/\bhow (?:long|many hours) did\b/.test(lower) || /\btook to (?:build|make|create|develop|design)\b/.test(lower)) return null;
  const estimate=/\bhow many hours\b[^?]*\b(?:to|for|will|would|does it take|take)\b/.test(lower)
    || /\bhow long\b[^?]*\b(?:to|will|would|does it take|take|for)\b/.test(lower);
  if(!estimate) return null;
  if(!/\b(?:build|make|create|develop|design|website|web site|one-page|page|app|project|feature)\b/.test(lower)) return null;
  if(/\bone[-\s]?page\b/.test(lower)) return "About 2-6 hours for a simple one-page website, assuming the words and photos are ready, it uses a clean layout, and there is no online store, login, or custom booking system. Add time for revisions, domain setup, and testing on phones.";
  if(/\bapp\b/.test(lower)) return "About 20-60 hours for a simple app, assuming one main workflow, basic screens, no payments, and no complex accounts or integrations. A polished store-ready version usually takes longer.";
  if(/\b(?:website|web site)\b/.test(lower)) return "About 4-10 hours for a simple website, assuming a few pages, ready words and photos, a contact form, and no online store or custom booking. Extra pages, copywriting, and revisions add time.";
  return "About 2-8 hours for a simple build, assuming the scope stays small, content is ready, and there are no payments, logins, or complex integrations. The biggest swing is revisions and how finished it needs to look.";
}

export function detectWebSearchIntent(message: string): boolean {
  const lower = message.toLowerCase();
  // Don't fire for weather queries (those are handled by weather tool)
  if (WEATHER_KEYWORDS.some((kw) => lower.includes(kw))) return false;
  if (hasLocalScopeLookup(message) && !EXPLICIT_WEB_DIRECTIVE.test(message)) return false;
  if (detectStoreHoursIntent(message)) return true;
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
const CALENDAR_WORDS =
  /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|Christmas|Thanksgiving|Easter|Halloween|Day|Eve|Year)\b/g;

export function hasDanglingReference(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length >= 80) return false;
  if (!REFERENCE_PRONOUN.test(trimmed)) return false;
  if (/\b(rain|raining|snow|snowing|weather|forecast|temperature|sunny|cloudy)\b/i.test(trimmed)) return false;
  // Calendar words are capitalized but name WHEN, not WHAT (round 3:
  // "What time does it close on Sunday?" dropped Grand Haven Library
  // because Sunday read as a proper-noun subject). Strip them before
  // the proper-noun check; same for the pronoun "I".
  const withoutCalendar = trimmed.replace(CALENDAR_WORDS, " ").replace(/\bI\b/g, " ");
  const pronounIdx = withoutCalendar.search(REFERENCE_PRONOUN);
  const beforePronoun = withoutCalendar.slice(0, pronounIdx).replace(/^\S+\s+/, "");
  // A proper noun BEFORE the pronoun names the subject in-message
  // ("Best Buy — does it open early?"); one after it is a modifier
  // (place/day) and the pronoun still leans on history.
  if (/[A-Z][a-z]+/.test(beforePronoun)) return false;
  const afterPronoun = withoutCalendar.slice(pronounIdx).replace(/^\S+\s+/, "");
  // Pronoun-subject live-fact questions dangle even with a trailing
  // place modifier ("does it close on Sunday in Michigan?").
  if (/\b(?:it|that|this)\b[^?]*\b(?:open|opens|close|closes|hours|phone|address|located|costs?|price)\b/i.test(trimmed)) {
    return true;
  }
  // Any other proper noun names its own subject — including
  // single-word places ("will it rain in Rome tomorrow" is already
  // weather-guarded; "is that near Rome?" names Rome).
  if (/[A-Z][a-z]+/.test(afterPronoun)) return false;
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

  if (resolveStoreHoursTurn(message, history)) return { tool: "web_search" };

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
      !WEATHER_KEYWORDS.some((kw) => lower.includes(kw));

    if (isTemporalFollowup) {
      const recent = history.slice(-6);
      const hasWeatherContext = recent.some(
        (t) => t.role === "user" && WEATHER_KEYWORDS.some((kw) => t.content.toLowerCase().includes(kw)),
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
 * Brain V1 live-check retention wiring (Slice 5 store, Slice 6 reader).
 * Gated OFF by default (LITT_BRAIN_V1_LIVE_CHECKS=1): brain_live_checks
 * does not exist until its migration is applied. Fail-soft and dynamic
 * import only when enabled, so the default turn is unchanged. Stores
 * capability + target + timestamp + a short first-line summary — never
 * the raw user message (saveLiveCheck also runs the canonical secret
 * scan over the payload).
 */
async function recordLiveCheckBestEffort(
  userId: string,
  capability: string,
  result: ToolExecutionResult,
): Promise<void> {
  if (process.env.LITT_BRAIN_V1_LIVE_CHECKS !== "1") return;
  if (!result.executed || !userId) return;
  // Clarifications, denials, and provider errors are handled turns, not
  // evidence: never let them overwrite a successful live check.
  if (!result.raw || result.raw.success !== true) return;
  try {
    const [{ saveLiveCheck }, { getAdminSupabase }] = await Promise.all([
      import("@/lib/brain/live-check-store"),
      import("@/lib/supabase-admin"),
    ]);
    await saveLiveCheck(getAdminSupabase() as never, userId, {
      capability,
      target: result.metadata.target ?? result.metadata.location ?? result.toolId,
      checkedAt: new Date().toISOString(),
      resultSummary: result.text.split("\n")[0]?.slice(0, 200),
      source: result.metadata.provider || undefined,
    });
  } catch {
    // Retention is evidence, never a reason to fail the answer.
  }
}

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
    const result = await executeWeatherTool(userId, message, intent.weatherType ?? "current", intent.weatherDayOffset ?? 0, options?.headers, options?.history, intent.placeAnswer);
    await recordLiveCheckBestEffort(userId, "weather.forecast", result);
    return result;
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
    const result = await executeWebSearchTool(userId, message, options?.headers, options?.history, options?.now, options?.clientTimeZone);
    await recordLiveCheckBestEffort(userId, "web.search", result);
    return result;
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

  // 4. Override location if explicit or history city found (this request only)
  const overridePlace = explicitPlace ?? historyPlace;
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
      // Complete-place ask (parked place-capture fallback): city alone
      // geocodes to the wrong same-name place, so ask for state/country
      // too. Keeps the WEATHER_CITY_ASK substring the follow-up detector
      // matches on.
      text: "Sure — what city should I check? Give me the city, state, and country so I check the right place and do not guess.",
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
    provider: result.success ? (result.provider ?? "nws") : "nws",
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
  now?: Date,
  clientTimeZone?: string,
): Promise<ToolExecutionResult> {
  const ctx = await getUserContext(userId, {
    capabilities: ["web.search", "web.fetch"],
    headers,
  });
  const storeTurn = resolveStoreHoursTurn(message, history ?? [], now ?? new Date(), clientTimeZone && isValidTimeZone(clientTimeZone) ? clientTimeZone : (ctx.timezone && isValidTimeZone(ctx.timezone) ? ctx.timezone : "America/New_York"));
  if (storeTurn?.kind === "clarify") {
    return { executed: true, toolId: "clarify", text: storeTurn.text, metadata: { tool: "clarify", provider: "", realtime: false, location: null } };
  }
  const query = storeTurn?.query ?? buildSearchQuery(message, history);

  const result: WebSearchToolResponse = await executeWebSearch(ctx, query);

  const metadata: ToolMetadata = {
    tool: "web_search",
    provider: result.success ? result.provider : "brave_search",
    realtime: true,
    location: null,
    target: query,
  };

  if (result.success) {
    return {
      executed: true,
      toolId: "web_search",
      text: storeTurn?.kind === "search"
        ? await resolveStoreHoursSearchResult(
            storeTurn,
            result.data.results,
            async (url) => {
              const fetched = await executeWebFetchContent(ctx, url);
              return fetched.success
                ? { url: fetched.url, content: fetched.content }
                : null;
            },
            now ?? new Date(),
          )
        : result.formatted,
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
