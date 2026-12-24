/**
 * Shared place/region parsing for the deterministic tools
 * (weather, time). ONE normalization path (PR #1364 review rounds,
 * 2026-12-23): every region source — parsed from the message,
 * saved in preferences, platform geo header, abbreviation, any
 * case — normalizes through normalizeRegion before any geocoder
 * admin1 comparison. Round 1: saved "MI" and time "Spring Lake,
 * MI" missed because only explicitly parsed regions normalized.
 * Round 2 rules:
 *
 * R8 COUNTRY AWARENESS. Normalization knows the country context.
 *    A US state alias expands only in US context, or when no
 *    country is stated (stated precedence: with no country, a
 *    colliding alias reads as the US state — "Perth, WA" alone
 *    is Washington and fails honestly rather than guessing
 *    Australia). With a non-US country present the region passes
 *    through exactly as stated, never rewritten to a US state:
 *    Perth, WA, AU stays Perth, WA, AU. Admin1 matching expands
 *    the stated code inside its own country (WA/AU matches
 *    "Western Australia", ON/CA matches "Ontario") without
 *    rewriting the stated value.
 * R9 THE COMMA SLOT IS A REGION SLOT regardless of country:
 *    "Windsor, Ontario" splits city/region; the region is
 *    carried as admin1 match context, never swallowed into the
 *    city name. A trailing known country ("Perth, WA, AU",
 *    "Paris, France") is country context, matched against the
 *    geocoder's country, not a region.
 * R10 NOTHING IS STRIPPED SILENTLY. A stated ZIP survives as a
 *    ZIP and resolves as one, with a stated region kept as the
 *    cross-check, in either order. Unicode place names survive
 *    intact. Cleanup removes punctuation and spacing, never
 *    letters or digits that carry place meaning.
 * R11 HONESTY. No wrong-country or wrong-state guessing: an
 *    unmatched stated region/country is reported plainly by the
 *    callers instead of serving a same-named place elsewhere.
 * Round 3 rules (full text in tool-executor-place.test.ts):
 * R12 COMMA STRUCTURE WINS: comma slots are city/region/
 *    country; leading label stripping is comma-free only.
 * R13 CODE FORM: a 2–3 letter code matches only uppercase or
 *    in an explicit code slot; "De" is a name, not Germany.
 * R14 A LABEL NEVER EATS A LABEL: a leading strip fires only
 *    when the remainder is a plausible city, not another
 *    region/country label ("Victoria BC" is city-first).
 * R15 CODE-TO-CODE: the geocoder's country_code is carried
 *    through and matched code-to-code; the country name
 *    table is only the name-form fallback, never load-bearing.
 * Round 4 rules (full text in tool-executor-place.test.ts):
 * R16 A LEADING STRIP MUST EARN ITS PLACE: when the
 *    city-first reading already places a recognized trailing
 *    region/country, a leading label strips only when it is
 *    consistent with that trailing label (duplicates it,
 *    governs it, or is governed by it); otherwise the
 *    leading word belongs to the city name ("Malta Bend
 *    Missouri", "FT Worth Texas"). The unknown-code fallback
 *    fires only with no recognized trailing structure.
 * R17 A GENERIC WORD IS NEVER THE WHOLE REMAINDER CITY:
 *    "Beach" in "Virginia Beach Virginia" belongs to the
 *    city name in front of it, so the phrase reads
 *    city-first.
 * Retest rules (full text in tool-executor-place.test.ts):
 * R18 A CAPTURED CITY NEVER BEGINS WITH A SENTENCE WORD: a
 *    preposition/filler stack before a place ("for in",
 *    "over in", "around") belongs to the sentence; capture
 *    starts after the whole stack, at every door.
 * R19 A PLACE STATED FIRST IS THE STATED PLACE: "Spring Lake
 *    Michigan what's the weather like" extracts its leading
 *    place instead of falling back to history.
 * PR #1365 review rules (full text in tool-executor-place.test.ts):
 * R20 SENTENCE WORDS ARE NEVER PLACES, FULL CLASS: adjectives
 *    (local/hourly/current/daily), time words (noon/morning/
 *    tonight), deictics (here/home/me), and filler (well/all
 *    right) join prepositions in R18's class. A capture made
 *    of or beginning with such words is rejected, retried
 *    past (R21), or falls through to saved/device/ask. A
 *    time/deictic word strips only before a preposition, so
 *    "Morning Sun Iowa" and "Home Pennsylvania" keep names.
 * R21 RETRY PAST A REJECTED CAPTURE: the weather scan tries
 *    every preposition after the keyword; first clean capture
 *    wins, a stripped capture is fallback only.
 * R22 PLACE-FIRST PUNCTUATION BOUNDS THE PLACE: period,
 *    exclamation, question mark, and em-dash bound the
 *    leading place like comma does.
 * PR #1365 review round 2 rules (full text in
 * tool-executor-place.test.ts):
 * R23 SENTENCE BOUNDARIES BOUND BOTH SIDES: a place-first
 *    reading starts after the last boundary before the tail,
 *    and a sentence-ending region/country code ends the
 *    capture; the abbreviation exception is for "St. Louis"
 *    shapes, never for swallowing the following sentence.
 * R24 TAIL-VOCABULARY PARITY, FIRST KEYWORD WINS: the
 *    place-first door accepts the main extractor's weather
 *    vocabulary and cuts at the first tail keyword.
 * R25 DOOR PARITY: genuine sentence-word names carrying a
 *    region and lowercase comma-slot codes read the same at
 *    every door; comma structure survives validation intact.
 * PR #1365 review round 3 rules (full text in
 * tool-executor-place.test.ts):
 * R26 FILLER/GREETING PHRASES ARE NEVER PLACES: a leading
 *    filler phrase ("thanks", "good morning", "I wonder")
 *    is skipped when a place follows and rejected when
 *    none does, the same at every door; a placeless
 *    question falls through honestly.
 * R27 SPOKEN-FORM TAILS AND POLITE SUFFIXES: apostrophe-less
 *    "whats"/"hows" are tail vocabulary, and polite
 *    suffixes end a bare tail with or without their comma
 *    ("weather, please" reads like "weather please").
 * R28 MID-NAME ABBREVIATIONS: "St."/"Mt."/"Ft." after a
 *    directional or name word ("North St. Paul") keeps its
 *    period mid-name; a sentence starter after it and a
 *    sentence-ending code still bound the capture.
 * PR #1365 review round 4 rules (full text in
 * tool-executor-place.test.ts):
 * R29 CODE FORM WINS AT EVERY CHECK: no check lowercases
 *    before the code check; an all-uppercase known code
 *    (HI, ME, IN, OK, NO, AT, IT) is never a sentence,
 *    greeting, filler, or non-place word. A lowercase code
 *    reads as a code only in its comma slot (R13/R25).
 * R30 A COMMA-SLOT CODE IS NEVER A MID-NAME ABBREVIATION:
 *    "Helena, MT. Could you…" ends the sentence at MT;
 *    titlecase mid-name St./Mt./Ft. keeps its period.
 * R31 FORECAST-TIME WORDS ARE NEVER CITIES: day names and
 *    next/this week/weekend forms are sentence words; a
 *    stated place after the stack wins, and a capture whose
 *    second word is a preposition is fallback only.
 * PR #1365 review round 5 rules (full text in
 * tool-executor-place.test.ts):
 * R32 A STATED CITY-PLUS-REGION IS NEVER DEMOTED BELOW ITS
 *    OWN REGION: fallback classification ("Friday Harbor",
 *    "DE Pere") never lets a bare region/country capture
 *    replace the full stated place.
 * R33 BARE-TAIL TIME PHRASES ARE TAIL FORMS: "for tomorrow",
 *    "on Friday", "this/next weekend" end a bare tail like
 *    the plain forms.
 * R34 GENUINE NAMES CARRYING THEIR REGION READ AT EVERY
 *    DOOR: a verb/question-led name with a stated region
 *    ("Tell City Indiana", "Show Low Arizona", "Why
 *    Arizona") reads place-first and as a bare answer;
 *    without a region the word stays sentence furniture.
 * PR #1365 review round 6 rules (full text in
 * tool-executor-place.test.ts):
 * R35 CODE FORM IS NEVER A PREPOSITION: no helper or scan
 *    consumes an all-uppercase known code as "in"/"at";
 *    a code that is the region assertion under a trailing
 *    country survives ("Columbus IN US" reads Columbus,
 *    Indiana, US at every door), and drops only when it
 *    asserts nothing the trailing label does not already
 *    place. Lowercase "in" still drops (R18).
 * R36 REQUEST PHRASES ARE NEVER PLACES: a verb-led city
 *    carrying determiner or request-noun furniture
 *    ("Build a website", "Show the") states no place at
 *    any door; genuine verb-led names carrying their
 *    region still read (R34).
 * R37 LABEL REMOVAL LEAVES NO PREPOSITION RESIDUE: a bare
 *    answer strips the preposition stack left after a
 *    leading region/country label ("Michigan in Spring
 *    Lake" reads Spring Lake, Michigan).
 * PR #1365 review round 7 rules (full text in
 * tool-executor-place.test.ts):
 * R38 CODE FORM WINS ONLY WHERE IT FOLLOWS THE CITY: a
 *    code-shaped word introducing a location is the
 *    preposition ("WEATHER IN JAPAN" reads Japan; a
 *    leading IN/AT before an exact region/country label
 *    strips at every door), while a code after the city
 *    or before a city name stands ("Columbus IN US",
 *    "AT Vienna" — R35/R13).
 * R39 FORECAST PHRASES STRIP WHOLE: "next/this week/
 *    weekend", "<day> morning" and kin are one sentence
 *    unit before a stated place at every door; no
 *    forecast word enters the city, and a genuine
 *    day-name city keeps its name ("Friday Harbor").
 * R40 BARE-TAIL NOW AND DAY-PART ENDINGS: "weather now"
 *    and "weather Friday morning" end a bare tail like
 *    the plain forms, so a place stated first keeps its
 *    place (R19/R33).
 * Closed limit L9 (Larry accepted Dec 24, 2026): the
 * residual extraction class — directional-final names may
 * shorten, unlisted discourse filler may enter captures,
 * unlisted forecast/alert nouns may assert or drop a
 * stated place. Answer-time validation in tool-executor
 * asks for clarification on uncertain asserted locations
 * instead of confident wrong-location answers; a
 * gazetteer-backed rewrite is the scoped remedy if
 * revisited. Full text in tool-executor-place.test.ts.
 * Closed limit L10 (Larry accepted Dec 24, 2026): the
 * residual clarification class — a weather follow-up
 * may reuse a city supplied for an intervening time
 * question, a country-named city answer ("Singapore")
 * may be dropped as a country-only qualifier, lowercase
 * code-shaped replies ("mi", "de") may read as regions,
 * and a region+country reply ("Michigan, US") may
 * replace the pending city instead of refining it.
 * Pending-clarification state is derived from transcript
 * shape, not persisted; a gazetteer-backed or
 * persisted-state rewrite is the scoped remedy if
 * revisited. Full text in tool-executor-place.test.ts.
 * Convergence audit rules (full text + closed limits list
 * in tool-executor-place.test.ts):
 * R41 A CAPITALIZED DAY-PART-LED NAME IS NEVER AMPUTATED
 *    BY A FORECAST PHRASE ("next Friday Morning Sun
 *    Iowa"); lowercase day-part is forecast furniture.
 * R42 TRAILING FURNITURE NEVER ENTERS OR BREAKS A STATED
 *    PLACE: time furniture, possessive forecast words,
 *    and weather nouns after the place terminate the
 *    capture at every door.
 * R43 PLACELESS QUESTION/IMPERATIVE SHAPES STATE NO
 *    PLACE; bare answers never steal weather topics.
 * R44 TAIL-VOCABULARY PARITY WITH INTENT ("weather
 *    report", "wind speed", "current temperature").
 * R45 LABEL ACCOUNTING: "New Mexico" is never amputated
 *    to Mexico; "The Dalles Oregon" reads; locality
 *    furniture ("downtown", "the city of", "area") strips.
 * R46 KEYWORD-ADJACENT PLACES READ ("Weather Spring Lake
 *    Michigan", "what should I wear in …").
 * R47 MID-NAME ABBREVIATIONS INCLUDE STE. ("Sault Ste.
 *    Marie"), extending R28.
 * Convergence round 2 rules (full text in
 * tool-executor-place.test.ts):
 * R48 BARE-DOOR STRUCTURE BEFORE FURNITURE FILTERS:
 *    code-form/comma-slot regions and a modal word inside
 *    a name carrying its region read before the bare
 *    door's sentence-furniture filters.
 * R49 WEATHER-WORD NAMES CARRYING THEIR REGION READ
 *    ("Hurricane, Utah", "Sea Level North Carolina");
 *    without a region they state no place.
 * R50 A SUB-COUNTRY REGION IS KEPT: Wales/Scotland/
 *    England/Northern Ireland after a city is the region
 *    constraint with country GB, never country alone.
 * R51 TRAILING FORECAST STACKS STRIP WHOLE ("on Friday",
 *    "for tomorrow") at every door.
 * R52 QUESTION/FORECAST FURNITURE STATES NO PLACE
 *    ("looking like", "chance of rain" never invent or
 *    enter a city; region-carried names keep words).
 * Convergence round 3 rules (full text in
 * tool-executor-place.test.ts):
 * R53 COMMA-FORM NAMES KEEP FURNITURE WORDS CARRYING
 *    THEIR REGION ("Last Chance, Colorado", "Sea Level,
 *    North Carolina"); a trailing furniture comma
 *    segment is never the region slot.
 * R54 LEADING WEATHER-TOPIC PHRASES NEVER ENTER THE
 *    CITY ("Wind Speed Spring Lake Michigan" states
 *    Spring Lake, any casing; load-bearing suffix
 *    names keep theirs, R49).
 * R55 FILLER COMMAS NEVER BREAK A NAME ("hey, St. Louis
 *    Missouri" states St Louis at every door; "Lake in
 *    the Hills, Illinois" reads at the bare door).
 * R56 POLITE-SUFFIX COMMA SEGMENTS STRIP AT EVERY DOOR
 *    in the shared splitter ("Grand Haven, MI, please"
 *    reads at the extract door as at bare/time).
 * Convergence round 4 rules (full text in
 * tool-executor-place.test.ts):
 * R57 FURNITURE SEGMENTS NEVER MAKE NAME WORDS: the
 *    R53 reading fires only before an actual stated
 *    region/country segment, and a region-carried name
 *    word keeps its word only as the city segment's
 *    second word ("Grand Haven rain, tomorrow" and
 *    "Grand Haven rain, Michigan" state Grand Haven).
 * R58 TOPIC PHRASES STRIP BEFORE A STATED PLACE, short
 *    genuine cities included ("wind speed Bend Oregon"
 *    states Bend, Oregon; "Weather report Maine"
 *    states Maine); the load-bearing guard protects
 *    only capitalized region-carried name words.
 * R59 REQUEST-SHAPED BARE ANSWERS NEVER COMPLETE THE
 *    ASK ("Find the airport in Michigan", "hotels in
 *    Michigan" are new requests, never the pending
 *    answer; R34 names and region-first answers read).
 * R60 PERCENT CHANCE FORMS STRIP WHOLE ("50% chance of
 *    rain" tails a stated place at every door and
 *    never becomes a region; a bare number is never a
 *    region slot).
 * R61 INTERROGATIVE WEATHER TAILS READ THE STATED
 *    PLACE ("Spring Lake, Michigan is it windy?"
 *    states Spring Lake, Michigan).
 * R62 LONG POLITE ENDINGS STRIP AT EVERY DOOR ("thank
 *    you very much", "thanks a lot" strip like
 *    "please"/"thanks", time door included).
 * Convergence round 5 rules (full text in
 * tool-executor-place.test.ts):
 * R63 FORECAST TAILS NEVER AMPUTATE A COMMA-FORM NAME:
 *    a region segment carrying forecast/weather/polite
 *    furniture still states its slot ("Sea Level,
 *    North Carolina tomorrow" states Sea Level).
 * R67 CONTRACTION AND LEAD-IN ANSWERS READ THE STATED
 *    PLACE: "I'm in …", "we're in …", "I live in …",
 *    "my city is …" strip whole with the preposition;
 *    the contraction never enters the city.
 * Convergence round 6 rules (full text in
 * tool-executor-place.test.ts):
 * R68 REGION-PLUS-COUNTRY IN ONE COMMA SEGMENT KEEPS
 *    BOTH ("Columbus, IN US" is Indiana, US; "Toronto,
 *    ON CA" is Ontario, Canada, never California).
 * R69 NON-PLACE BARE REPLIES REJECT WHOLE (uncertainty,
 *    negation, activity/state, generic locality nouns
 *    without a region; region-carried names read).
 * R70 LEADING SENTENCE-WORD STACKS STRIP AT BARE AND
 *    TIME DOORS ("right in", "all in", "down in",
 *    "close to" never enter the city).
 * R71 PLACE-FIRST TAILS COVER EVERY INTENT TOPIC
 *    ("what's the humidity/wind/chance of rain" and
 *    going-to-rain tails read the stated place).
 * Convergence round 8 rules (full text in
 * tool-executor-place.test.ts):
 * R77-R80 dates / purpose captures / place-first
 *    purpose tails / trailing terminators.
 * Convergence round 9 rules (full text in
 * tool-executor-place.test.ts):
 * R81 NEAR BEFORE AN EXACT REGION/COUNTRY LABEL IS
 *    THE REGION'S PREPOSITION at every door, never
 *    locality furniture ("London near Ontario" is
 *    London, Ontario at extract, time, and bare).
 * R82 BY-THE-SEA/OCEAN NAME FORMS SURVIVE the
 *    trailing-furniture strip, the tokenizer cut,
 *    and the inside-"the" checks ("Carmel by the
 *    Sea" keeps its name, comma form included);
 *    by-the-lake locality still terminates.
 * R83 PURPOSE NOUNS REJECT STANDALONE PURPOSE ONLY:
 *    a multiword town name headed by a purpose noun
 *    ("Church Point", "Golf Manor") reads; "for
 *    church" / "for church service" state no place.
 * R84 TRAILING DATE PHRASES TERMINATE WHOLE: "on
 *    the 4th of July", "on the weekend/holiday",
 *    and holiday-Day forms end the capture at
 *    every door, no sentence-word residue.
 * Convergence round 10 rules (full text in
 * tool-executor-place.test.ts):
 * R85 CAPITALIZED PURPOSE PHRASES NEVER READ AS
 *    TOWNS: purpose noun plus activity/forecast
 *    furniture ("for Work Tomorrow", "for Church
 *    Service", "for the Commute") is purpose in
 *    any casing; genuine purpose-noun names and
 *    region-carried names still read (R83).
 * R86 TRAILING DISCOURSE FILLER ENDS THE TAIL:
 *    anyway/though/as well/also/too/actually after
 *    a stated place belong to the sentence at
 *    every door, never assert as a city.
 * Convergence round 11 rules (full text in
 * tool-executor-place.test.ts):
 * R87 WELL IS NAME-FINAL UNLESS DISCOURSE PAIR:
 *    "Jacobs Well, Queensland" keeps its name; only
 *    the "as well" pair pops as trailing filler.
 * R88 ON/FOR PLUS THE FULL HOLIDAY CLASS IS A DATE
 *    at every door ("London on Valentine's Day",
 *    "for Independence Day" state London; the
 *    holiday never asserts as the city).
 * R89 DISCOURSE FILLER IS SINGLE-SOURCED: anyway/
 *    though/also/too/actually strip leading, trail
 *    trailing, and reject alone at every door from
 *    one vocabulary, never enter the city.
 * Convergence round 12 rules (full text in
 * tool-executor-place.test.ts):
 * R90 A HOLIDAY TOWN CARRYING ITS REGION READS AT
 *    THE FOR DOOR ("Weather for Christmas FL" /
 *    "for Christmas in Florida" state Christmas,
 *    Florida); the date skip fires only when the
 *    capture states no region/country.
 * R91 A REGION-PLUS-COUNTRY SLOT SURVIVES TRAILING
 *    FILLER ("Columbus, IN US as well" keeps
 *    Indiana at every door, adjacent included).
 * R92 FORECAST-TIME PHRASES ARE NEVER CITIES, FULL
 *    CLASS: next/coming/following few days/weeks,
 *    this coming weekend, and into/after forecast
 *    forms are sentence furniture at every door.
 * R93 PLACE-FIRST FORECAST TAILS READ THE STATED
 *    PLACE ("Spring Lake Michigan weather for/
 *    over the next few days" / "this coming
 *    weekend" state Spring Lake, R19).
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

/** Canadian provinces/territories → the admin1 name Open-Meteo returns. */
const CA_REGIONS: Record<string, string> = {
  ontario: "Ontario", quebec: "Quebec", "québec": "Quebec",
  "british columbia": "British Columbia", alberta: "Alberta",
  manitoba: "Manitoba", saskatchewan: "Saskatchewan",
  "nova scotia": "Nova Scotia", "new brunswick": "New Brunswick",
  "newfoundland and labrador": "Newfoundland and Labrador",
  "prince edward island": "Prince Edward Island",
  "northwest territories": "Northwest Territories",
  yukon: "Yukon", nunavut: "Nunavut",
  on: "Ontario", qc: "Quebec", bc: "British Columbia", ab: "Alberta",
  mb: "Manitoba", sk: "Saskatchewan", ns: "Nova Scotia",
  nb: "New Brunswick", nl: "Newfoundland and Labrador",
  pe: "Prince Edward Island", nt: "Northwest Territories",
  yt: "Yukon", nu: "Nunavut",
};

/** Australian states/territories → the admin1 name Open-Meteo returns. */
const AU_REGIONS: Record<string, string> = {
  "new south wales": "New South Wales", victoria: "Victoria",
  queensland: "Queensland", "south australia": "South Australia",
  "western australia": "Western Australia", tasmania: "Tasmania",
  "australian capital territory": "Australian Capital Territory",
  "northern territory": "Northern Territory",
  nsw: "New South Wales", vic: "Victoria", qld: "Queensland",
  sa: "South Australia", wa: "Western Australia", tas: "Tasmania",
  act: "Australian Capital Territory", nt: "Northern Territory",
};

/**
 * GB constituent countries (R50): stated after a city they
 * are the region constraint, not country context alone —
 * "Newport, Wales" must never resolve to Newport, England.
 * As city names carrying another region they stay the city
 * ("England Arkansas", "Wales Alaska").
 */
const SUBCOUNTRY_REGIONS: Record<string, { region: string; country: string }> = {
  wales: { region: "Wales", country: "GB" },
  scotland: { region: "Scotland", country: "GB" },
  england: { region: "England", country: "GB" },
  "northern ireland": { region: "Northern Ireland", country: "GB" },
};

/** Sub-country region a phrase names (R50), or null. */
export function subcountryRegionFor(
  phrase: string,
): { region: string; country: string } | null {
  return SUBCOUNTRY_REGIONS[phrase.trim().toLowerCase()] ?? null;
}

/**
 * Known countries: stated code/name → canonical code + the country
 * name Open-Meteo returns. A 2-letter segment that is also a US
 * state code (CA, DE, IN…) reads as the state unless a region
 * segment precedes it ("Toronto, ON, CA") — R8 precedence.
 */
const COUNTRIES: Record<string, { code: string; name: string }> = {
  us: { code: "US", name: "United States" },
  usa: { code: "US", name: "United States" },
  "united states": { code: "US", name: "United States" },
  "united states of america": { code: "US", name: "United States" },
  ca: { code: "CA", name: "Canada" },
  canada: { code: "CA", name: "Canada" },
  au: { code: "AU", name: "Australia" },
  australia: { code: "AU", name: "Australia" },
  gb: { code: "GB", name: "United Kingdom" },
  uk: { code: "GB", name: "United Kingdom" },
  "united kingdom": { code: "GB", name: "United Kingdom" },
  "great britain": { code: "GB", name: "United Kingdom" },
  england: { code: "GB", name: "United Kingdom" },
  scotland: { code: "GB", name: "United Kingdom" },
  wales: { code: "GB", name: "United Kingdom" },
  "northern ireland": { code: "GB", name: "United Kingdom" },
  fr: { code: "FR", name: "France" },
  france: { code: "FR", name: "France" },
  de: { code: "DE", name: "Germany" },
  germany: { code: "DE", name: "Germany" },
  br: { code: "BR", name: "Brazil" },
  brazil: { code: "BR", name: "Brazil" },
  no: { code: "NO", name: "Norway" },
  norway: { code: "NO", name: "Norway" },
  mx: { code: "MX", name: "Mexico" },
  mexico: { code: "MX", name: "Mexico" },
  jp: { code: "JP", name: "Japan" },
  japan: { code: "JP", name: "Japan" },
  in: { code: "IN", name: "India" },
  india: { code: "IN", name: "India" },
  cn: { code: "CN", name: "China" },
  china: { code: "CN", name: "China" },
  es: { code: "ES", name: "Spain" },
  spain: { code: "ES", name: "Spain" },
  it: { code: "IT", name: "Italy" },
  italy: { code: "IT", name: "Italy" },
  nl: { code: "NL", name: "Netherlands" },
  netherlands: { code: "NL", name: "Netherlands" },
  ie: { code: "IE", name: "Ireland" },
  ireland: { code: "IE", name: "Ireland" },
  nz: { code: "NZ", name: "New Zealand" },
  "new zealand": { code: "NZ", name: "New Zealand" },
  za: { code: "ZA", name: "South Africa" },
  "south africa": { code: "ZA", name: "South Africa" },
  kr: { code: "KR", name: "South Korea" },
  "south korea": { code: "KR", name: "South Korea" },
  korea: { code: "KR", name: "South Korea" },
  ch: { code: "CH", name: "Switzerland" },
  switzerland: { code: "CH", name: "Switzerland" },
  se: { code: "SE", name: "Sweden" },
  sweden: { code: "SE", name: "Sweden" },
  dk: { code: "DK", name: "Denmark" },
  denmark: { code: "DK", name: "Denmark" },
  fi: { code: "FI", name: "Finland" },
  finland: { code: "FI", name: "Finland" },
  pl: { code: "PL", name: "Poland" },
  poland: { code: "PL", name: "Poland" },
  pt: { code: "PT", name: "Portugal" },
  portugal: { code: "PT", name: "Portugal" },
  gr: { code: "GR", name: "Greece" },
  greece: { code: "GR", name: "Greece" },
  tr: { code: "TR", name: "Turkey" },
  turkey: { code: "TR", name: "Turkey" },
  ae: { code: "AE", name: "United Arab Emirates" },
  "united arab emirates": { code: "AE", name: "United Arab Emirates" },
  sg: { code: "SG", name: "Singapore" },
  singapore: { code: "SG", name: "Singapore" },
  ph: { code: "PH", name: "Philippines" },
  philippines: { code: "PH", name: "Philippines" },
  th: { code: "TH", name: "Thailand" },
  thailand: { code: "TH", name: "Thailand" },
  id: { code: "ID", name: "Indonesia" },
  indonesia: { code: "ID", name: "Indonesia" },
  my: { code: "MY", name: "Malaysia" },
  malaysia: { code: "MY", name: "Malaysia" },
  vn: { code: "VN", name: "Vietnam" },
  vietnam: { code: "VN", name: "Vietnam" },
  tw: { code: "TW", name: "Taiwan" },
  taiwan: { code: "TW", name: "Taiwan" },
  hk: { code: "HK", name: "Hong Kong" },
  "hong kong": { code: "HK", name: "Hong Kong" },
  eg: { code: "EG", name: "Egypt" },
  egypt: { code: "EG", name: "Egypt" },
  ng: { code: "NG", name: "Nigeria" },
  nigeria: { code: "NG", name: "Nigeria" },
  ke: { code: "KE", name: "Kenya" },
  kenya: { code: "KE", name: "Kenya" },
  pk: { code: "PK", name: "Pakistan" },
  pakistan: { code: "PK", name: "Pakistan" },
  bd: { code: "BD", name: "Bangladesh" },
  bangladesh: { code: "BD", name: "Bangladesh" },
  il: { code: "IL", name: "Israel" },
  israel: { code: "IL", name: "Israel" },
  ar: { code: "AR", name: "Argentina" },
  argentina: { code: "AR", name: "Argentina" },
  cl: { code: "CL", name: "Chile" },
  chile: { code: "CL", name: "Chile" },
  co: { code: "CO", name: "Colombia" },
  colombia: { code: "CO", name: "Colombia" },
  pe: { code: "PE", name: "Peru" },
  peru: { code: "PE", name: "Peru" },
  // Round-3 table audit: the European entries were incomplete
  // (CZ missing entirely — the Prague claim). The table is a
  // name-form fallback only (R15); code-to-code matching does
  // not depend on it. Codes that collide with a US/CA/AU region
  // code or an English word (AT, BE, SK, IS, MT, AL, ME, MD,
  // BY, AM) are name-only entries: the code still matches
  // code-to-code and in an explicit code slot via the unknown-
  // code paths, but it can never eat a word or a region slot.
  cz: { code: "CZ", name: "Czechia" },
  czechia: { code: "CZ", name: "Czechia" },
  "czech republic": { code: "CZ", name: "Czechia" },
  hu: { code: "HU", name: "Hungary" },
  hungary: { code: "HU", name: "Hungary" },
  lu: { code: "LU", name: "Luxembourg" },
  luxembourg: { code: "LU", name: "Luxembourg" },
  si: { code: "SI", name: "Slovenia" },
  slovenia: { code: "SI", name: "Slovenia" },
  hr: { code: "HR", name: "Croatia" },
  croatia: { code: "HR", name: "Croatia" },
  bg: { code: "BG", name: "Bulgaria" },
  bulgaria: { code: "BG", name: "Bulgaria" },
  ro: { code: "RO", name: "Romania" },
  romania: { code: "RO", name: "Romania" },
  ua: { code: "UA", name: "Ukraine" },
  ukraine: { code: "UA", name: "Ukraine" },
  lt: { code: "LT", name: "Lithuania" },
  lithuania: { code: "LT", name: "Lithuania" },
  lv: { code: "LV", name: "Latvia" },
  latvia: { code: "LV", name: "Latvia" },
  ee: { code: "EE", name: "Estonia" },
  estonia: { code: "EE", name: "Estonia" },
  cy: { code: "CY", name: "Cyprus" },
  cyprus: { code: "CY", name: "Cyprus" },
  rs: { code: "RS", name: "Serbia" },
  serbia: { code: "RS", name: "Serbia" },
  ba: { code: "BA", name: "Bosnia and Herzegovina" },
  bosnia: { code: "BA", name: "Bosnia and Herzegovina" },
  "bosnia and herzegovina": { code: "BA", name: "Bosnia and Herzegovina" },
  mk: { code: "MK", name: "North Macedonia" },
  "north macedonia": { code: "MK", name: "North Macedonia" },
  ad: { code: "AD", name: "Andorra" },
  andorra: { code: "AD", name: "Andorra" },
  mc: { code: "MC", name: "Monaco" },
  monaco: { code: "MC", name: "Monaco" },
  li: { code: "LI", name: "Liechtenstein" },
  liechtenstein: { code: "LI", name: "Liechtenstein" },
  sm: { code: "SM", name: "San Marino" },
  "san marino": { code: "SM", name: "San Marino" },
  austria: { code: "AT", name: "Austria" },
  belgium: { code: "BE", name: "Belgium" },
  slovakia: { code: "SK", name: "Slovakia" },
  iceland: { code: "IS", name: "Iceland" },
  malta: { code: "MT", name: "Malta" },
  albania: { code: "AL", name: "Albania" },
  montenegro: { code: "ME", name: "Montenegro" },
  moldova: { code: "MD", name: "Moldova" },
  belarus: { code: "BY", name: "Belarus" },
  armenia: { code: "AM", name: "Armenia" },
};

/**
 * Known country name/code phrase → canonical code, or null.
 * Code form only for code aliases (R13): a 2–3 letter table
 * key is a code, and a code matches only written uppercase —
 * "De" is the first word of De Pere, never Germany; "DE" is
 * Germany. Country names match in any case.
 */
export function countryNameFor(phrase: string): string | null {
  const trimmed = phrase.trim();
  const lower = trimmed.toLowerCase();
  const known = COUNTRIES[lower];
  if (known) {
    if (lower.length <= 3 && trimmed !== trimmed.toUpperCase()) return null;
    return known.code;
  }
  // An unknown uppercase code that is no region code anywhere
  // reads as a country code ("AT Vienna", "XK Pristina") —
  // the same unknown-code path segmentCountry and
  // normalizeCountry already take (R15). Name-form input
  // ("De", "At") never reaches here as a code (R13).
  if (
    /^[A-Z]{2}$/.test(trimmed) &&
    !US_STATES[lower] &&
    !CA_REGIONS[lower] &&
    !AU_REGIONS[lower]
  ) {
    return trimmed;
  }
  return null;
}

/** Canonical country code for a stated code/name, or null. */
export function normalizeCountry(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const known = COUNTRIES[trimmed.toLowerCase()];
  if (known) return known.code;
  // An unknown 2–3 letter code passes through uppercased; an
  // unknown full name passes through as stated. Matching stays
  // case-insensitive, never silently dropped.
  if (/^[A-Za-z]{2,3}$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function isUsCountry(country: string | null | undefined): boolean {
  return normalizeCountry(country) === "US";
}

/**
 * True when a geocoder result's country sits in the stated
 * country. No stated country always matches; a result carrying
 * no country cannot disprove the stated one (the provider
 * supplies country on every real result).
 *
 * Code-to-code first (R15): when the stated country is a code
 * and the result carries the geocoder's country_code, the
 * codes decide — table completeness is irrelevant (a saved
 * Prague/CZ matches Czechia/CZ; Pristina/XK matches Kosovo/XK
 * with XK absent from the table). The name table is only the
 * fallback for name-form input on either side; a missing
 * entry degrades to honest no-match only when neither side
 * carries a code.
 */
export function countryMatches(
  stated: string | null | undefined,
  resultCountry: string | null | undefined,
  resultCountryCode?: string | null,
): boolean {
  const code = normalizeCountry(stated);
  if (!code) return true;
  const resultCode = normalizeCountry(resultCountryCode);
  if (resultCode && /^[A-Z]{2,3}$/.test(code)) {
    return code === resultCode;
  }
  if (!resultCountry?.trim()) return true;
  const result = resultCountry.trim().toLowerCase();
  if (result === code.toLowerCase()) return true;
  if (stated && result === stated.trim().toLowerCase()) return true;
  // Name-form result resolves through the same table: stated
  // "CZ" matches result "Czechia", stated "Austria" matches
  // result "Austria" (name-only entry, code AT).
  if (normalizeCountry(resultCountry) === code) return true;
  const known = COUNTRIES[code.toLowerCase()];
  return known ? result === known.name.toLowerCase() : false;
}

/**
 * Normalize a region value for display and comparison, country-
 * aware (R8):
 *  - non-US country present → exactly as stated ("WA" + AU stays
 *    "WA", never "Washington");
 *  - US country, or no country → US table first ("MI" →
 *    "Michigan", colliding "WA" → "Washington"), then a unique
 *    Canadian/Australian region ("ON" → "Ontario", "NSW" →
 *    "New South Wales"); "NT" collides across CA/AU and stays
 *    as stated;
 *  - unknown values pass through trimmed, never dropped.
 * Null/empty → null.
 */
export function normalizeRegion(
  raw: string | null | undefined,
  country?: string | null,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (country && !isUsCountry(country)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (US_STATES[lower]) return US_STATES[lower];
  const ca = CA_REGIONS[lower];
  const au = AU_REGIONS[lower];
  if (ca && au && ca !== au) return trimmed;
  return ca ?? au ?? trimmed;
}

/**
 * True when a geocoder admin1 sits in the stated region (R1+R8).
 * The stated code expands inside its own country for the
 * comparison only; the stated value itself is never rewritten.
 */
export function regionMatchesAdmin1(
  region: string | null | undefined,
  admin1: string | null | undefined,
  country?: string | null,
): boolean {
  const trimmed = region?.trim();
  if (!trimmed || !admin1?.trim()) return false;
  const lower = trimmed.toLowerCase();
  const candidates = new Set<string>([
    lower,
    (normalizeRegion(trimmed, country) ?? trimmed).toLowerCase(),
  ]);
  const code = normalizeCountry(country);
  const tables =
    code === "AU"
      ? [AU_REGIONS]
      : code === "CA"
        ? [CA_REGIONS]
        : code === "US"
          ? [US_STATES]
          : code
            ? []
            : US_STATES[lower]
              ? [US_STATES]
              : [CA_REGIONS, AU_REGIONS];
  for (const table of tables) {
    if (table[lower]) candidates.add(table[lower].toLowerCase());
  }
  const admin = admin1.trim().toLowerCase();
  if (candidates.has(admin)) return true;
  // The geocoder side may itself carry a code.
  for (const table of tables) {
    if (table[admin] && candidates.has(table[admin].toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Country a region phrase uniquely belongs to, or null. */
function regionPhraseCountry(lower: string): string | null {
  // A sub-country region belongs to GB (R50).
  if (SUBCOUNTRY_REGIONS[lower]) return SUBCOUNTRY_REGIONS[lower].country;
  // A phrase that also reads as a US state ("WA") infers no
  // country — R8 precedence reads it as the state.
  if (US_STATES[lower]) return null;
  const ca = CA_REGIONS[lower];
  const au = AU_REGIONS[lower];
  if (ca && au) return null;
  if (ca) return "CA";
  if (au) return "AU";
  return null;
}

/**
 * A phrase that IS a known region on its own ("Florida", "ON",
 * "Western Australia") → its normalized value + inferred
 * country. Null when the phrase is not a known region.
 */
export function knownRegionPhrase(
  phrase: string,
  country?: string | null,
): { region: string; country: string | null } | null {
  const lower = phrase.trim().toLowerCase();
  if (!lower) return null;
  const code = normalizeCountry(country);
  // A sub-country region reads in GB or unstated context
  // (R50); under a stated other country it is not a region
  // there ("Newport Wales" under US context states none).
  const subcountry = SUBCOUNTRY_REGIONS[lower];
  if (subcountry && (!code || code === subcountry.country)) {
    return { region: subcountry.region, country: subcountry.country };
  }
  const known =
    code === "AU"
      ? AU_REGIONS[lower]
      : code === "CA"
        ? CA_REGIONS[lower]
        : code === "US"
          ? US_STATES[lower]
          : code
            ? undefined
            : (US_STATES[lower] ?? CA_REGIONS[lower] ?? AU_REGIONS[lower]);
  if (!known) return null;
  return {
    region: normalizeRegion(phrase, country) ?? phrase.trim(),
    country: code ?? regionPhraseCountry(lower),
  };
}

/**
 * Discourse filler vocabulary (R86/R89), single-sourced:
 * the same words strip leading a stated place, pop
 * trailing it, and reject alone at every door. "as well"
 * is the pair form; a lone name-final "well" is a name
 * word (R87), never this class.
 */
export const DISCOURSE_FILLER_WORDS = [
  "anyway", "though", "also", "too", "actually",
] as const;

const NON_CITY_WORDS = new Set([
  ...DISCOURSE_FILLER_WORDS,
  "the", "this", "that", "my", "your", "our", "a", "an",
  "morning", "afternoon", "evening", "night", "day", "week", "month", "year",
  "forecast", "weather", "general", "particular", "future", "past",
  "summer", "winter", "spring", "fall", "autumn",
  "today", "tomorrow", "yesterday",
  // R92 forecast-phrase words are never a lone city
  // ("into", "after", "few days" state no place).
  "into", "after", "few", "days", "weeks", "coming",
  "following",
  "celsius", "fahrenheit",
  "here", "there", "everywhere",
  // R20 full sentence-word class: a lone such word, or a phrase
  // made only of them, is never a place ("local", "noon",
  // "home", "well"). Multi-word names keep their words when a
  // real name word rides along ("Morning Sun", "Home
  // Pennsylvania" — morning/home are in this set, Sun and
  // Pennsylvania are not).
  "local", "hourly", "current", "daily",
  "noon", "midnight", "tonight",
  // R42/R43 weather nouns are never a lone city ("Weather
  // report", "Wind speed"); multi-word genuine names keep
  // their words ("Snow Hill", "Wind Gap").
  "temperature", "humidity", "umbrella", "report",
  "conditions", "outlook", "update", "advisory", "warning",
  "watch", "speed", "level", "storm", "thunderstorm",
  "lightning", "tornado", "hurricane", "rainy", "snowy",
  "windy", "rain", "snow", "wind",
  // R52 question/forecast furniture is never a lone city
  // or a region slot ("looking like", "chance of rain");
  // a name carrying its region keeps its words through
  // the R49/R52 region-carried reading, not this set.
  "chance", "likelihood", "probability", "risk", "percent",
  "looking", "looks", "supposed", "like",
  "me",
  "well", "hey", "so", "okay", "ok", "alright", "all", "right",
  // R26 filler/greeting words: never a city, alone or as the
  // whole phrase ("Thanks", "Hello"). "good" stays out —
  // "Good Hope" is a genuine name; only the greeting
  // phrases ("good morning") are filler, handled as phrases.
  "thanks", "thank", "hello", "please", "wonder", "wondering",
  // "home" is deliberately absent: "Home, Pennsylvania" is a
  // genuine place and its city word must survive the split;
  // a lone "home" is rejected at the doors as sentence-only.
]);

/** Words that can never START a place name (determiners / deictics). */
const NON_PLACE_STARTERS = new Set([
  "the", "this", "that", "my", "your", "our", "a", "an",
  "here", "there", "everywhere",
  // R20: adjective/filler/time-of-day words never start a city
  // name in the corpus ("local weather" is not a city named
  // Local). Morning/afternoon/evening/home are deliberately
  // absent: genuine names start with them ("Morning Sun",
  // "Home Pennsylvania") and R20 strips them only before a
  // preposition.
  "local", "hourly", "current", "daily",
  "noon", "midnight", "tonight",
  "temperature", "humidity", "umbrella", "report",
  "conditions", "outlook", "update", "advisory", "warning",
  "watch", "speed", "level", "storm", "thunderstorm",
  "lightning", "tornado", "hurricane", "rainy", "snowy",
  "windy", "downtown", "uptown", "later",
  "well", "hey", "okay", "ok", "alright",
  // R92 forecast-phrase words never start a city.
  "into", "after", "few", "coming", "following",
  // R89 discourse filler never starts a city name.
  ...DISCOURSE_FILLER_WORDS,
  // R26: filler never starts a city name; the doors strip it
  // before the split, and this is the safety net for any
  // phrase that reaches the split unstripped.
  "thanks", "thank", "hello", "please",
]);

/** Trailing filler stripped from a captured place phrase. */
const PLACE_TRAILING_FILLER = new Set([
  "today", "tomorrow", "yesterday", "now", "please", "right",
  "all", "during",
  // R26/R27 polite suffixes: "Grand Haven, thanks" and
  // "Grand Haven thank you" state Grand Haven; a comma
  // segment made only of these empties instead of reading
  // as a region slot. R62 long forms strand their tail
  // words the same way ("thank you very much", "thanks
  // a lot", "thanks so much" pop whole).
  "thanks", "thank", "you", "very", "much", "lot", "so",
  // R86/R89 trailing discourse filler pops the same
  // way ("Grand Haven anyway" / "though" state Grand
  // Haven at every door). R87: "well" is NOT here —
  // name-final well keeps its name ("Jacobs Well");
  // only the "as well" pair pops, in tokenizeSegment.
  ...DISCOURSE_FILLER_WORDS,
  "as",
]);

/**
 * Forecast-time words TERMINATE a captured place (round-1 claim
 * 4): the capture grammar stops at the first one, so "weather in
 * New York this week" captures "New York", never "New York this
 * week". "on" terminates only before a day name ("for Grand
 * Haven on Friday") — handled in tokenizeSegment, since "on" can
 * sit inside real names ("Stratford on Avon" keeps its words; the
 * geocoder still resolves the full phrase or says so plainly).
 */
const PLACE_TERMINATORS = new Set([
  "today", "tomorrow", "tonight", "yesterday",
  "this", "next", "week", "weekend",
  "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday",
  // R42 trailing furniture terminates a capture after at
  // least one place word: time words ("Spring Lake
  // Michigan at noon" — noon terminates, the stranded
  // preposition pops below) and weather nouns ("Spring
  // Lake Michigan storm"). Leading genuine words are
  // untouched ("Snow Hill", "Morning Sun" — index 0).
  "morning", "afternoon", "evening", "night", "noon",
  "midnight", "later", "now",
  "weather", "forecast", "temperature", "humidity",
  "umbrella", "report", "conditions", "outlook", "update",
  "advisory", "warning", "watch", "speed", "level",
  "rain", "snow", "wind", "storm", "thunderstorm",
  "lightning", "tornado", "hurricane", "rainy", "snowy",
  "windy", "day", "month", "year",
  // R52 chance forms terminate a capture ("Spring Lake
  // Michigan chance of rain" states Spring Lake).
  "chance", "likelihood", "probability", "risk", "percent",
]);

/**
 * Date vocabulary (R77): month names, holidays, and the
 * purpose nouns of R78/R80. A date phrase is sentence
 * furniture exactly like a forecast phrase — "local time
 * on July 4 in London" states London, never a city named
 * "July 4 in London"; "Grand Haven on July 4" states
 * Grand Haven. A month word alone is not furniture
 * ("Cape May New Jersey", "Christmas Florida" keep
 * their names): a date reads only as month-plus-day,
 * day-of-month, an ISO date, or a holiday after "on"
 * (leading) / trailing the stated place.
 */
const MONTH_NAMES = new Set([
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november",
  "december",
]);
// R88: no single-word holiday set beside the pattern —
// every door reads the full HOLIDAY_PATTERN class.
const MONTH_PATTERN = String.raw`(?:january|february|march|april|may|june|july|august|september|october|november|december)`;
const HOLIDAY_PATTERN = String.raw`(?:(?:christmas|thanksgiving|halloween|easter|hanukkah|kwanzaa|diwali|ramadan)(?:\s+(?:day|eve))?|new year['’]?s(?: day| eve)?|valentine['’]?s day|independence day|memorial day|labor day|mother['’]?s day|father['’]?s day)`;
const DATE_PATTERN = String.raw`(?:${MONTH_PATTERN}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}(?:st|nd|rd|th)\s+of\s+${MONTH_PATTERN}(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2})`;

/**
 * True when a capture is exactly a date/holiday phrase
 * (R88): "Valentine's Day", "Christmas", "July 4" after
 * "for" is the date the ask is for, never the place it
 * asks about. A holiday carrying its region is a name
 * and is not exact ("Christmas Florida" reads).
 */
const DATE_PHRASE_RE = new RegExp(
  `^(?:${HOLIDAY_PATTERN}|${DATE_PATTERN})$`,
  "i",
);
export function isDatePhraseCapture(phrase: string): boolean {
  return DATE_PHRASE_RE.test(phrase.trim());
}

const DATE_PHRASE_START_RE = new RegExp(
  `^(?:${HOLIDAY_PATTERN}|${DATE_PATTERN})(?:\\s|$|[,.;:!?])`,
  "i",
);
/**
 * True when text starts with a date/holiday phrase
 * (R88) — the scan capture grammar truncates "July 4"
 * to "July", so the capture alone cannot tell.
 */
export function startsWithDatePhrase(text: string): boolean {
  return DATE_PHRASE_START_RE.test(text.trim());
}

/** True when the words start with a full holiday phrase (R88). */
const HOLIDAY_START_RE = new RegExp(`^${HOLIDAY_PATTERN}(?:\\s|$)`, "i");
function startsWithHoliday(words: string[]): boolean {
  return HOLIDAY_START_RE.test(words.join(" "));
}

/**
 * Forecast-time phrases (R92): the multiword forms are
 * one sentence unit exactly like the R39 next/this
 * week forms — "next few days", "coming weekend",
 * "this coming weekend", "into next week", "after
 * today" state when, never where. A capture that is
 * exactly one states no place at any door; trailing
 * a stated place it terminates the capture; leading
 * one it strips whole before the stated place.
 */
const FORECAST_PHRASE_PATTERN = String.raw`(?:(?:the\s+)?(?:next|coming|following)\s+(?:few\s+)?(?:days|weeks|months|week|weekend)|this\s+coming\s+(?:weekend|week|days?)|coming\s+(?:weekend|week)|few\s+(?:days|weeks|months)|(?:next|this)\s+(?:week|weekend|month|year))`;
const FORECAST_PHRASE_RE = new RegExp(
  `^(?:(?:for|over|into|after|in|on)\\s+)?(?:${FORECAST_PHRASE_PATTERN}|(?:after|into)\\s+(?:today|tomorrow|tonight))$`,
  "i",
);
/** True when a capture is exactly a forecast-time phrase (R92). */
export function isForecastPhraseCapture(phrase: string): boolean {
  return FORECAST_PHRASE_RE.test(phrase.trim());
}

/**
 * Purpose nouns (R78/R80): the activity a weather ask is
 * FOR is never the place it asks about — "Grand Haven
 * weather for work" states Grand Haven, never city
 * "work"; "weather in Grand Haven for a run" states
 * Grand Haven. Finite vocabulary like the filler class
 * (L2): an unlisted bare purpose noun after "for" still
 * terminates a stated place's capture (R80), it just
 * cannot be told from a city when it stands alone as
 * the whole capture. A purpose word carrying a stated
 * region/country is a name and reads ("for Work
 * Texas" is not this class).
 */
const PURPOSE_NOUNS = new Set([
  "work", "school", "driving", "exercise", "fishing",
  "golf", "dinner", "lunch", "breakfast", "brunch",
  "church", "vacation", "holiday", "shopping",
  "errands", "running", "jogging", "walking", "hiking",
  "biking", "swimming", "camping", "practice",
  "rehearsal", "class", "classes", "appointment",
  "meeting", "party", "wedding", "funeral",
  "graduation", "concert", "festival", "commute",
]);

/**
 * True when a preposition capture is a purpose/locality
 * phrase, never a place (R78): determiner-led lowercase
 * furniture ("for a run", "for the commute", "near the
 * lake") or a bare purpose noun ("for work", "for
 * driving") with no stated region/country. A determiner
 * name keeps its capital ("for the Dalles", "near the
 * Hague") and a purpose word carrying its region is a
 * name; both read.
 */
/**
 * Activity/forecast furniture that may follow a purpose
 * noun (R85): "Work Tomorrow", "Church Service", "Golf
 * Tournament", "Wedding Reception" are purpose phrases
 * in any casing — capitalization is transcription
 * furniture here, never a name signal. A second word
 * outside this class and the generic place suffixes
 * keeps the R83 name reading ("Church Point").
 */
const PURPOSE_FURNITURE_SECONDS = new Set([
  "service", "services", "tournament", "game", "games",
  "trip", "event", "events", "reception", "ceremony",
  "parade", "picnic", "outing", "tomorrow", "today",
  "tonight", "yesterday", "morning", "afternoon",
  "evening", "night", "weekend", "week",
  "monday", "tuesday", "wednesday", "thursday",
  "friday", "saturday", "sunday",
]);

export function isPurposeCapture(
  captureWords: string[],
  place: ExplicitPlace,
): boolean {
  if (place.region || place.country) return false;
  const [first = "", second = ""] = captureWords;
  if (/^(?:a|an|the)$/i.test(first)) {
    // R85: a determiner before a purpose noun is
    // purpose in any casing ("for the Commute");
    // a determiner name keeps its capital and its
    // non-purpose word ("for the Dalles").
    return (
      /^[a-z]/.test(second) ||
      PURPOSE_NOUNS.has(second.toLowerCase()) ||
      PURPOSE_FURNITURE_SECONDS.has(second.toLowerCase())
    );
  }
  if (!PURPOSE_NOUNS.has(first.toLowerCase())) return false;
  // R83: a purpose noun rejects standalone purpose
  // only. A multiword town name headed by one reads
  // ("Church Point", "School Creek", "Golf Manor",
  // lowercase transcription included when the second
  // word is a generic place suffix); purpose
  // furniture after it ("church service", "school
  // tomorrow", "dinner tonight") states no place.
  // R85: that furniture reads the same capitalized
  // ("Work Tomorrow", "Church Service", "Work
  // Meeting") — it never outranks a stated place
  // and never reads as a town standalone.
  if (captureWords.length === 1) return true;
  const secondLower = second.toLowerCase();
  if (
    PURPOSE_FURNITURE_SECONDS.has(secondLower) ||
    PURPOSE_NOUNS.has(secondLower)
  ) {
    return true;
  }
  if (/^\p{Lu}/u.test(second)) return false;
  if (
    /^(?:point|creek|manor|city|town|village|falls|springs|harbor|harbour|river|grove|rapids|heights|valley|cove|landing|crossing|junction|plains|beach|bend|county|ridge|hollow|gap|hill|hills|lake|bay|port|fort|mount|peak|shore|island|park)$/.test(
      secondLower,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Furniture base of a token (R42): possessive forecast
 * words read as their base ("today's"/"today’s" → today,
 * "Monday's" → monday) and spoken possessives likewise
 * ("todays" → today). Genuine apostrophe names are not
 * forecast words and keep their form ("Martha's").
 */
const SPOKEN_POSSESSIVES: Record<string, string> = {
  todays: "today", tonights: "tonight", tomorrows: "tomorrow",
  yesterdays: "yesterday", weekends: "weekend", weeks: "week",
  mondays: "monday", tuesdays: "tuesday", wednesdays: "wednesday",
  thursdays: "thursday", fridays: "friday", saturdays: "saturday",
  sundays: "sunday", mornings: "morning", evenings: "evening",
};
export function furnitureBase(word: string): string {
  const lower = word.toLowerCase();
  const unpossessed = lower.replace(/['’]s$/, "");
  if (unpossessed !== lower) return unpossessed;
  return SPOKEN_POSSESSIVES[lower] ?? lower;
}

/**
 * Sentence words that may precede a stated place but are never
 * part of it (R18, extended to the full class by R20):
 * prepositions stack in speech ("weather like for in Spring
 * Lake Michigan" — Larry's live retest, 2026-12-23, captured
 * city "in Spring Lake"), filler prefixes ride along ("hey",
 * "all right", "well,"), adjectives and forecast words lead
 * captures ("local weather", "weather for tomorrow in Grand
 * Haven"). Whole-word only, so single-token names ("Overland
 * Park", "Atwater") are untouched. Tradeoff: a genuine
 * multi-word city whose first word is one of these would lose
 * that word; none is known in the test corpus.
 */
const SENTENCE_WORDS = new Set([
  "in", "for", "at", "near", "nearby", "around", "over", "like",
  // R92 forecast prepositions belong to the sentence
  // ("weather into next week" / "after today" state
  // no place; the words never enter or assert as a
  // city, and strip before a stated place).
  "into", "after",
  "on", "to", "of", "from", "with", "by", "during", "outside",
  "hey", "so", "okay", "ok", "well", "alright",
  // R26 filler/greeting words strip like the rest of the
  // class ("thanks, Grand Haven", "hello Grand Haven");
  // code form still wins, so "HI" remains Hawaii.
  "thanks", "thank", "hello", "hi", "please", "sorry",
  "everyone", "everybody",
  // Forecast-time words leading a capture belong to the
  // sentence too: "weather for tomorrow in Grand Haven"
  // captures "tomorrow in Grand Haven" without this.
  "today", "tomorrow", "tonight",
  // R20 adjectives: "local/hourly/current/daily weather"
  // states no place; the adjective is never a city.
  "local", "hourly", "current", "daily",
  // R45 locality furniture and R42 time furniture leading
  // a capture belong to the sentence ("downtown Grand
  // Haven Michigan", "later today umbrella").
  "downtown", "uptown", "later", "now",
  // R73 pronoun bases: contraction lead-ins read through
  // furnitureBase ("it's" → it, "that's" → that), so a
  // placeless forecast statement ("It's supposed to
  // rain?", "It's gonna rain") states no place instead
  // of inventing a contraction city. Code form still
  // wins ("Rome IT" is Italy, never the pronoun).
  "it", "that",
  // R89 discourse filler strips leading a stated
  // place exactly as it trails one ("Actually Grand
  // Haven weather" states Grand Haven).
  ...DISCOURSE_FILLER_WORDS,
]);

/**
 * Time/deictic words (R20): sentence words, but genuine names
 * start with some of them ("Morning Sun Iowa", "Home
 * Pennsylvania"), so they strip only when a preposition
 * follows — the shape where they are unambiguously furniture
 * ("tomorrow morning in Kansas City", "around noon in Grand
 * Haven", "here in Grand Haven"). A lone such word is still
 * never a place; the doors reject it via isSentenceOnlyPhrase.
 */
const CONDITIONAL_SENTENCE_WORDS = new Set([
  "noon", "midnight", "morning", "afternoon", "evening",
  "here", "there", "home", "me",
]);

const PREPOSITIONS = new Set([
  "in", "for", "at", "near", "nearby", "around", "over",
]);

/**
 * Forecast-time words (R31): day names and abbreviations and
 * next/this week/weekend/month forms join today/tomorrow in
 * the sentence-word class — "weather for Monday" states no
 * place, and "weather for next week in Spring Lake" states
 * Spring Lake, never city "Monday" or "next". They strip
 * from a capture only before a preposition or another
 * forecast word, so a genuine day-name city keeps its name
 * ("Friday Harbor", "Sunday River", "Sun City").
 */
const FORECAST_WORDS = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri",
  "sat", "sun",
  "next", "this", "week", "weekend", "month", "year",
]);

/**
 * Country codes as values: AT/BE/SK/IS/MT/AL/ME/MD/BY/AM are
 * name-only table entries (their code is no key, so it can
 * never eat a word), but written in code form they are still
 * known codes (R29).
 */
const COUNTRY_CODES = new Set(
  Object.values(COUNTRIES).map((c) => c.code.toLowerCase()),
);

/** True when a lowercase token is a known region/country code. */
export function isKnownPlaceCode(lower: string): boolean {
  return Boolean(
    US_STATES[lower] ||
      CA_REGIONS[lower] ||
      AU_REGIONS[lower] ||
      COUNTRIES[lower] ||
      COUNTRY_CODES.has(lower),
  );
}

/**
 * Code form (R13/R29): an all-uppercase known region/country
 * code is a code, never a sentence word — "HI" is Hawaii,
 * "ME" is Maine, "IN" is Indiana, "OK" is Oklahoma, "NO" is
 * Norway, "AT" is Austria, "IT" is Italy. No check may
 * lowercase a token before this one.
 */
export function isCodeFormPlaceCode(word: string): boolean {
  return (
    /^[A-Z]{2,3}$/.test(word) && isKnownPlaceCode(word.toLowerCase())
  );
}

/** True when a word belongs to the sentence, never to a place (R20). */
export function isSentenceWord(word: string): boolean {
  // Code form wins at every check (R29).
  if (isCodeFormPlaceCode(word)) return false;
  const lower = furnitureBase(word);
  return (
    SENTENCE_WORDS.has(lower) ||
    CONDITIONAL_SENTENCE_WORDS.has(lower) ||
    FORECAST_WORDS.has(lower) ||
    lower === "all" ||
    lower === "right"
  );
}

/**
 * Lead-in/request phrases (R95, final gate batch): "quick
 * question", "one question", "just a question" head a
 * request, never a place. One class, consumed by the
 * sentence-only check, the leading strip, and the
 * validation gate — a lead-in alone falls through
 * honestly, a stated place after one reads clean.
 */
const LEAD_IN_PHRASE =
  /^(?:(?:quick|short|simple|one|just\s+a|a\s+quick|a\s+short)\s+question|question)(?:\s*[,;:])?$/i;
const LEAD_IN_PREFIX =
  /^(?:(?:quick|short|simple|one|just\s+a|a\s+quick|a\s+short)\s+question|question(?=\s*[,;:]))(?:\s*[,;:])?\s+(?=\S)/i;

/**
 * True when a phrase is nothing but sentence words ("local",
 * "noon", "all right", "around here" after its stack is read)
 * — it states no place, and the caller falls through to saved
 * location, device timezone, or the city ask (R20).
 */
export function isSentenceOnlyPhrase(phrase: string): boolean {
  // An exact date/holiday phrase states no place (R88):
  // "Valentine's Day" alone is the date, never a city;
  // carrying its region it is a name ("Christmas
  // Florida" is not exact and reads).
  if (isDatePhraseCapture(phrase)) return true;
  // An exact forecast-time phrase states no place
  // (R92): "next few days" / "into next week" /
  // "after today" are when, never where.
  if (isForecastPhraseCapture(phrase)) return true;
  // A whole filler/greeting phrase states no place (R26):
  // "good morning", "I wonder", "thank you" reject at every
  // door instead of capturing as the city.
  if (isFillerSentence(phrase)) return true;
  // A lead-in/request phrase alone states no place
  // (R95): "quick question" is the request's head,
  // never a city.
  if (LEAD_IN_PHRASE.test(phrase.trim())) return true;
  // Case survives tokenizing (R29): lowercasing first read
  // code-form HI/ME/IN as the sentence words hi/me/in.
  const tokens = phrase
    .split(/[\s,;:]+/)
    .map((t) => t.replace(/[?.!]+$/, ""))
    .filter(Boolean);
  // A capitalized day-part heading a capitalized name is a
  // name, not sentence furniture ("Morning Sun" with no
  // region stated still reads; R41).
  if (
    tokens.length >= 2 &&
    /^(?:Morning|Afternoon|Evening|Night)$/.test(tokens[0]) &&
    /^[A-Z]/.test(tokens[1])
  ) {
    return false;
  }
  return tokens.length > 0 && tokens.every((t) => isSentenceWord(t));
}

/**
 * Strip a leading preposition/filler stack from a captured place
 * phrase (R18/R20). Strips only while a remainder survives: a
 * phrase that is nothing but sentence words is returned
 * unchanged for the caller's own rejection path. Filler may
 * carry its comma ("well, Spring Lake Michigan" — the comma
 * belongs to the filler, not to comma structure, R12).
 */
/**
 * Multi-word filler/greeting phrases that may precede a
 * stated place but are never part of it (R26): "thanks,
 * Grand Haven", "good morning, Spring Lake Michigan", "I
 * wonder, Grand Haven weather". Stripped only while a
 * remainder survives; a phrase that is nothing but filler
 * is returned unchanged for the caller's rejection path.
 * R67 lead-ins are the same class: a pronoun-be, live-in,
 * or city-is statement ("I'm in Spring Lake Michigan",
 * "we live in Grand Haven", "my city is …", spoken
 * "Im in …" / "were in …") strips whole with its
 * preposition, so the contraction never enters the city
 * at any door; with no place after it ("I'm home") the
 * remainder rejects at the door as sentence-only.
 * R74: a filler stack may end on over/on ("all over
 * Grand Haven", "right on Grand Haven", "all the way
 * over …", "down on …") — the stack strips whole at
 * every door exactly like the in/at forms (R70 parity);
 * listed filler never enters the city.
 */
const LEADING_FILLER_PHRASES =
  /^(?:(?:quick|short|simple|one|just\s+a|a\s+quick|a\s+short)\s+question|the\s+(?:city|town|village|borough)\s+of|all\s+right|thank\s+you(?:\s+(?:very\s+much|so\s+much))?|thanks\s+(?:a\s+lot|so\s+much)|good\s+(?:morning|afternoon|evening|day)|i\s+(?:was\s+)?wonder(?:ing)?|just\s+wondering|(?:hey|hello|hi)\s+(?:there|everyone|everybody|all)|excuse\s+me|pardon\s+me|by\s+the\s+way|(?:right|all|just|way|close|far)(?:\s+the\s+way)?(?:\s+(?:here|there))?(?:\s+(?:down|up|out|back|over))?\s+(?:in|at|near|around|by|outside|inside|to|over|on)|(?:down|up|out|back)\s+(?:in|at|near|around|by|outside|inside|over|on)|(?:i(?:['’]m|\s+am)|we(?:['’]re|\s+are)|it(?:['’]s|\s+is)|this\s+is|that\s+is|i\s+live|we\s+live|my\s+city\s+is|the\s+city\s+is|im|were)(?:\s+currently)?(?:\s+(?:over\s+)?(?:in|at|near|around|from))?)(?:\s*[,;:])?\s+(?=\S)/i;

/**
 * Multi-word forecast phrases that may precede a stated
 * place but are never part of it (R39): "next week Spring
 * Lake Michigan", "this weekend Grand Haven", "tomorrow
 * morning Spring Lake", "Friday morning Spring Lake". The
 * single-word strip left the phrase's last word in the
 * city ("week Spring Lake") because a forecast word
 * before a name word reads as a genuine name (R31). The
 * phrase is one sentence unit and strips whole, only
 * while a remainder survives; a lone day name is not a
 * unit, so "Friday Harbor" keeps its name.
 */
const LEADING_FORECAST_PHRASES = new RegExp(
  String.raw`^(?:${FORECAST_PHRASE_PATTERN}|(?:into|after)\s+(?:today|tomorrow|tonight|(?:next|this)\s+(?:week|weekend|month))|(?:next|this)\s+(?:week|weekend|month|year|morning|afternoon|evening|night|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?)|(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+(?:morning|afternoon|evening|night))(?:['’]s)?(?:\s*[,;:])?\s+(?=\S)`,
  "i",
);

const LEADING_DATE_PHRASE = new RegExp(
  String.raw`^(?:on\s+)?(${DATE_PATTERN}|${HOLIDAY_PATTERN})\s+(?:in|at|near|around)\s+(?=\S)`,
  "i",
);

export function stripLeadingSentenceWords(phrase: string): string {
  let rest = phrase.trim();
  for (;;) {
    // R77: a date phrase before its preposition belongs
    // to the sentence ("July 4 in London", "on Christmas
    // in London", "2026-07-04 in London" state London) —
    // the date never enters the city. A holiday before
    // an exact region label is a name-plus-region
    // statement and keeps its name ("Christmas in
    // Florida", R32 parity); a numeric date is
    // unambiguous and strips either way.
    const datePhrase = rest.match(LEADING_DATE_PHRASE);
    if (datePhrase) {
      const remainder = rest.slice(datePhrase[0].length).trim();
      const holidayLed = !/\d/.test(datePhrase[1]);
      if (
        !holidayLed ||
        (knownRegionPhrase(remainder) === null &&
          countryNameFor(remainder) === null)
      ) {
        rest = remainder;
        continue;
      }
      return rest;
    }
    const pair = rest.match(LEADING_FILLER_PHRASES);
    if (pair) {
      rest = rest.slice(pair[0].length).trim();
      continue;
    }
    const forecastPhrase = rest.match(LEADING_FORECAST_PHRASES);
    if (forecastPhrase) {
      // R41: a capitalized day-part heading a capitalized
      // name after lowercase forecast furniture is the
      // name, never the phrase's optional day-part ("next
      // Friday Morning Sun Iowa", "tomorrow Evening Shade
      // Arkansas", "this Morning Sun Iowa"). Strip the
      // phrase without the day-part; the name then reads
      // whole. A lowercase day-part is furniture ("next
      // Friday morning Spring Lake Michigan"), and
      // titlecase-every-word input keeps the forecast
      // reading (closed limit L1).
      const phraseTokens = forecastPhrase[0]
        .trim()
        .replace(/[,;:]$/, "")
        .split(/\s+/);
      const dayPart = phraseTokens[phraseTokens.length - 1];
      const remainder = rest.slice(forecastPhrase[0].length).trim();
      const remainderFirst = remainder.split(/\s+/)[0] ?? "";
      const prefix = phraseTokens.slice(0, -1);
      const dayNames = new Set([
        "monday", "tuesday", "wednesday", "thursday",
        "friday", "saturday", "sunday",
      ]);
      if (
        /^(?:Morning|Afternoon|Evening|Night)$/.test(dayPart) &&
        /^\p{Lu}\p{Ll}/u.test(remainderFirst) &&
        prefix.length > 0 &&
        (prefix[0] === prefix[0].toLowerCase() ||
          (prefix.length === 1 &&
            dayNames.has(prefix[0].toLowerCase())))
      ) {
        rest = `${dayPart} ${remainder}`;
        continue;
      }
      rest = remainder;
      continue;
    }
    const word = rest.match(
      /^([\p{L}][\p{L}\p{M}'’-]*)(?:\s*[,;:])?\s+(?=\S)/iu,
    );
    if (!word) return rest;
    // R45 determiner furniture: "the Grand Haven Michigan
    // area" states Grand Haven — "the" strips when the
    // remainder already states a multiword city with its
    // region/country. A genuine determiner name keeps it
    // ("The Dalles Oregon", "The Woodlands Texas": the
    // remainder city is one word).
    if (word[1].toLowerCase() === "the") {
      const remainder = rest.slice(word[0].length).trim();
      const remainderPlace = splitPlacePhrase(remainder);
      if (
        remainderPlace &&
        (remainderPlace.region || remainderPlace.country) &&
        remainderPlace.city.includes(" ")
      ) {
        rest = remainder;
        continue;
      }
      return rest;
    }
    // Possessive forecast words strip as their base (R42):
    // "today's Spring Lake Michigan" states Spring Lake.
    const lower = furnitureBase(word[1]);
    const conditional = CONDITIONAL_SENTENCE_WORDS.has(lower);
    const forecast = FORECAST_WORDS.has(lower);
    if (!SENTENCE_WORDS.has(lower) && !conditional && !forecast) {
      return rest;
    }
    // Code form wins (R13): an all-uppercase 2-3 letter token is
    // a code, not a sentence word — "AT Vienna" is Austria,
    // never the preposition "at" with a city after it. The
    // exception is a code-shaped preposition introducing an
    // exact region/country label (R38): "IN JAPAN" and "AT
    // Austria" state the label, never a city named IN/AT;
    // before a city name the code stands.
    if (
      word[1].length <= 3 &&
      word[1] === word[1].toUpperCase() &&
      word[1] !== word[1].toLowerCase()
    ) {
      if (lower === "in" || lower === "at") {
        const remainder = rest.slice(word[0].length).trim();
        if (
          remainder.split(/\s+/).length <= 2 &&
          (knownRegionPhrase(remainder) !== null ||
            countryNameFor(remainder) !== null)
        ) {
          rest = remainder;
          continue;
        }
      }
      return rest;
    }
    if (conditional || forecast) {
      const next = rest
        .slice(word[0].length)
        .trim()
        .match(/^([\p{L}][\p{L}\p{M}'’-]*)\b/iu);
      const nextLower = next?.[1].toLowerCase() ?? "";
      if (conditional) {
        // Strip only before a preposition (R20): "morning in
        // Kansas City" is furniture; "Morning Sun Iowa" is a
        // name and keeps its first word.
        if (!PREPOSITIONS.has(nextLower)) return rest;
        // "Home in Pennsylvania" is the name-plus-region
        // statement (R32), not the deictic: a preposition and
        // an exact stated region after "home" keep the name,
        // so the scan never demotes it to bare Pennsylvania.
        // "home in Grand Haven" still strips — a city after
        // the preposition is the deictic shape.
        if (lower === "home") {
          const remainder = rest.slice(word[0].length).trim();
          const regionPart = remainder.match(
            /^(?:in|for|at)\s+(.+)$/i,
          )?.[1];
          if (
            regionPart &&
            regionPart.split(/\s+/).length <= 2 &&
            knownRegionPhrase(regionPart) !== null
          ) {
            return rest;
          }
        }
      } else if (
        // Forecast words strip before a preposition or more
        // forecast/sentence furniture (R31): "next week in
        // Spring Lake", "Monday morning in Kansas City". A
        // day name before a name word is a genuine name
        // ("Friday Harbor") and keeps its first word.
        !PREPOSITIONS.has(nextLower) &&
        !FORECAST_WORDS.has(nextLower) &&
        !CONDITIONAL_SENTENCE_WORDS.has(nextLower) &&
        !SENTENCE_WORDS.has(nextLower)
      ) {
        return rest;
      }
    }
    rest = rest.slice(word[0].length).trim();
  }
}

/**
 * A preposition immediately before a trailing stated region is
 * a sentence word, not part of the city (R18): "Spring Lake in
 * Michigan" is Spring Lake, Michigan — never city "Spring Lake
 * in". Only fires when the trailing words are a known region
 * or country ("Friday Harbor in Canada", R32), so a genuine
 * city word before a non-region stays. Shared by the weather,
 * time, and bare-answer doors.
 *
 * Code form is never a preposition (R35): an all-uppercase
 * known code before a trailing country is the region
 * assertion under that country and survives to the splitter
 * ("Columbus IN US" is Columbus, Indiana, US — dropping IN
 * geocoded Columbus, Ohio), and a foreign code survives
 * rather than guessing ("Columbus IN Canada" never becomes
 * Columbus, Canada). The code drops only when it asserts
 * nothing the trailing label does not already place: a
 * trailing region ("Columbus IN Indiana", "Spring Lake IN
 * Michigan") or its own country stated twice ("Vienna AT
 * Austria").
 */
export function dropPrepositionBeforeRegion(phrase: string): string {
  const tokens = phrase.split(/\s+/).filter(Boolean);
  for (const len of [3, 2, 1]) {
    if (tokens.length <= len + 1) continue;
    const prep = tokens[tokens.length - len - 1];
    if (!/^(?:in|for|at|near|around)$/i.test(prep)) continue;
    const trailing = tokens.slice(-len).join(" ");
    const trailingRegion = knownRegionPhrase(trailing);
    const trailingCountry = countryNameFor(trailing);
    // R81: region-plus-country after the preposition
    // is the stated label whole ("Windsor near
    // Ontario Canada", "Vancouver near British
    // Columbia Canada"), never locality furniture.
    if (
      trailingRegion !== null ||
      trailingCountry !== null ||
      remainderIsRegionLabel(tokens.slice(-len))
    ) {
      if (
        isCodeFormPlaceCode(prep) &&
        trailingCountry !== null &&
        trailingRegion === null &&
        countryNameFor(prep) !== trailingCountry
      ) {
        continue;
      }
      // R68/R25: a lowercase code in its comma slot
      // before its stated country is the region
      // assertion, never the preposition it spells
      // ("Columbus, in US" is Columbus, Indiana, US).
      if (
        trailingCountry !== null &&
        trailingRegion === null &&
        tokens[tokens.length - len - 2]?.endsWith(",") &&
        knownRegionPhrase(prep, trailingCountry) !== null
      ) {
        continue;
      }
      tokens.splice(tokens.length - len - 1, 1);
      // R95: an extra directional before the dropped
      // preposition is the same stack ("Grand Haven
      // over in Michigan" states Grand Haven, Michigan
      // at every door; the directional never rides in
      // the city). Code form is never the directional.
      const directional = tokens[tokens.length - len - 1];
      if (
        directional &&
        /^(?:over|up|down|out|back)$/i.test(directional) &&
        !isCodeFormPlaceCode(directional) &&
        tokens.length > len + 1
      ) {
        tokens.splice(tokens.length - len - 1, 1);
      }
      return tokens.join(" ");
    }
    // "<region> state" is the stated region with its label
    // ("Friday Harbor in Washington state", R32): the
    // preposition and the label both belong to the sentence.
    if (
      len === 2 &&
      tokens[tokens.length - 1].toLowerCase() === "state" &&
      knownRegionPhrase(tokens[tokens.length - 2]) !== null
    ) {
      tokens.splice(tokens.length - len - 1, 1);
      tokens.pop();
      return tokens.join(" ");
    }
  }
  return phrase;
}

/**
 * Strip trailing time furniture from a stated place phrase
 * (R42): "New York City New York at noon", "Spring Lake
 * Michigan this weekend's", "Grand Haven today's" state
 * their place; the furniture never enters the city and
 * never breaks the capture. Shared by the place-first,
 * bare-answer, and time doors; splitPlacePhrase applies
 * the same class word-by-word in tokenizeSegment. Only
 * strips while a remainder survives.
 */
const TRAILING_FURNITURE_PATTERNS: RegExp[] = [
  // R92/R93 forecast-time phrases terminate a stated
  // place whole, preposition included: "Spring Lake
  // Michigan for/over the next few days", "into next
  // week", "after today", "this coming weekend"
  // state Spring Lake at every door.
  /\s+(?:for|over|into|after)\s+(?:the\s+)?(?:next|coming|following)\s+(?:few\s+)?(?:days|weeks|months|week|weekend)\s*$/i,
  /\s+(?:for|over|into|after)\s+(?:this\s+coming|coming)\s+(?:weekend|week)\s*$/i,
  /\s+(?:this\s+coming|coming)\s+(?:weekend|week)\s*$/i,
  /\s+(?:the\s+)?(?:next|coming|following)\s+(?:few\s+)?(?:days|weeks|months)\s*$/i,
  /\s+(?:after|into)\s+(?:today|tomorrow|tonight)\s*$/i,
  /\s+in\s+(?:a\s+)?few\s+(?:days|weeks|months)\s*$/i,
  // R51 forecast stacks strip whole, preposition included:
  // "Grand Haven on Friday" / "for tomorrow" / "on Monday
  // morning" / "for the weekend" state Grand Haven, never
  // a stranded "Grand Haven on".
  /\s+(?:on|for)\s+(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?\s*$/i,
  /\s+(?:on|for)\s+(?:this|next)\s+(?:week|weekend|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?\s*$/i,
  /\s+for\s+(?:the\s+)?(?:weekend|week)\s*$/i,
  // R52 chance tails end a stated place like weather tails;
  // R60 the percent-sign form is the same tail ("50%
  // chance of rain", "50 % chance of rain", "50% rain
  // chance" state the place before them).
  /\s+(?:\d+\s*%\s*|\d+\s+(?:percent\s+)?|percent\s+)?(?:chance|likelihood|probability|risk)\s+of\s+(?:rain|snow|storms?|thunderstorms?)\s*$/i,
  /\s+(?:\d+\s*%\s*)?(?:rain|snow)\s+chance\s*$/i,
  /\s+(?:at|around)\s+(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*$/i,
  /\s+all\s+(?:day|weekend|week|morning|afternoon|evening|night)\s*$/i,
  /\s+(?:during|over)\s+the\s+(?:weekend|week|day)\s*$/i,
  /\s+(?:at|around)\s+(?:noon|midnight)\s*$/i,
  /\s+in\s+the\s+(?:morning|afternoon|evening|night)\s*$/i,
  /\s+later\s+(?:today|tonight)\s*$/i,
  /\s+right\s+now\s*$/i,
  /\s+(?:this|next)\s+(?:week|weekend|month|year|morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?(?:['’]s)?\s*$/i,
  /\s+(?:today|tomorrow|tonight|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?(?:['’]s)?\s*$/i,
  // R62 long polite endings strip like the short forms.
  /\s+(?:now|noon|midnight|please|thanks(?:\s+(?:a lot|so much|very much))?|thank you(?:\s+(?:very much|so much))?|todays|tonights|tomorrows|yesterdays)\s*$/i,
  /\s+(?:today|tonight|tomorrow|yesterday|weekend|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|evening)['’]s\s*$/i,
  // R84 trailing date phrases terminate whole, the
  // determiner included: "London on the 4th of July"
  // / "on the weekend" / "on the holiday" / "on the
  // 4th" state London, never "London on the" residue.
  // These run before the bare-date pattern below,
  // which would otherwise strand "on the".
  new RegExp(
    String.raw`\s+(?:on|for)\s+the\s+(?:${DATE_PATTERN}|${HOLIDAY_PATTERN}|weekend|week|holiday|\d{1,2}(?:st|nd|rd|th))\s*$`,
    "i",
  ),
  /\s+(?:on|for)\s+the\s+(?:weekend|week|holiday)\s*$/i,
  // R77 trailing dates strip whole, preposition
  // included: "Grand Haven on July 4" / "London on
  // Christmas" / "Grand Haven July 4" state their
  // place; the date never rides in the city. R84:
  // holiday-Day forms are the same date ("London on
  // Christmas Day" / "on Thanksgiving Day").
  // R88: "for" introduces the same date ("London for
  // Valentine's Day" / "for Christmas" state London).
  new RegExp(String.raw`\s+(?:on|for)\s+(?:${DATE_PATTERN}|${HOLIDAY_PATTERN})\s*$`, "i"),
  new RegExp(String.raw`\s+${DATE_PATTERN}\s*$`, "i"),
  // R80 trailing purpose/locality phrases terminate
  // the stated place: "Grand Haven for a run" / "near
  // the lake" / "by the lake" / "for work" state Grand
  // Haven at every door; the phrase never enters the
  // city. A capitalized reference place after "near"
  // is locality furniture the same way ("Bay City near
  // Saginaw" states Bay City).
  /\s+for\s+(?:work|school|driving|exercise|fishing|golf|dinner|lunch|breakfast|brunch|church|vacation|holiday|shopping|errands|running|jogging|walking|hiking|biking|swimming|camping|practice|rehearsal|class|classes|appointment|meeting|party|wedding|funeral|graduation|concert|festival|commute)(?:\s+(?:service|services|tournament|game|games|trip|event|events|reception|ceremony|parade|picnic|outing|tomorrow|today|tonight|yesterday|morning|afternoon|evening|night|weekend|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday))?\s*$/i,
  // R86 trailing discourse filler ends the stated
  // place, comma or not ("Grand Haven anyway",
  // "Grand Haven, though", "Spring Lake Michigan
  // as well"); it never rides in the city.
  /(?:\s*,\s*|\s+)(?:anyway|though|as\s+well|also|too|actually)\s*$/i,
];
export function stripTrailingPlaceFurniture(phrase: string): string {
  let rest = phrase.trim();
  for (;;) {
    let stripped = rest;
    for (const pattern of TRAILING_FURNITURE_PATTERNS) {
      stripped = stripped.replace(pattern, "").trim();
      if (stripped !== rest) break;
    }
    if (stripped === rest) {
      // R81: "near" before an exact region/country
      // label is the region's preposition, never
      // locality furniture ("London near Ontario" /
      // "near Ontario Canada" / "near England" keep
      // their stated region at the time and bare
      // doors exactly as at extract); a capitalized
      // reference place that is no label still
      // terminates ("Bay City near Saginaw", "Grand
      // Haven near Lake Michigan").
      const nearReference = rest.match(
        /\s+near\s+(\p{Lu}[\p{L}'-]*(?:\s+\p{Lu}[\p{L}'-]*)?)\s*$/u,
      );
      if (
        nearReference &&
        !remainderIsRegionLabel(nearReference[1].split(/\s+/))
      ) {
        stripped = rest.slice(0, nearReference.index).trim();
      }
    }
    if (stripped === rest) {
      // R80/R82: determiner purpose/locality phrases
      // terminate ("for a run", "near the lake", "by
      // the lake"), but a by-the-sea/ocean name form
      // survives whole, region after it included
      // ("Carmel by the Sea", "Carmel by the Sea
      // California", lowercase transcription too) —
      // amputating it asserts a different city.
      const determinerPhrase = rest.match(
        /\s+(for|near|by)\s+(a|an|the)\s+([\p{L}][\p{L}'-]*)(?:\s+([\p{L}][\p{L}'-]*))?\s*$/iu,
      );
      if (determinerPhrase) {
        const [, prep, determiner, noun, tail] = determinerPhrase;
        const nameForm =
          /^by$/i.test(prep) &&
          /^the$/i.test(determiner) &&
          ((/^(?:sea|ocean)$/i.test(noun) &&
            (!tail || remainderIsRegionLabel([tail]))) ||
            // A capitalized noun after by-the is a
            // name form at this door exactly as in
            // the tokenizer, whose by-cut is
            // lowercase-only ("Grand Haven by the
            // Lake" reads whole at extract and time).
            /^\p{Lu}/u.test(noun));
        if (!nameForm) {
          stripped = rest.slice(0, determinerPhrase.index).trim();
        }
      }
    }
    if (stripped === rest || !stripped) return rest;
    rest = stripped;
  }
}

/** Abbreviations whose period belongs to a place name (R23). */
const PLACE_ABBREVIATIONS = new Set([
  "st", "ste", "mt", "ft", "dr", "mr", "mrs", "ms", "prof", "sr", "jr",
]);

/**
 * Abbreviations that sit MID-NAME after a directional or
 * name word (R28): "North St. Paul", "East St. Louis",
 * "Port St. Lucie", "Lake St. Clair". Their period belongs
 * to the name wherever in it they stand.
 */
const MID_NAME_ABBREVIATIONS = new Set(["st", "ste", "mt", "ft"]);

/** Directional/name prefixes a mid-name abbreviation follows. */
const NAME_PREFIX_WORDS = new Set([
  "north", "south", "east", "west", "port", "fort", "upper",
  "lower",
]);

/** Sentence starters that prove a preceding period ended a sentence. */
const SENTENCE_STARTERS = new Set([
  "thanks", "thank", "it", "please", "okay", "ok", "yes", "no",
  "good", "hello", "hi", "hey", "well", "so",
]);

function isKnownRegionCode(lower: string): boolean {
  return Boolean(US_STATES[lower] || CA_REGIONS[lower] || AU_REGIONS[lower]);
}

/**
 * Split text into sentence segments (R23). Periods inside
 * place abbreviations and initials ("St. Louis", "Mt.
 * Pleasant", "N. Charleston", "D.C." internal periods) are
 * not boundaries; a period after a sentence-ending region or
 * country code is ("Portland OR. Thanks!" — the code ends
 * the capture, the following sentence never enters the
 * city). Exclamation, question mark, semicolon, and spaced
 * em/en dashes bound segments like periods do.
 */
export function sentenceSegments(text: string): string[] {
  const boundaries: number[] = [];
  let segmentStart = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "—" || char === "–") {
      if (/\s/.test(text[i - 1] ?? "") && /\s/.test(text[i + 1] ?? "")) {
        boundaries.push(i);
        segmentStart = i + 1;
      }
      continue;
    }
    if (char === "!" || char === "?" || char === ";") {
      boundaries.push(i);
      segmentStart = i + 1;
      continue;
    }
    if (char !== ".") continue;
    // A decimal point is not a sentence boundary.
    if (/\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? "")) {
      continue;
    }

    const before = text.slice(segmentStart, i);
    const prev = before.match(/([\p{L}]+)$/u);
    if (!prev) {
      boundaries.push(i);
      segmentStart = i + 1;
      continue;
    }
    const token = prev[1];
    const lower = token.toLowerCase();
    const nextWord = text
      .slice(i + 1)
      .match(/^\s*([\p{L}][\p{L}\p{M}'’-]*)/u)?.[1];
    if (!nextWord) {
      boundaries.push(i);
      segmentStart = i + 1;
      continue;
    }
    // Initialism-internal period: "D.C." — the next letter
    // follows immediately, with no space.
    if (/^\p{L}/u.test(text[i + 1] ?? "")) continue;

    const prefixWords = before
      .slice(0, before.length - token.length)
      .split(/[\s,;:]+/)
      .map((w) => w.replace(/[^\p{L}\p{M}'’-]/gu, ""))
      .filter(Boolean);
    const immediatePrev = prefixWords[prefixWords.length - 1];
    const atPlaceStart =
      !immediatePrev ||
      PREPOSITIONS.has(immediatePrev.toLowerCase()) ||
      SENTENCE_WORDS.has(immediatePrev.toLowerCase()) ||
      /^(?:the|a|an)$/i.test(immediatePrev);

    if (token.length <= 3) {
      // A comma-slot code is never an abbreviation (R30):
      // "Helena, MT. Could you…" — MT sits in the region
      // slot (R9) and its period ends the sentence. An
      // all-uppercase known code is likewise the code, never
      // Mount ("Helena MT. Could you…", R29).
      // R55: a comma after filler only ("hey, St. Louis")
      // is not a region slot — the abbreviation after it
      // keeps its period exactly as without the comma.
      // The slot reading needs a place word before the
      // comma ("Helena, MT." still ends the sentence).
      const beforeToken = before.slice(0, before.length - token.length);
      const commaSlot =
        /,\s*$/.test(beforeToken) &&
        beforeToken
          .replace(/,\s*$/, "")
          .split(/[\s,;:]+/)
          .map((w) => w.replace(/[^\p{L}\p{M}'’-]/gu, ""))
          .filter(Boolean)
          .some(
            (w) =>
              !SENTENCE_WORDS.has(w.toLowerCase()) &&
              !PREPOSITIONS.has(w.toLowerCase()) &&
              !isFillerSentence(w),
          );
      const codeForm = isCodeFormPlaceCode(token);
      // A known abbreviation or single initial at the start
      // of a place keeps its period ("in St. Louis", "in N.
      // Charleston"); the same token after a full place word
      // ends the sentence ("Portland OR. Thanks", "Main St.
      // Thanks").
      if (
        atPlaceStart &&
        !commaSlot &&
        !codeForm &&
        (PLACE_ABBREVIATIONS.has(lower) || token.length === 1)
      ) {
        continue;
      }
      // Mid-name abbreviation (R28): "North St. Paul" keeps
      // its period after the directional, in any casing
      // ("north st. paul" transcribes the same name), and
      // after a capitalized name word before a capitalized
      // continuation ("Lake St. Clair"). A sentence starter
      // after the abbreviation still ends the sentence
      // ("Main St. Thanks"), and a sentence-ending code is
      // not an abbreviation ("Portland OR. Thanks", R23).
      if (
        MID_NAME_ABBREVIATIONS.has(lower) &&
        !commaSlot &&
        !codeForm &&
        immediatePrev &&
        !SENTENCE_STARTERS.has(nextWord.toLowerCase()) &&
        (NAME_PREFIX_WORDS.has(immediatePrev.toLowerCase()) ||
          (/^\p{Lu}/u.test(immediatePrev) &&
            /^\p{Lu}/u.test(nextWord)))
      ) {
        continue;
      }
      // A single initial inside a name ("John F. Kennedy")
      // is not a boundary unless a sentence starter follows
      // ("Washington D.C. Thanks" — the final initialism
      // period ends the sentence).
      if (
        token.length === 1 &&
        !SENTENCE_STARTERS.has(nextWord.toLowerCase())
      ) {
        continue;
      }
      if (isKnownPlaceCode(lower) || !atPlaceStart) {
        boundaries.push(i);
        segmentStart = i + 1;
        continue;
      }
    }
    boundaries.push(i);
    segmentStart = i + 1;
  }

  const segments: string[] = [];
  let start = 0;
  for (const boundary of boundaries) {
    segments.push(text.slice(start, boundary));
    start = boundary + 1;
  }
  segments.push(text.slice(start));
  return segments
    .map((segment, index) =>
      // A known region code immediately before a sentence
      // boundary sits in an explicit code slot, like the
      // comma slot (R13/R25): "Springfield il. Thanks" reads
      // Illinois at every door, so the segment carries the
      // code in code form. A lone code with no place word
      // before it is never rewritten, and a segment that
      // ended without a boundary keeps its stated casing.
      index >= boundaries.length
        ? segment
        : segment.replace(
        /\b([A-Za-z]{2,3})(\s*)$/,
        (whole, code: string, trail: string) => {
          if (!isKnownRegionCode(code.toLowerCase())) return whole;
          const prefix = segment
            .slice(0, segment.length - whole.length)
            .split(/[\s,;:]+/)
            .map((w) => w.replace(/[^\p{L}\p{M}'’-]/gu, ""))
            .filter(Boolean);
          const meaningful = prefix.some(
            (w) =>
              w.length > 2 &&
              !SENTENCE_WORDS.has(w.toLowerCase()) &&
              !PREPOSITIONS.has(w.toLowerCase()),
          );
          return meaningful ? `${code.toUpperCase()}${trail}` : whole;
        },
      ),
    )
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The first sentence segment: a following sentence never joins it. */
export function firstSentenceSegment(text: string): string {
  return sentenceSegments(text)[0] ?? "";
}

/** Filler/greeting sentences that never carry the place themselves. */
const FILLER_SENTENCES = new Set([
  "thanks", "thank you", "please", "okay", "ok", "all right",
  "alright", "good morning", "good afternoon", "good evening",
  "hello", "hi", "hey", "yes", "no",
  // R26 kin: wondering/greeting filler never carries the
  // place and never captures as the city when none is stated.
  "i wonder", "i was wondering", "just wondering", "wondering",
  "excuse me", "pardon me", "by the way", "hey there",
  "good day", "sorry", "thanks a lot", "thanks so much",
  "thank you very much",
  "thank you so much",
  // R86/R89 discourse filler alone states no place
  // and never captures as the city ("weather anyway").
  ...DISCOURSE_FILLER_WORDS,
  "as well",
]);

export function isFillerSentence(segment: string): boolean {
  // Code form wins (R29): "NO" is Norway, never the filler
  // word "no" — lowercasing first dropped the bare answer.
  if (isCodeFormPlaceCode(segment.trim())) return false;
  return FILLER_SENTENCES.has(
    segment
      .trim()
      .toLowerCase()
      .replace(/[?.!,;:]+$/, "")
      .replace(/\s+/g, " "),
  );
}

/**
 * The last sentence segment (R23): a place-first reading
 * starts after the last boundary before the weather tail,
 * so an earlier sentence ("Good morning. Spring Lake
 * Michigan. What's the weather like") never enters the
 * city. Trailing filler sentences ("Spring Lake Michigan.
 * Thanks.") do not break the place statement.
 */
export function lastSentenceSegment(text: string): string {
  const segments = sentenceSegments(text);
  while (
    segments.length > 1 &&
    isFillerSentence(segments[segments.length - 1])
  ) {
    segments.pop();
  }
  return segments[segments.length - 1] ?? "";
}

export interface ExplicitPlace {
  /** City name, or a 5-digit ZIP (the geocoder resolves ZIPs). */
  city: string;
  /** Stated region (full US state name, or as stated), else null. */
  region: string | null;
  /** Stated/inferred country code; absent when none is known. */
  country?: string | null;
}

function makePlace(
  city: string,
  region: string | null,
  country: string | null,
): ExplicitPlace | null {
  // R52: question/forecast furniture with no stated
  // region/country states no place, never an invented
  // city ("looking like", "supposed to be like", "chance
  // of rain"). Carrying a region the words are a genuine
  // name and read ("Looking Glass Michigan", "Chance
  // Oklahoma"); "Looking Glass" without one still reads —
  // only the furniture shapes reject.
  if (!region && !country) {
    // R92: an exact forecast-time phrase is never a
    // city ("next few days" / "into next week"
    // state no place at any door).
    if (isForecastPhraseCapture(city)) return null;
    const tokens = city.toLowerCase().split(/[\s,]+/).filter(Boolean);
    const furniture =
      tokens.some((t) =>
        ["supposed", "like", "chance", "likelihood",
          "probability", "risk", "percent"].includes(t),
      ) ||
      (tokens.length === 1 && tokens[0] === "looking") ||
      tokens.some(
        (t, i) => t === "looking" && tokens[i + 1] === "like",
      );
    if (furniture) return null;
  }
  return country ? { city, region, country } : { city, region };
}

/** True when a word is a place preposition ("in", "near", …). */
export function isPrepositionWord(word: string): boolean {
  return PREPOSITIONS.has(word.toLowerCase());
}

/**
 * Imperative-verb / question words that can head a genuine
 * place name (R34): Tell City, Show Low, Why. They reject a
 * leading phrase or bare answer only when no region/country
 * is stated — carrying one, the name reads at every door
 * (R25 parity with the extract and time doors).
 */
export const NAME_LEADING_WORDS = new Set([
  "tell", "show", "build", "make", "change", "read", "why",
  // R48: "May Oklahoma" is a name carrying its region;
  // region-less "may" stays modal furniture at the doors.
  "may",
  // R43: "Will County Illinois" is a name carrying its
  // region; "Will I need an umbrella" carries none and
  // rejects as the question it is.
  "will",
]);

/**
 * Determiner and request-noun furniture (R36): words a
 * request carries and a genuine verb-led name never does.
 * Finite vocabulary, like the filler class — a lone noun
 * city still reads ("Page Arizona"); only a verb-led city
 * carrying this furniture is a request phrase.
 */
const REQUEST_FURNITURE = new Set([
  "a", "an", "the", "this", "that", "my", "your", "our",
  "website", "site", "webpage", "page", "app", "application",
  "store", "shop", "business",
]);

/**
 * True when a parsed place is a request phrase wearing a
 * region (R36): "Build a website" + Michigan, "Show the" +
 * Indiana, "Make an app" + Michigan state no place at any
 * door, so a build request after a city prompt never
 * triggers the pending lookup. Genuine verb-led names
 * carrying their region ("Tell City Indiana", "Show Low
 * Arizona", "Why Arizona") carry no furniture and read.
 */
export function isRequestPhrasePlace(place: ExplicitPlace): boolean {
  const tokens = place.city.split(/[\s,]+/).filter(Boolean);
  if (!NAME_LEADING_WORDS.has(tokens[0]?.toLowerCase() ?? "")) {
    return false;
  }
  return tokens
    .slice(1)
    .some((t) => REQUEST_FURNITURE.has(t.toLowerCase()));
}

/**
 * Predicate/question furniture (R65, single-sourced R94):
 * words a weather predicate carries and a city name alone
 * never does. One set, consumed by the validation gate and
 * every door — the adjacent door's private copy is gone, so
 * the class cannot drift between doors again.
 */
export const PREDICATE_WORDS = new Set([
  "nice", "good", "bad", "pleasant", "unpleasant",
  "terrible", "awful", "great", "fine", "okay", "ok",
  "chill", "expected", "likely", "outside", "out",
  "sunny", "cloudy", "foggy",
  // Copula forms heading a predicate ("be nice", "is
  // nice") belong to the sentence, never to a city.
  "be", "is", "are", "was", "were", "looking", "feel",
  "feels",
]);

const CITY_PREPOSITIONS = new Set([
  "in", "for", "at", "near", "around", "over", "on",
  "by", "to", "from", "into", "after", "during", "with",
]);

/**
 * THE validation gate (R94, consolidation): every door
 * proposes candidates; only this gate asserts. A candidate
 * asserts only when its city is name-shaped — never
 * sentence words, never a predicate, never a request
 * phrase, never a preposition stack riding inside the
 * city ("Christmas over in London" states no such city;
 * genuine single-preposition names — "Lake in the
 * Hills", "Stoke by Nayland", "Carmel by the Sea" —
 * carry exactly one and read). Carrying a stated
 * region/country, a sentence-word or predicate city is a
 * genuine name ("Home Pennsylvania", "Nice France") and
 * reads. Gate failure is honest fall-through at the
 * calling door, never a wrong-place assertion — an
 * unlisted form (L2) now falls through instead of
 * asserting, which is what ends the patch cycle.
 */
export function validateAssertedPlace(
  place: ExplicitPlace | null,
  options?: { explicitPlacePreposition?: boolean },
): ExplicitPlace | null {
  if (!place || !place.city.trim()) return null;
  // R95: a lead-in/request phrase never asserts, with
  // or without a region wearing it ("quick question"
  // + Michigan states no place); a stated place after
  // the lead-in asserts clean ("quick question Grand
  // Haven" states Grand Haven).
  if (LEAD_IN_PHRASE.test(place.city.trim())) return null;
  const leadIn = place.city.match(LEAD_IN_PREFIX);
  if (leadIn) {
    place = { ...place, city: place.city.slice(leadIn[0].length).trim() };
    if (!place.city) return null;
  }
  // R95: an extra directional/preposition trailing the
  // city before its stated region terminates the city
  // ("Grand Haven over" + Michigan states Grand
  // Haven, Michigan) — the splitter drops the stack
  // whole; this is the gate backstop for any door
  // whose candidate still carries it. Genuine names
  // end on a name word, never a bare directional.
  if (place.region || place.country) {
    const cityTokens = place.city.split(/\s+/).filter(Boolean);
    while (
      cityTokens.length > 1 &&
      /^(?:over|up|down|out|back|in|at|near|around)$/i.test(
        cityTokens[cityTokens.length - 1],
      ) &&
      !isCodeFormPlaceCode(cityTokens[cityTokens.length - 1])
    ) {
      cityTokens.pop();
    }
    place = { ...place, city: cityTokens.join(" ") };
  }
  if (isRequestPhrasePlace(place)) return null;
  const tokens = place.city.split(/[\s,]+/).filter(Boolean);
  const prepositions = tokens.filter(
    (t, i) =>
      i > 0 &&
      CITY_PREPOSITIONS.has(t.toLowerCase()) &&
      !isCodeFormPlaceCode(t),
  );
  if (prepositions.length >= 2) return null;
  if (!place.region && !place.country) {
    if (isSentenceOnlyPhrase(place.city)) return null;
    // Code form wins (R29): "OK" is Oklahoma, never
    // the predicate it lowercases to.
    // R95: a predicate-named town explicitly stated
    // after in/at reads ("weather in Nice", "what
    // time is it in Nice?") — one capitalized name
    // word behind the place preposition is the town,
    // never the predicate. Bare or lowercase predicate
    // furniture still rejects ("Nice" alone, "weather
    // in nice", "be nice" state no place).
    const explicitPredicateTown =
      options?.explicitPlacePreposition === true &&
      tokens.length === 1 &&
      /^\p{Lu}\p{Ll}+$/u.test(tokens[0]);
    if (
      !explicitPredicateTown &&
      tokens.every(
        (t) =>
          PREDICATE_WORDS.has(t.toLowerCase()) &&
          !isCodeFormPlaceCode(t),
      )
    ) {
      return null;
    }
    if (isPurposeCapture(tokens, place)) return null;
  }
  return place;
}

/**
 * Clean one token: punctuation and spacing go, letters (unicode
 * included), digits, internal apostrophes and hyphens stay (R10).
 * "Tromsø" stays "Tromsø"; "32501" stays "32501".
 */
function cleanToken(word: string): string {
  return word
    .replace(/[^\p{L}\p{M}\p{N}'’-]/gu, "")
    .replace(/^['’-]+|['’-]+$/g, "");
}

/**
 * True when words are exactly a stated region/country label
 * ("North Carolina", "Vermont", "Wales", "Ontario Canada") —
 * the label a terminator name word precedes (R49).
 */
function remainderIsRegionLabel(words: string[]): boolean {
  if (words.length === 0) return false;
  // R68: region-plus-country in one segment is a stated
  // label ("IN US", "British Columbia Canada").
  if (regionCountrySegment(words) !== null) return true;
  if (words.length > 3) return false;
  const phrase = words.join(" ");
  if (knownRegionPhrase(phrase) !== null) return true;
  if (countryNameFor(phrase) !== null) return true;
  if (words.length >= 2) {
    const head = words.slice(0, -1).join(" ");
    return (
      knownRegionPhrase(head) !== null &&
      countryNameFor(words[words.length - 1]) !== null
    );
  }
  return false;
}

/**
 * Tokenize one comma segment, applying the forecast-terminator
 * cut (only after at least one place word, so a segment STARTING
 * with one — "this week" — is dropped by the caller, not
 * truncated to a false place) and trailing-filler strip.
 */
function tokenizeSegment(segment: string, regionFollows = false): string[] {
  let words = segment.split(/\s+/).map(cleanToken).filter(Boolean);
  // R81: a preposition before an exact stated
  // region/country label belongs to the sentence,
  // never to the city, in the shared splitter itself
  // ("London near Ontario" splits London, Ontario;
  // "Spring Lake in Michigan" splits Spring Lake,
  // Michigan) — the extract door's dropPreposition
  // reading at every door. Code form is never the
  // preposition ("Columbus IN US" keeps Indiana),
  // and a name-internal preposition before a
  // non-label keeps its words ("Lake in the Hills
  // Illinois", "Stratford on Avon").
  for (let i = 1; i < words.length; i++) {
    if (
      /^(?:in|for|at|near|around)$/i.test(words[i]) &&
      !isCodeFormPlaceCode(words[i]) &&
      remainderIsRegionLabel(words.slice(i + 1))
    ) {
      // R95: a directional before that preposition is
      // the same extra-preposition stack ("Grand Haven
      // over in Michigan"); both words belong to the
      // sentence, never to the city.
      const stackStart =
        i >= 2 &&
        /^(?:over|up|down|out|back)$/i.test(words[i - 1]) &&
        !isCodeFormPlaceCode(words[i - 1])
          ? i - 1
          : i;
      words.splice(stackStart, i - stackStart + 1);
      break;
    }
  }
  const cut = words.findIndex(
    (w, i) =>
      i > 0 &&
      // R49: a terminator word followed by exactly a
      // stated region/country label is a name word, never
      // an amputation ("Sea Level North Carolina", "Mount
      // Snow Vermont") — unless the words before it
      // already state a region, where it is trailing
      // weather furniture after a stated place (R42).
      // R53: the comma form is the same statement — a
      // weather/furniture name word ending the city
      // segment before a stated region segment keeps its
      // word ("Last Chance, Colorado", "Sea Level, North
      // Carolina"). Time terminators still cut ("Grand
      // Haven today, Michigan" states Grand Haven).
      // R57: the name word keeps its word only as the
      // segment's second word; after a fuller city it is
      // trailing weather furniture ("Grand Haven rain,
      // Michigan" states Grand Haven, Michigan), and
      // regionFollows is set only by an actual stated
      // region/country segment, never a furniture one
      // ("Grand Haven rain, tomorrow" states Grand
      // Haven).
      !(
        i <= 1 &&
        PLACE_TERMINATORS.has(furnitureBase(w)) &&
        (remainderIsRegionLabel(words.slice(i + 1)) ||
          (regionFollows &&
            i === words.length - 1 &&
            REGION_CARRIED_NAME_WORDS.has(furnitureBase(w)))) &&
        !remainderIsRegionLabel(words.slice(0, i).slice(-2)) &&
        !remainderIsRegionLabel(words.slice(0, i).slice(-1))
      ) &&
      (PLACE_TERMINATORS.has(furnitureBase(w)) ||
        // Clock furniture terminates too (R42): "Spring Lake
        // Michigan at five" / "at 5pm" state Spring Lake.
        (/^(?:at|around)$/i.test(w) &&
          /^(?:\d{1,2}(?::\d{2})?(?:am|pm)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/i.test(
            words[i + 1] ?? "",
          )) ||
        // R80 purpose/locality phrases terminate the
        // capture at the shared splitter, so every door
        // reads the stated place ("weather in Grand
        // Haven for a run", "Spring Lake Michigan for
        // work", "Grand Haven near the lake" / "by the
        // lake" / "near Lake Michigan"). "for"/"near"
        // before an exact region label is the stated
        // region's preposition and never cuts ("Grand
        // Haven for Michigan"); "by" cuts only before
        // determiner furniture, so a genuine by-name
        // keeps its words ("Stoke by Nayland").
        ((/^(?:for|near)$/i.test(w) &&
          !isCodeFormPlaceCode(w) &&
          !remainderIsRegionLabel(words.slice(i + 1))) ||
          // R82: by-the-sea/ocean is a name form, never
          // determiner locality furniture, any casing
          // and with its region stated ("carmel by the
          // sea california" keeps its name); by-the-lake
          // still terminates.
          (/^by$/i.test(w) &&
            /^(?:a|an|the)$/i.test(words[i + 1] ?? "") &&
            /^[a-z]/.test(words[i + 2] ?? "") &&
            !/^(?:sea|ocean)$/i.test(words[i + 2] ?? ""))) ||
        // R77 trailing dates terminate the same way:
        // "on" before a month/holiday/ISO date and a
        // month before its day number are furniture
        // ("Grand Haven on July 4", "London on
        // Christmas"); "Stratford on Avon" and "Cape
        // May" keep their name words.
        (/^on$/i.test(w) &&
          (MONTH_NAMES.has((words[i + 1] ?? "").toLowerCase()) ||
            // R88: the full holiday class terminates at
            // "on", multiword forms included ("London
            // on Valentine's Day" / "on Independence
            // Day" / "on New Year's Eve" state London,
            // never "London on Valentine's").
            startsWithHoliday(words.slice(i + 1)) ||
            /^\d{4}-\d{2}-\d{2}$/.test(words[i + 1] ?? "") ||
            // R84: "on the 4th of July" / "on the
            // weekend" / "on the holiday" / "on the
            // 4th" terminate at "on", whole phrase.
            (/^the$/i.test(words[i + 1] ?? "") &&
              (/^(?:weekend|week|holiday)$/i.test(words[i + 2] ?? "") ||
                /^\d{1,2}(?:st|nd|rd|th)$/i.test(words[i + 2] ?? "") ||
                startsWithHoliday(words.slice(i + 2)))))) ||
        (MONTH_NAMES.has(w.toLowerCase()) &&
          /^\d{1,2}(?:st|nd|rd|th)?$/i.test(words[i + 1] ?? ""))),
  );
  if (cut > 0) words = words.slice(0, cut);
  // Stranded furniture after the terminator cut pops (R42):
  // "Spring Lake Michigan in the morning" cuts at morning,
  // then "in the" pops; "… at noon" cuts at noon, "at"
  // pops. A trailing "area" pops only when a stated region
  // precedes it ("Grand Haven Michigan area"), never from
  // a genuine name ("Bay Area California").
  for (;;) {
    if (words.length < 2) break;
    // R87: only the discourse pair "as well" pops;
    // a name-final "well" keeps its name ("Jacobs
    // Well, Queensland" is never amputated to Jacobs).
    if (
      furnitureBase(words[words.length - 1]) === "well" &&
      furnitureBase(words[words.length - 2]) === "as"
    ) {
      words.pop();
      words.pop();
      continue;
    }
    const last = furnitureBase(words[words.length - 1]);
    if (
      PLACE_TRAILING_FILLER.has(last) ||
      // Code form is never stranded furniture (R29/R35):
      // "Columbus IN" keeps Indiana, "Portland OR" keeps
      // Oregon; only lowercase prepositions pop.
      (/^(?:in|for|at|near|around|over|on|during|the|a|an)$/.test(last) &&
        !isCodeFormPlaceCode(words[words.length - 1]) &&
        // Residue after a lone label is not a place:
        // "Michigan in the morning" never reduces to
        // Michigan (R37 preserved control).
        !(
          words.length === 2 &&
          (knownRegionPhrase(words[0]) !== null ||
            countryNameFor(words[0]) !== null)
        ))
    ) {
      words.pop();
      continue;
    }
    if (
      last === "area" &&
      words.length >= 3 &&
      (knownRegionPhrase(words[words.length - 2]) !== null ||
        knownRegionPhrase(words.slice(-3, -1).join(" ")) !== null)
    ) {
      words.pop();
      continue;
    }
    break;
  }
  // An initialism code reads like its code form (R25):
  // "Washington D.C." splits as Washington, District of
  // Columbia, exactly as "Washington DC" does. Only a
  // trailing pair forming a known region code merges.
  if (words.length >= 3) {
    const pair = words.slice(-2);
    const combined = pair.join("").toUpperCase();
    if (
      pair.every((w) => w.length === 1) &&
      words[words.length - 3].length > 2 &&
      isKnownRegionCode(combined.toLowerCase())
    ) {
      words.splice(-2, 2, combined);
    }
  }
  return words;
}

/**
 * Name words that read only carrying a stated region/
 * country (R49, extending the season-led reading): weather
 * words and seasons heading or forming a genuine name
 * ("Hurricane Utah", "Storm Lake Iowa", "Speed Indiana",
 * "Spring Texas"). Without a region they are topic words
 * stating no place (closed limit L5).
 */
const REGION_CARRIED_NAME_WORDS = new Set([
  "hurricane", "tornado", "storm", "thunderstorm",
  "lightning", "rainy", "snowy", "windy", "rain", "snow",
  "wind", "level", "speed", "chance",
  "spring", "summer", "fall", "autumn", "winter",
]);

function isPlaceWords(words: string[], regionStated = false): boolean {
  if (words.length === 0 || words.length > 5) return false;
  // A bare number is not a city (a 5-digit ZIP is handled before
  // this; "123" alone must not parse as a place).
  if (!words.some((w) => /\p{L}/u.test(w))) return false;
  // Code form wins (R29): lone "ME"/"OK" is Maine/Oklahoma,
  // never the non-city words "me"/"ok" they lowercase to.
  if (
    NON_PLACE_STARTERS.has(words[0].toLowerCase()) &&
    !isCodeFormPlaceCode(words[0]) &&
    // R49: a weather-word name carrying its region reads
    // ("Storm Lake Iowa", "Level Plains Alabama").
    !(
      regionStated &&
      REGION_CARRIED_NAME_WORDS.has(words[0].toLowerCase())
    ) &&
    // R45: a determiner-led genuine name carrying more
    // name words reads ("The Dalles", "The Hague", "The
    // Bronx"); determiner furniture does not ("the city",
    // "the morning", "the area" — generic second word).
    !(
      words[0].toLowerCase() === "the" &&
      words.length === 2 &&
      !/^(?:city|town|village|borough|area|morning|afternoon|evening|night|weather|forecast|temperature|day|week|weekend)$/i.test(
        words[1],
      )
    )
  ) {
    return false;
  }
  // A lone non-city word is not a place; a multi-word name whose
  // words are all non-city words is not either. A season word may
  // START a multi-word city name ("Spring Lake").
  if (
    words.every(
      (w) =>
        NON_CITY_WORDS.has(furnitureBase(w)) && !isCodeFormPlaceCode(w),
    ) &&
    // R49: a lone weather/season word carrying its region
    // is the name ("Hurricane Utah", "Spring Texas").
    !(
      regionStated &&
      words.every((w) =>
        REGION_CARRIED_NAME_WORDS.has(furnitureBase(w)),
      )
    )
  ) {
    return false;
  }
  return true;
}

const ZIP_TOKEN = /^\d{5}(?:-\d{4})?$/;

/**
 * Is this segment phrase a stated country? A known country name
 * always is; a known code is, unless it also reads as a US state
 * and no region segment precedes it (R8 precedence: "Toronto,
 * CA" is California and fails honestly; "Toronto, ON, CA" is
 * Canada). An unknown 2-letter code that is no region code
 * anywhere reads as a country code — uppercase anywhere, or
 * any case in an explicit comma code slot (R13: "Vienna, at"
 * is Austria; a trailing comma-free word is not a code slot).
 */
function segmentCountry(
  phrase: string,
  regionPrecedes: boolean,
  codeSlot = false,
): string | null {
  const lower = phrase.trim().toLowerCase();
  // R50: a sub-country name in a segment slot is the
  // region, never country context alone ("Newport,
  // Wales" keeps Wales; the comma logic reads it as the
  // region slot and infers GB).
  if (SUBCOUNTRY_REGIONS[lower]) return null;
  const known = COUNTRIES[lower];
  if (known) {
    // Code form (R13): a short country code reads only
    // uppercase or in its comma slot — lowercase "it" is
    // the pronoun, never Italy ("Will it rain" must not
    // parse as Will, Italy).
    if (
      lower.length <= 3 &&
      !codeSlot &&
      phrase.trim() !== phrase.trim().toUpperCase()
    ) {
      return null;
    }
    if (!regionPrecedes && US_STATES[lower]) return null;
    // A known province/state code in the region slot reads as
    // the region, not a colliding country code ("Charlottetown,
    // PE" is Prince Edward Island, not Peru).
    if (
      !regionPrecedes &&
      lower.length <= 3 &&
      (CA_REGIONS[lower] || AU_REGIONS[lower])
    ) {
      return null;
    }
    return known.code;
  }
  const trimmed = phrase.trim();
  if (
    (codeSlot ? /^[A-Za-z]{2}$/ : /^[A-Z]{2}$/).test(trimmed) &&
    !US_STATES[lower] &&
    !CA_REGIONS[lower] &&
    !AU_REGIONS[lower]
  ) {
    return trimmed.toUpperCase();
  }
  return null;
}

/**
 * R68: a region slot stating region and country in one
 * comma segment ("IN US", "ON CA", "British Columbia
 * Canada", "England UK", "Indiana United States") splits
 * into its region words and country words, reading
 * exactly as the two-comma form. The head must be a known
 * region inside the tail's country — a colliding code
 * reads inside its stated country ("ON CA" is Ontario,
 * Canada, never California), and a head that is no region
 * there ("Paris France" as a segment) never splits.
 */
function regionCountrySegment(
  words: string[],
): { regionWords: string[]; countryWords: string[] } | null {
  if (words.length < 2 || words.length > 7) return null;
  for (let tailLen = Math.min(4, words.length - 1); tailLen >= 1; tailLen--) {
    const head = words.slice(0, words.length - tailLen);
    const tail = words.slice(words.length - tailLen);
    if (head.length > 3) continue;
    const country = segmentCountry(tail.join(" "), true, true);
    if (!country) continue;
    if (knownRegionPhrase(head.join(" "), country) !== null) {
      return { regionWords: head, countryWords: tail };
    }
  }
  return null;
}

/**
 * Split a captured place phrase into city + optional stated
 * region + optional country: "Spring Lake Michigan", "Spring
 * Lake, MI", "Windsor, Ontario", "Perth, WA, AU", "32501,
 * Florida", "Florida 32501", "Tromsø". Returns null when the
 * phrase is not a place ("the morning", "spring" alone).
 * `countryContext` carries a country stated elsewhere in the
 * answer so region reading stays country-aware (R8).
 */
/**
 * A trailing furniture comma segment in raw form (R53/R56/
 * R60/R62): polite suffixes short and long, chance forms
 * with or without their percent sign, looking-like. Read
 * raw, before tokenizing, because the terminator cut
 * inside tokenizeSegment would strand the percent number
 * ("50% chance of rain" → "50") and the stranded number
 * then read as a region slot.
 */
const FURNITURE_SEGMENT =
  /^(?:please|thanks(?:\s+(?:a lot|so much|very much))?|thank you(?:\s+(?:very much|so much))?|anyway|though|as well|also|too|actually|(?:\d+\s*%\s*|\d+\s+(?:percent\s+)?|percent\s+)?(?:chance|likelihood|probability|risk)(?:\s+of(?:\s+(?:rain|snow|storms?|thunderstorms?))?)?|(?:\d+\s*%\s*)?(?:rain|snow)\s+chance|looking like|supposed to be like)$/i;

/**
 * The region/country label words a raw comma segment
 * states, or null (R57/R63). Forecast, weather, and
 * polite furniture around the label belongs to the
 * sentence, never to the slot reading: "North Carolina
 * tomorrow", "Colorado please", "tomorrow North
 * Carolina", and "NC tomorrow" all state their slot, so
 * the city segment before them keeps its furniture name
 * word ("Sea Level, North Carolina tomorrow" states
 * Sea Level, never Sea). A furniture segment alone
 * ("tomorrow", "please", "chance of rain") states no
 * slot and never makes a trailing weather word a name
 * word.
 */
function regionSlotWords(segment: string): string[] | null {
  if (FURNITURE_SEGMENT.test(segment.trim())) return null;
  // R68: region-plus-country in one segment states its
  // slot whole, before any sentence-word strip can eat
  // the code ("IN US" is Indiana, US — never the
  // preposition plus country; "ON CA" is Ontario,
  // Canada). Forecast/polite furniture after the pair
  // belongs to the sentence (R63).
  const rawWords = segment
    .trim()
    .split(/\s+/)
    .map(cleanToken)
    .filter(Boolean);
  while (rawWords.length > 2) {
    // R91: the discourse pair pops whole before the
    // region-plus-country reading, exactly as in
    // tokenizeSegment ("IN US as well" is Indiana,
    // US — the pair never strands the code to be
    // read as the preposition it spells).
    if (
      furnitureBase(rawWords[rawWords.length - 1]) === "well" &&
      furnitureBase(rawWords[rawWords.length - 2]) === "as"
    ) {
      rawWords.pop();
      rawWords.pop();
      continue;
    }
    const last = furnitureBase(rawWords[rawWords.length - 1]);
    if (PLACE_TERMINATORS.has(last) || PLACE_TRAILING_FILLER.has(last)) {
      rawWords.pop();
      continue;
    }
    break;
  }
  if (regionCountrySegment(rawWords) !== null) return rawWords;
  const cleaned = stripTrailingPlaceFurniture(
    stripLeadingSentenceWords(
      stripTrailingPlaceFurniture(segment.trim()),
    ),
  );
  const words = cleaned.split(/\s+/).map(cleanToken).filter(Boolean);
  while (words.length > 1) {
    const last = furnitureBase(words[words.length - 1]);
    if (
      PLACE_TERMINATORS.has(last) ||
      PLACE_TRAILING_FILLER.has(last)
    ) {
      words.pop();
      continue;
    }
    break;
  }
  // Forecast furniture leading the label strips whole
  // ("tomorrow morning North Carolina", "next week
  // North Carolina"): the shortest furniture prefix
  // leaving a stated label is sentence furniture.
  for (let i = 1; i < words.length; i++) {
    const prefix = words.slice(0, i);
    const rest = words.slice(i);
    if (
      prefix.every((w) => {
        const base = furnitureBase(w);
        return (
          PLACE_TERMINATORS.has(base) ||
          SENTENCE_WORDS.has(base) ||
          FORECAST_WORDS.has(base)
        );
      }) &&
      (remainderIsRegionLabel(rest) ||
        (rest.length === 1 &&
          isKnownPlaceCode(rest[0].toLowerCase())))
    ) {
      words.splice(0, i);
      break;
    }
  }
  if (words.length === 0 || words.length > 3) return null;
  if (words.every((w) => PLACE_TERMINATORS.has(w.toLowerCase()))) {
    return null;
  }
  if (remainderIsRegionLabel(words)) return words;
  return words.length === 1 &&
    isKnownPlaceCode(words[0].toLowerCase())
    ? words
    : null;
}

function segmentStatesRegionSlot(segment: string): boolean {
  return regionSlotWords(segment) !== null;
}

export function splitPlacePhrase(
  raw: string,
  countryContext?: string | null,
): ExplicitPlace | null {
  const rawSegments = raw.split(",");
  // R60/R62: trailing furniture segments strip raw, in
  // the shared splitter, so every door reads the stated
  // place ("Spring Lake, Michigan, 50% chance of rain"
  // states Michigan; "Grand Haven, MI, thank you very
  // much" states Grand Haven, Michigan).
  while (
    rawSegments.length >= 2 &&
    FURNITURE_SEGMENT.test(
      rawSegments[rawSegments.length - 1].trim(),
    )
  ) {
    rawSegments.pop();
  }
  const segments = rawSegments
    .map((segment, i) => {
      // R53/R57/R63: an actual stated region/country
      // segment after the city segment makes a trailing
      // furniture name word a name word, exactly as the
      // comma-free form reads; a furniture segment never
      // does. A later segment that states its slot
      // through forecast/weather/polite furniture reads
      // as the label alone, so the furniture never
      // enters the region value either.
      const slotWords = i > 0 ? regionSlotWords(segment) : null;
      return tokenizeSegment(
        slotWords ? slotWords.join(" ") : segment,
        rawSegments
          .slice(i + 1)
          .some((later) => segmentStatesRegionSlot(later)),
      );
    })
    .filter((words) => words.length > 0)
    // A segment that is only forecast-time words ("New York,
    // this week") is time context, not a region slot.
    .filter(
      (words, i) =>
        i === 0 ||
        !words.every((w) => PLACE_TERMINATORS.has(w.toLowerCase())),
    );
  // R53/R56: a trailing furniture comma segment is never
  // the region slot — polite suffixes ("Grand Haven, MI,
  // please", stacked ", please, thanks") and chance forms
  // ("Spring Lake, Michigan, chance of rain") strip in
  // the shared splitter, so every door reads the stated
  // place the bare and time doors read (R27 parity).
  while (segments.length >= 2) {
    const tail = segments[segments.length - 1]
      .join(" ")
      .toLowerCase();
    if (
      /^(?:please|thanks(?:\s+(?:a lot|so much|very much))?|thank(?: you(?:\s+(?:very much|so much))?)?)$/.test(tail) ||
      /^(?:\d+\s+)?(?:percent\s+)?(?:chance|likelihood|probability|risk)(?:\s+of(?:\s+(?:rain|snow|storms?|thunderstorms?))?)?$/.test(
        tail,
      ) ||
      /^(?:\d+\s+)?(?:rain|snow)\s+chance$/.test(tail) ||
      /^(?:looking like|supposed to be like)$/.test(tail)
    ) {
      segments.pop();
      continue;
    }
    break;
  }
  if (segments.length === 0) return null;

  // R68: a trailing segment stating region and country
  // together ("Columbus, IN US", "Toronto, ON CA",
  // "London, England UK") expands into the two slots
  // the two-comma form states, so the code is the
  // region constraint — never dropped, never glued to
  // the country into a corrupt region value.
  if (segments.length >= 2) {
    const expanded = regionCountrySegment(
      segments[segments.length - 1],
    );
    if (expanded) {
      segments.splice(
        segments.length - 1,
        1,
        expanded.regionWords,
        expanded.countryWords,
      );
    }
  }

  // A stated ZIP is the place identity; everything else stated
  // beside it is the region/country cross-check (R10, either
  // order: "32501, Florida", "Florida 32501", "49456 Spring Lake
  // Michigan").
  const zipAt = segments.findIndex((words) =>
    words.some((w) => ZIP_TOKEN.test(w)),
  );
  if (zipAt >= 0) {
    const zip = segments[zipAt].find((w) => ZIP_TOKEN.test(w))!.slice(0, 5);
    const restSegments = segments
      .map((words) => words.filter((w) => !ZIP_TOKEN.test(w)))
      .filter((words) => words.length > 0);
    if (restSegments.length === 0) {
      return makePlace(zip, null, normalizeCountry(countryContext));
    }
    const rest = splitPlacePhrase(
      restSegments.map((words) => words.join(" ")).join(", "),
      countryContext,
    );
    if (!rest) return makePlace(zip, null, normalizeCountry(countryContext));
    const regionOnly = knownRegionPhrase(rest.city, rest.country);
    return makePlace(
      zip,
      rest.region ?? regionOnly?.region ?? null,
      rest.country ?? regionOnly?.country ?? normalizeCountry(countryContext),
    );
  }

  let country = normalizeCountry(countryContext);

  // Comma form: [city] [, region] [, country] (R9). The last
  // segment is country context when it reads as one; the next
  // segment in is the region slot, whatever country it belongs
  // to — carried as stated, never swallowed into the city.
  if (segments.length >= 2) {
    const lastPhrase = segments[segments.length - 1].join(" ");
    const statedCountry = segmentCountry(
      lastPhrase,
      segments.length >= 3,
      true,
    );
    if (statedCountry) {
      country = statedCountry;
      segments.pop();
    }
  }
  if (segments.length >= 2) {
    const regionWords = segments[segments.length - 1];
    // Three or more segments after the country slot: first is
    // the city, last is the region, anything between is a finer
    // locality ("Spring Lake, Ottawa County, Michigan") — not
    // part of the city name the geocoder is asked for.
    const cityWords =
      segments.length >= 3 ? segments[0] : segments.slice(0, -1).flat();
    if (regionWords.length > 4 || !isPlaceWords(cityWords, true)) return null;
    // R60: a bare number is never a region slot ("Grand
    // Haven, 50" states no region; a stated ZIP is read
    // above as the place identity, never here).
    if (regionWords.every((w) => /^\d+$/.test(w))) return null;
    // Code form wins in the region slot too (R29):
    // "Portland, ME" and "Tulsa, OK" state their region;
    // the slot is an explicit code slot, so a lowercase
    // known code reads as a code there as well (R25).
    const regionIsCode =
      regionWords.length === 1 &&
      isKnownPlaceCode(regionWords[0].toLowerCase());
    if (
      !regionIsCode &&
      (NON_PLACE_STARTERS.has(regionWords[0].toLowerCase()) ||
        regionWords.every((w) => NON_CITY_WORDS.has(w.toLowerCase())))
    ) {
      return null;
    }
    const regionPhrase = regionWords.join(" ");
    const region = normalizeRegion(regionPhrase, country);
    if (!country) country = regionPhraseCountry(regionPhrase.toLowerCase());
    return makePlace(cityWords.join(" "), region, country);
  }

  const words = segments[0];
  if (words.length > 7) return null;
  const split = splitSingleSegment(words, country);
  if (!split) return null;
  return makePlace(split.cityWords.join(" "), split.region, split.country);
}

/** The recognized trailing label a city-first reading placed. */
interface TrailingLabel {
  kind: "country" | "region";
  /** The words as stated ("WA", "Ontario", "Canada"). */
  phrase: string;
  /** Country code, or normalized region value. */
  value: string;
  /** Country the region belongs to, when known. */
  country: string | null;
}

/**
 * Single segment, city-first: trailing country, then trailing
 * region, longest phrase first. A short code reads as a region
 * code only when written as one (uppercase) — "in" / "or" /
 * "on" as ordinary words must not become Indiana / Oregon /
 * Ontario. The comma slot is the other place a lowercase code
 * reads as a code ("Spring Lake, mi"). Reports the outermost
 * trailing label placed, for the R16 accounting check.
 */
function splitSingleSegment(
  wordsIn: string[],
  countryIn: string | null,
): {
  cityWords: string[];
  region: string | null;
  country: string | null;
  trailing: TrailingLabel | null;
} | null {
  const words = [...wordsIn];
  let country = countryIn;
  let trailing: TrailingLabel | null = null;

  if (words.length >= 2) {
    for (const len of [2, 1]) {
      if (words.length <= len) continue;
      const phrase = words.slice(-len).join(" ");
      const before = words[words.length - len - 1];
      const regionPrecedes =
        before !== undefined &&
        knownRegionPhrase(before) !== null &&
        before === before.toUpperCase();
      const stated = segmentCountry(phrase, regionPrecedes);
      // A trailing country NAME ("Paris France") or code ("Perth
      // WA AU") splits; a lone lowercase word that merely matches
      // a country name in a longer city name does not get to
      // amputate it unless a place remains — isPlaceWords below
      // is the guard, and the geocoder match is the proof. With
      // a country already stated as context, only that same
      // country splits off the end ("Windsor Canada" under CA):
      // the word is country context repeated, never city name,
      // and a different trailing country never overrides the
      // stated context.
      // R45: a multiword region name wins over country
      // amputation — "Las Cruces New Mexico" is New
      // Mexico, never city "Las Cruces New" in Mexico.
      const regionNameWins =
        len === 1 &&
        words.length >= 3 &&
        knownRegionPhrase(
          `${words[words.length - 2]} ${phrase}`,
          country,
        ) !== null;
      if (
        stated &&
        !regionNameWins &&
        (!country || stated === country) &&
        isPlaceWords(words.slice(0, -len), true)
      ) {
        country = stated;
        trailing = { kind: "country", phrase, value: stated, country: stated };
        words.splice(-len);
        break;
      }
    }
  }

  let region: string | null = null;
  let cityWords = words;
  for (const len of [3, 2, 1]) {
    if (words.length <= len) continue;
    const phraseWords = words.slice(-len);
    const phrase = phraseWords.join(" ");
    const lower = phrase.toLowerCase();
    const isCode = len === 1 && phrase.length <= 3;
    if (
      isCode &&
      phrase !== phrase.toUpperCase() &&
      // Full short names ("Yukon" is 5; no region name is ≤3
      // letters) — every ≤3-letter table hit is a code.
      (US_STATES[lower] || CA_REGIONS[lower] || AU_REGIONS[lower])
    ) {
      continue;
    }
    const known = knownRegionPhrase(phrase, country);
    if (!known) continue;
    // With a stated non-US country, only that country's regions
    // split off; knownRegionPhrase already enforces the table.
    region = known.region;
    if (!country) country = known.country;
    if (!trailing) {
      trailing = {
        kind: "region",
        phrase,
        value: known.region,
        country: known.country,
      };
    }
    cityWords = words.slice(0, -len);
    break;
  }

  // A weather/season word carrying its region is a
  // genuine name ("Hurricane Utah", "Spring Texas");
  // without the region it states no place (R49/L5).
  if (!isPlaceWords(cityWords, region !== null || country !== null)) {
    return null;
  }
  return { cityWords, region, country, trailing };
}

/** A leading region/country label candidate for stripping. */
export interface LeadingLabel {
  kind: "country" | "region";
  /** The words as stated ("Malta", "FT", "Western Australia"). */
  phrase: string;
  /** Country code, or normalized region value. */
  value: string;
  /** Country the region belongs to / governs, when known. */
  country: string | null;
}

/**
 * R16 accounting: does stripping this leading label earn its
 * place against the city-first reading of the whole phrase?
 * When the city-first reading places no recognized trailing
 * region/country (or fails outright), the strip is the only
 * accounting and earns its place. When it does place one,
 * every word is already accounted, and the leading label
 * strips only when consistent with the trailing label:
 * duplicates it, governs it (country over its own region),
 * or is governed by it (region under its country). An
 * inconsistent leading word belongs to the city name.
 */
export function leadingStripEarnsPlace(
  words: string[],
  label: LeadingLabel,
  countryContext?: string | null,
): boolean {
  const reading = splitSingleSegment(
    tokenizeSegment(words.join(" ")),
    normalizeCountry(countryContext),
  );
  if (!reading || !reading.trailing) return true;
  const trailing = reading.trailing;
  if (label.kind === "country" && trailing.kind === "country") {
    return label.value === trailing.value;
  }
  if (label.kind === "country") {
    // Governs only its own regions: Australia over WA,
    // Canada over Ontario — never Malta over Missouri, and
    // never an unknown code ("FT") over Texas.
    return knownRegionPhrase(trailing.phrase, label.value) !== null;
  }
  if (trailing.kind === "country") {
    // Governed only by its own country: Ontario under
    // Canada, Michigan under US — never Texas under Canada.
    return knownRegionPhrase(label.phrase, trailing.value) !== null;
  }
  if (label.value === trailing.value) return true;
  // The same region repeated in another form: "Western
  // Australia Perth WA" — the trailing code expands inside
  // the leading region's country to the leading region.
  if (
    label.country &&
    regionMatchesAdmin1(trailing.phrase, label.value, label.country)
  ) {
    return true;
  }
  if (
    trailing.country &&
    regionMatchesAdmin1(label.phrase, trailing.value, trailing.country)
  ) {
    return true;
  }
  return false;
}

/** State-name lookup for leading-strip parsing in tool-executor. */
export function stateNameFor(raw: string): string | null {
  return US_STATES[raw.trim().toLowerCase()] ?? null;
}
