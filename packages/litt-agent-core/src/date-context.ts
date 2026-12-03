/**
 * date-context — the ONE authoritative "what day is it" answer.
 *
 * Small local models routinely invent the current date (their training
 * cutoff is not today) and then resolve "tomorrow" against the invented
 * date — producing confidently wrong answers. Every model-facing prompt
 * in LiTT embeds `buildDateContext()` so the runtime, not the model,
 * owns the calendar.
 *
 * Determinism rules:
 *   - All calendar math runs on plain {year, month, day} triples via
 *     Date.UTC — never on local Date arithmetic, which drifts across
 *     DST transitions and timezones.
 *   - "Tomorrow"/"next Friday"/"in 3 days" resolve against the wall
 *     clock IN THE REQUESTED ZONE (default: the runtime's local zone),
 *     so the same query gives the same answer for every caller in that
 *     zone regardless of where the process happens to run.
 *   - Weekday names come from Date.UTC/Intl — never hardcoded.
 *
 * No platform dependencies: Intl + Date only. Node >= 22, browsers, and
 * Android/Termux all provide full ICU via Intl.
 */

export interface ZonedDateParts {
  /** Four-digit year in the target zone. */
  year: number;
  /** 1-12 month in the target zone. */
  month: number;
  /** 1-31 day of month in the target zone. */
  day: number;
  /** 0-6 weekday (0 = Sunday) in the target zone. */
  weekday: number;
  /** HH:mm 24-hour wall time in the target zone. */
  hhmm: string;
  /** Short tz name (e.g. "EST") or the IANA name when unknown. */
  timeZoneName: string;
  /** UTC offset in minutes for this instant (e.g. -300 for EST). */
  offsetMinutes: number;
}

const WEEKDAY_NAMES = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
] as const;
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

function resolvedTimeZone(timeZone?: string | null): string {
  const tz = (timeZone ?? "").trim();
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch {
      // Unknown zone — fall through to the runtime local zone rather
      // than throwing inside prompt construction.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Wall-clock parts of `now` in `timeZone`. */
export function zonedDateParts(now: Date, timeZone?: string | null): ZonedDateParts {
  const tz = resolvedTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).formatToParts(now);

  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  // Intl can emit hour "24" for midnight in some ICU versions — normalize.
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));

  // UTC offset for THIS instant: the zoned wall clock read as if it
  // were UTC, minus the actual instant (minute precision).
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const offsetMinutes = Math.round((wallAsUtc - Math.floor(now.getTime() / 60000) * 60000) / 60000);

  return {
    year,
    month,
    day,
    // Weekday of a calendar date is timezone-free — derive it from the
    // UTC-anchored triple, never from Intl's locale-dependent names.
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    timeZoneName: get("timeZoneName") || tz,
    offsetMinutes,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** ISO calendar date (yyyy-mm-dd) for a {y,m,d} triple — UTC-anchored, tz-free. */
export function isoDateOf(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Add `days` to a calendar date. Pure {y,m,d} math — DST-proof. */
export function addDaysToDate(
  year: number, month: number, day: number, days: number,
): { year: number; month: number; day: number; weekday: number } {
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
    weekday: utc.getUTCDay(),
  };
}

export interface ResolvedRelativeDate {
  /** yyyy-mm-dd in the target zone. */
  isoDate: string;
  /** Full weekday name, e.g. "Saturday". */
  weekday: string;
  /** "Saturday, December 6, 2026". */
  label: string;
  /** Day offset from `now`'s date (0 = same day, may be negative). */
  dayOffset: number;
}

interface CalendarDay {
  year: number;
  month: number;
  day: number;
  weekday: number;
}

function toResolved(d: CalendarDay, dayOffset: number): ResolvedRelativeDate {
  return {
    isoDate: isoDateOf(d.year, d.month, d.day),
    weekday: WEEKDAY_NAMES[d.weekday],
    label: `${WEEKDAY_NAMES[d.weekday]}, ${MONTH_NAMES[d.month - 1]} ${d.day}, ${d.year}`,
    dayOffset,
  };
}

function dayOffsetFromToday(d: CalendarDay, today: { year: number; month: number; day: number }): number {
  return Math.round(
    (Date.UTC(d.year, d.month - 1, d.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86400000,
  );
}

const WEEKDAY_LOOKUP: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

/** Canonical weekday name → index, tolerating common abbreviations. */
function weekdayIndex(name: string): number | null {
  const n = name.toLowerCase();
  if (n.startsWith("sun")) return WEEKDAY_LOOKUP.sunday;
  if (n.startsWith("mon")) return WEEKDAY_LOOKUP.monday;
  if (n.startsWith("tue")) return WEEKDAY_LOOKUP.tuesday;
  if (n.startsWith("wed")) return WEEKDAY_LOOKUP.wednesday;
  if (n.startsWith("thu")) return WEEKDAY_LOOKUP.thursday;
  if (n.startsWith("fri")) return WEEKDAY_LOOKUP.friday;
  if (n.startsWith("sat")) return WEEKDAY_LOOKUP.saturday;
  return null;
}

const WEEKDAY_WORD =
  "(?:sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)";

/**
 * Resolve a relative-day phrase to a concrete calendar date.
 *
 * Supported phrases (case-insensitive):
 *   today, tonight, tomorrow, day after tomorrow, yesterday,
 *   "next <weekday>", "this <weekday>", "on <weekday>", bare "<weekday>",
 *   "in N days", "N days from now", "next week".
 *
 * Weekday semantics: a bare or "next" weekday means the NEXT occurrence
 * strictly after today — asking for "Friday" weather on a Friday means
 * next Friday, since today's forecast is covered by "today". "this
 * <weekday>" allows today when the weekday matches.
 *
 * Returns null for anything unrecognized — callers must treat null as
 * "no date constraint", never as a guess.
 */
export function resolveRelativeDate(
  phrase: string,
  now: Date = new Date(),
  timeZone?: string | null,
): ResolvedRelativeDate | null {
  const p = phrase.trim().toLowerCase().replace(/\s+/g, " ");
  if (!p) return null;

  const parts = zonedDateParts(now, timeZone);
  const today = { year: parts.year, month: parts.month, day: parts.day };

  let m: RegExpMatchArray | null;

  if (/^day after tomorrow$/.test(p)) {
    const d = addDaysToDate(today.year, today.month, today.day, 2);
    return toResolved(d, dayOffsetFromToday(d, today));
  }
  if (/^(?:tomorrow(?:\s+(?:night|evening))?|tmrw)$/.test(p)) {
    const d = addDaysToDate(today.year, today.month, today.day, 1);
    return toResolved(d, dayOffsetFromToday(d, today));
  }
  if (/^(?:today|tonight|this (?:morning|afternoon|evening|weekend))$/.test(p)) {
    return toResolved(addDaysToDate(today.year, today.month, today.day, 0), 0);
  }
  if (/^yesterday$/.test(p)) {
    const d = addDaysToDate(today.year, today.month, today.day, -1);
    return toResolved(d, dayOffsetFromToday(d, today));
  }
  if ((m = p.match(/^(?:in|after)\s+(\d{1,2})\s+days?(?:\s+(?:from now|later))?$/))) {
    const n = Number(m[1]);
    if (n > 366) return null;
    const d = addDaysToDate(today.year, today.month, today.day, n);
    return toResolved(d, dayOffsetFromToday(d, today));
  }
  if (/^\d{1,2}\s+days?\s+(?:from now|later)$/.test(p)) {
    const n = Number(p.match(/^(\d{1,2})/)![1]);
    if (n > 366) return null;
    const d = addDaysToDate(today.year, today.month, today.day, n);
    return toResolved(d, dayOffsetFromToday(d, today));
  }
  if (/^next week$/.test(p)) {
    // "Next week" = 7 days out — a deterministic anchor, not a guess.
    const d = addDaysToDate(today.year, today.month, today.day, 7);
    return toResolved(d, 7);
  }

  const weekdayMatch = p.match(new RegExp(`^(?:(next|this)\\s+|on\\s+)?(${WEEKDAY_WORD})$`));
  if (weekdayMatch) {
    const qualifier = weekdayMatch[1];
    const target = weekdayIndex(weekdayMatch[2]);
    if (target === null) return null;
    let delta = (target - parts.weekday + 7) % 7;
    if (qualifier === "this") {
      // "this Friday" may be today.
    } else if (delta === 0) {
      delta = 7;
    }
    const d = addDaysToDate(today.year, today.month, today.day, delta);
    return toResolved(d, dayOffsetFromToday(d, today));
  }

  return null;
}

/**
 * The authoritative date/time block embedded in every model-facing
 * system prompt. Compact (~6 lines) — it rides in EVERY request, so it
 * earns its tokens by being exact, not verbose.
 */
export function buildDateContext(now: Date = new Date(), timeZone?: string | null): string {
  const tz = resolvedTimeZone(timeZone);
  const p = zonedDateParts(now, tz);
  const today = addDaysToDate(p.year, p.month, p.day, 0);
  const tomorrow = addDaysToDate(p.year, p.month, p.day, 1);
  const yesterday = addDaysToDate(p.year, p.month, p.day, -1);

  const sign = p.offsetMinutes < 0 ? "−" : "+";
  const abs = Math.abs(p.offsetMinutes);
  const offset =
    p.offsetMinutes === 0
      ? "UTC+00:00"
      : `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;

  const longDate = `${WEEKDAY_NAMES[p.weekday]}, ${MONTH_NAMES[p.month - 1]} ${p.day}, ${p.year}`;

  return [
    "Current date and time (authoritative — the runtime clock owns the calendar; never guess or invent dates):",
    `- It is ${longDate} at ${p.hhmm} ${p.timeZoneName} (${offset}) in ${tz}.`,
    `- Today: ${isoDateOf(today.year, today.month, today.day)} (${WEEKDAY_NAMES[today.weekday]})`,
    `- Tomorrow: ${isoDateOf(tomorrow.year, tomorrow.month, tomorrow.day)} (${WEEKDAY_NAMES[tomorrow.weekday]})`,
    `- Yesterday: ${isoDateOf(yesterday.year, yesterday.month, yesterday.day)} (${WEEKDAY_NAMES[yesterday.weekday]})`,
    '- Resolve relative dates ("today", "tomorrow", weekday names, "in N days") against these anchors — never against memory.',
    "- Tool results are factual evidence: quote their numbers, dates, and statuses verbatim. Never alter or invent tool-returned facts.",
  ].join("\n");
}

/**
 * Extract a relative-day constraint from free text — the first
 * recognizable phrase wins. Used by lanes that render day-scoped data
 * (e.g. weather "forecast for tomorrow"). Bare weekday names resolve to
 * the NEXT occurrence; a weather query naming a weekday almost always
 * means the upcoming one.
 */
export function extractRelativeDate(
  text: string,
  now: Date = new Date(),
  timeZone?: string | null,
): ResolvedRelativeDate | null {
  const candidates = [
    /\bday after tomorrow\b/i,
    /\btomorrow(?:\s+(?:night|evening))?\b/i,
    /\byesterday\b/i,
    new RegExp(`\\b(?:next|this)\\s+${WEEKDAY_WORD}\\b`, "i"),
    new RegExp(`\\b${WEEKDAY_WORD}\\b`, "i"),
    /\bin\s+\d{1,2}\s+days?\b/i,
    /\bnext week\b/i,
    /\b(?:today|tonight)\b/i,
  ];
  for (const re of candidates) {
    const m = text.match(re);
    if (m) {
      const resolved = resolveRelativeDate(m[0], now, timeZone);
      if (resolved) return resolved;
    }
  }
  return null;
}

/** ISO calendar date (yyyy-mm-dd) for `now` in `timeZone`. */
export function todayIso(now: Date = new Date(), timeZone?: string | null): string {
  const p = zonedDateParts(now, timeZone);
  return isoDateOf(p.year, p.month, p.day);
}
