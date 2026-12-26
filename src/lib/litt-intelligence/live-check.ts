/**
 * Brain V1 Slice 4 — live-check discipline.
 *
 * Every live-fact answer (weather, search, store hours) must carry a
 * this-turn freshness stamp, or say plainly when it was last checked.
 * The Dec 25 defect: a stale weather answer was repeated to a new
 * question with no freshness signal. These helpers make the stamp a
 * shared, tested rule instead of ad hoc wording per tool.
 *
 * Slice 5 retention: 30 days rolling, most-recent-per-(capability,
 * target), directly queryable by later claim verification.
 */

/** Rolling retention window for stored live checks (30 days). */
export const LIVE_CHECK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface LiveCheckRecord {
  /** Capability checked, e.g. "weather.forecast", "web.search", "hours". */
  capability: string;
  /** The target checked, e.g. "Grand Haven, MI" or a URL. */
  target: string;
  /** ISO timestamp when the check ran. */
  checkedAt: string;
  /** Optional short result summary (never secrets). */
  resultSummary?: string;
  /** Optional source/provider name. */
  source?: string;
}

function toIso(value: number | string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/** UTC minute stamp used in all user-facing freshness lines. */
export function freshnessTimestamp(value: number | string | Date): string {
  const iso = toIso(value);
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The freshness line for a live-fact answer.
 * - fresh (default): the value was checked in this turn.
 * - not fresh: say plainly when it was last checked.
 */
export function freshnessLine(
  checkedAt: number | string | Date,
  opts: { fresh?: boolean; lastCheckedAt?: number | string | Date } = {},
): string {
  if (opts.fresh === false) {
    const last = opts.lastCheckedAt !== undefined
      ? freshnessTimestamp(opts.lastCheckedAt)
      : freshnessTimestamp(checkedAt);
    return `Freshness: not checked this turn — last checked ${last}. Re-check before treating this as live.`;
  }
  return `Freshness: checked this turn (${freshnessTimestamp(checkedAt)}).`;
}

/**
 * Append the freshness stamp to a live-fact answer. If the text already
 * carries a this-turn stamp, leave it alone (idempotent).
 */
export function withFreshnessStamp(
  text: string,
  checkedAt: number | string | Date,
  opts: { fresh?: boolean; lastCheckedAt?: number | string | Date } = {},
): string {
  if (/checked this turn/i.test(text) || /not checked this turn — last checked/i.test(text)) {
    return text;
  }
  const line = freshnessLine(checkedAt, opts);
  return text.trimEnd() ? `${text.trimEnd()}\n${line}` : line;
}

/** Keep only records inside the rolling 30-day retention window. */
export function pruneLiveChecks(
  records: readonly LiveCheckRecord[],
  now: number | string | Date = Date.now(),
): LiveCheckRecord[] {
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return [...records];
  const cutoff = nowMs - LIVE_CHECK_RETENTION_MS;
  return records.filter((r) => {
    const ms = Date.parse(r.checkedAt);
    return Number.isFinite(ms) && ms >= cutoff && ms <= nowMs;
  });
}

/**
 * Most-recent record per (capability, target). Used directly by claim
 * verification (Slice 6) so freshness is not re-derived.
 */
export function mostRecentPerCapabilityTarget(
  records: readonly LiveCheckRecord[],
): LiveCheckRecord[] {
  const best = new Map<string, LiveCheckRecord>();
  for (const record of records) {
    const key = `${record.capability}\u0000${record.target}`;
    const prev = best.get(key);
    if (!prev || Date.parse(record.checkedAt) > Date.parse(prev.checkedAt)) {
      best.set(key, record);
    }
  }
  return [...best.values()];
}

/** Direct lookup for claim verification: newest check for one capability+target. */
export function getLatestLiveCheck(
  records: readonly LiveCheckRecord[],
  capability: string,
  target: string,
  now: number | string | Date = Date.now(),
): LiveCheckRecord | null {
  let latest: LiveCheckRecord | null = null;
  for (const record of pruneLiveChecks(records, now)) {
    if (record.capability !== capability || record.target !== target) continue;
    if (!latest || Date.parse(record.checkedAt) > Date.parse(latest.checkedAt)) {
      latest = record;
    }
  }
  return latest;
}
