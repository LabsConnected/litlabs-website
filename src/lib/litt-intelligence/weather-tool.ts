/**
 * LiTT Weather Tool
 *
 * Combines user context, permission gate, and the ONE consolidated
 * weather implementation in @litt/agent-core (`weatherForecast` —
 * NWS primary, Open-Meteo internal fallback for non-US locations) into
 * a single callable chat tool. This file no longer runs a second
 * parallel Open-Meteo provider path; it resolves the user's location
 * (region-aware geocode) and formats the shared result.
 */

import "server-only";
import type { UserContext } from "./user-context";
import { formatTemperature } from "./user-context";
import { checkPermission, recordToolCall } from "./permission-gate";
import {
  countryMatches,
  normalizeRegion,
  regionMatchesAdmin1,
} from "./place-region";
import {
  geocodeCity,
  type CurrentWeather,
  type DailyForecast,
  type WeatherResult,
} from "./weather-provider";
import {
  weatherForecast as coreWeatherForecast,
  locationLocalTodayKey,
} from "@litt/agent-core";
import type { ForecastPeriod, WeatherForecastResult } from "@litt/agent-core";
import { withFreshnessStamp } from "./live-check";

export type WeatherToolResponse =
  | {
      success: true;
      data: WeatherResult;
      formatted: string;
      provider?: "nws" | "open_meteo";
    }
  | {
      success: false;
      error: string;
    };

function toCelsius(temp: number | null | undefined, unit: string | null | undefined): number | null {
  if (typeof temp !== "number" || !Number.isFinite(temp)) return null;
  if (unit === "F" || unit === "°F") return ((temp - 32) * 5) / 9;
  return temp;
}

function periodDayKey(period: ForecastPeriod): string {
  return period.startTime.slice(0, 10);
}

function dayDiff(from: string, to: string): number {
  const parse = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, (m ?? 1) - 1, d ?? 1) / 86_400_000;
  };
  return Math.round(parse(to) - parse(from));
}

/**
 * Location-local today via the shared core helper: period UTC offset
 * when present, naive-local first-period date otherwise — never the
 * UTC date (a day behind Sydney in the afternoon UTC, which made
 * "today" match no Open-Meteo periods and "tomorrow" answer with
 * Sydney's current day).
 */
function locationTodayKey(periods: ForecastPeriod[]): string {
  return locationLocalTodayKey(periods);
}

function periodsForDay(periods: ForecastPeriod[], dayOffset: number): ForecastPeriod[] {
  if (periods.length === 0) return [];
  const base = locationTodayKey(periods);
  return periods.filter((p) => dayDiff(base, periodDayKey(p)) === dayOffset);
}

function parseSpeed(value: string | null | undefined): number {
  if (!value) return 0;
  const match = value.match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : 0;
}

function formatDayLabel(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function sourceLine(forecast: WeatherForecastResult): string {
  const checked = forecast.checkedAt ?? new Date().toISOString();
  const retrieved = `${new Date(checked).toISOString().slice(11, 16)} UTC`;
  if (forecast.provider === "open-meteo") {
    const observed = forecast.periods[0]?.startTime?.replace("T", " ").slice(0, 16);
    return observed
      ? `\nSource: Open-Meteo — observed ${observed} local · retrieved ${retrieved} · checked this turn`
      : `\nSource: Open-Meteo · retrieved ${retrieved} · checked this turn`;
  }
  const issued = forecast.generatedAt ?? "timestamp missing";
  return `\nSource: National Weather Service — issued ${issued} · retrieved ${retrieved} · checked this turn${forecast.stale ? " (STALE)" : ""}`;
}

function formatConsolidatedWeather(
  forecast: WeatherForecastResult,
  ctx: UserContext,
  locationName: string,
  type: "current" | "hourly" | "daily",
  dayOffset: number,
): string {
  const periods = forecast.periods;
  if (periods.length === 0) return `No forecast periods returned for ${locationName}. ${sourceLine(forecast)}`;
  const ft = (tempC: number | null) =>
    tempC == null ? "unknown" : formatTemperature(ctx, tempC);

  if (type === "daily") {
    const baseKey = locationTodayKey(periods);
    const targetDate = new Date(`${baseKey}T12:00:00Z`);
    targetDate.setUTCDate(targetDate.getUTCDate() + dayOffset);
    const wantedKey = targetDate.toISOString().slice(0, 10);
    const dayPeriods = periodsForDay(periods, dayOffset);
    const dayPeriod =
      dayPeriods.find((p) => p.isDaytime) ??
      periods.find((p) => p.isDaytime && periodDayKey(p) === wantedKey) ??
      dayPeriods[0] ??
      periods[0];
    const nightPeriod =
      dayPeriods.find((p) => !p.isDaytime) ??
      periods.find((p) => !p.isDaytime && periodDayKey(p) === periodDayKey(dayPeriod));
    const highC = toCelsius(dayPeriod.temperature, dayPeriod.temperatureUnit);
    const lowC = toCelsius(
      nightPeriod?.temperature ?? dayPeriod.temperature,
      nightPeriod?.temperatureUnit ?? dayPeriod.temperatureUnit,
    );
    const dateStr = periodDayKey(dayPeriod);
    const label = dayOffset === 0 ? "Today" : dayOffset === 1 ? "Tomorrow" : formatDayLabel(dateStr);
    const desc = dayPeriod.shortForecast ?? "Forecast unavailable";
    const prob = dayPeriod.probabilityOfPrecipitation;
    const wind = dayPeriod.windSpeed ?? "unknown";

    let text = `Weather forecast for ${locationName} — ${label} (${formatDayLabel(dateStr)}):\n`;
    text += `${desc}, high ${ft(highC)} / low ${ft(lowC)}\n`;
    text += `Rain chance: ${prob == null ? "unknown" : `${prob}%`}, wind up to ${wind}`;
    if (dayOffset !== 0) {
      const today = periods.find((p) => p.isDaytime) ?? periods[0];
      const todayHigh = toCelsius(today.temperature, today.temperatureUnit);
      text += `\nFor reference, today: ${today.shortForecast ?? "unknown"}, ${ft(todayHigh)}`;
      const todayNight = periods.find((p) => !p.isDaytime);
      if (todayNight) {
        text += ` / ${ft(toCelsius(todayNight.temperature, todayNight.temperatureUnit))}`;
      }
    }
    return withFreshnessStamp(text + sourceLine(forecast), forecast.checkedAt ?? Date.now());
  }

  const p = periods[0];
  const tempC = toCelsius(p.temperature, p.temperatureUnit);
  const wind = p.windSpeed ? `\nWind: ${p.windSpeed}` : "";
  let text: string;
  if (type === "hourly") {
    const hourly = forecast.hourlyPeriods ?? [];
    if (hourly.length === 0) {
      text = `Hourly forecast for ${locationName}: hourly data unavailable from the provider; next period is ${p.name}: ${p.shortForecast ?? "unknown"}${tempC == null ? "" : `, ${ft(tempC)}`}${wind}`;
    } else {
      text = `Hourly forecast for ${locationName} (next ${Math.min(hourly.length, 12)} hours):`;
      for (const h of hourly.slice(0, 12)) {
        const hC = toCelsius(h.temperature, h.temperatureUnit);
        const rain = h.probabilityOfPrecipitation == null ? "" : `, rain ${h.probabilityOfPrecipitation}%`;
        text += `\n${h.startTime.slice(11, 16)}: ${h.shortForecast ?? "unknown"}${hC == null ? "" : `, ${ft(hC)}`}${rain}`;
      }
    }
  } else {
    text = `Weather for ${locationName} — ${p.name} (from ${p.startTime.replace("T", " ").slice(0, 16)}):\n`;
    text += `${p.shortForecast ?? "Conditions unavailable"}${tempC == null ? "" : `, ${ft(tempC)}`}`;
    text += wind;
  }
  return withFreshnessStamp(text + sourceLine(forecast), forecast.checkedAt ?? Date.now());
}

/** Compatibility projection: keep the WeatherResult shape existing callers/tests read. */
function toWeatherResult(
  forecast: WeatherForecastResult,
  lat: number,
  lon: number,
  locationName: string,
): WeatherResult {
  const periods = forecast.periods;
  const first = periods[0];
  const firstTempC = toCelsius(first?.temperature, first?.temperatureUnit) ?? 0;
  const current: CurrentWeather = {
    temperature: firstTempC,
    apparentTemperature: firstTempC,
    humidity: 0,
    windSpeed: parseSpeed(first?.windSpeed),
    windDirection: 0,
    // Real WMO code from the provider period (Open-Meteo). Hardcoding
    // 0 reported rain as clear sky in structured data; NWS periods
    // carry no WMO code, so they keep the 0 placeholder.
    weatherCode: first?.weatherCode ?? 0,
    isDay: first?.isDaytime !== false,
    time: first?.startTime ?? new Date().toISOString(),
  };
  const dayKeys = [...new Set(periods.map((p) => periodDayKey(p)))];
  const daily: DailyForecast[] = dayKeys.map((date) => {
    const allDayPeriods = periods.filter((p) => periodDayKey(p) === date);
    // The Open-Meteo "Current conditions" row is not the day's forecast:
    // clear now with rain later must report the daily code/high, not the
    // current row's. Only fall back to it when nothing else exists.
    const dayPeriods = allDayPeriods.filter((p) => p.name !== "Current conditions");
    const usable = dayPeriods.length > 0 ? dayPeriods : allDayPeriods;
    const dayP = usable.find((p) => p.isDaytime) ?? usable[0];
    const nightP = usable.find((p) => !p.isDaytime);
    const maxC = toCelsius(dayP?.temperature, dayP?.temperatureUnit) ?? 0;
    const minC = toCelsius(nightP?.temperature ?? dayP?.temperature, nightP?.temperatureUnit ?? dayP?.temperatureUnit) ?? maxC;
    return {
      date,
      tempMax: maxC,
      tempMin: minC,
      weatherCode: dayP?.weatherCode ?? nightP?.weatherCode ?? 0,
      precipitationSum: 0,
      precipitationProbabilityMax: dayP?.probabilityOfPrecipitation ?? 0,
      windSpeedMax: parseSpeed(dayP?.windSpeed),
      sunrise: "",
      sunset: "",
    };
  });
  return {
    location: {
      name: locationName,
      latitude: lat,
      longitude: lon,
      country: "",
      countryCode: null,
      admin1: null,
      timezone: null,
    },
    current,
    hourly: forecast.hourlyPeriods?.map((h) => ({
      time: h.startTime,
      temperature: toCelsius(h.temperature, h.temperatureUnit) ?? 0,
      precipitationProbability: h.probabilityOfPrecipitation ?? 0,
      weatherCode: h.weatherCode ?? 0,
      windSpeed: parseSpeed(h.windSpeed),
    })),
    daily: daily.length > 0 ? daily : undefined,
    fetchedAt: Date.parse(forecast.checkedAt ?? new Date().toISOString()),
  };
}

export async function fetchWeatherForUser(
  ctx: UserContext,
  options?: { type?: "current" | "hourly" | "daily"; dayOffset?: number },
): Promise<WeatherToolResponse> {
  const type = options?.type ?? "current";
  const dayOffset = options?.dayOffset ?? 0;
  const capability =
    type === "current" ? "weather.current" : type === "hourly" ? "weather.hourly" : "weather.daily";

  const perm = checkPermission(ctx, capability);
  if (!perm.allowed) {
    return { success: false, error: perm.message };
  }

  let lat: number;
  let lon: number;
  let locationName: string;

  if (ctx.location.latitude != null && ctx.location.longitude != null) {
    lat = ctx.location.latitude;
    lon = ctx.location.longitude;
    locationName = ctx.location.city ?? `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
  } else if (ctx.location.city) {
    // Region-aware selection (Larry, 2026-12-23): same-name cities
    // geocode in population order — "Spring Lake" alone resolves to
    // North Carolina, not Michigan. When the user stated a region,
    // only a result in that region may answer; no match is stated
    // plainly instead of silently serving another state's weather.
    const region = normalizeRegion(ctx.location.region, ctx.location.country);
    const country = ctx.location.country;
    const geo = await geocodeCity(ctx.location.city, region || country ? 10 : 1);
    const match =
      region || country
        ? geo.find(
            (g) =>
              (!region || regionMatchesAdmin1(region, g.admin1, country)) &&
              countryMatches(country, g.country, g.countryCode),
          )
        : geo[0];
    if (!match) {
      const where = [region, country].filter(Boolean).join(", ");
      return {
        success: false,
        error: where
          ? `I couldn't find "${ctx.location.city}" in ${where}, so I won't guess with another place's weather. Check the city and state and ask again.`
          : `Could not find coordinates for "${ctx.location.city}".`,
      };
    }
    lat = match.latitude;
    lon = match.longitude;
    locationName = match.admin1 ? `${match.name}, ${match.admin1}` : match.name;
  } else {
    return {
      success: false,
      error:
        "No location available. Tell me the city, state, and country to check, or set your city in Settings.",
    };
  }

  try {
    const forecast = await coreWeatherForecast({
      latitude: lat,
      longitude: lon,
      place: locationName,
      state: ctx.location.region ?? undefined,
      country: ctx.location.country ?? undefined,
      zip: /^\d{5}$/.test(ctx.location.city ?? "") ? (ctx.location.city ?? undefined) : undefined,
    });
    const data = toWeatherResult(forecast, lat, lon, locationName);
    // IP-derived location is approximate (city-level at best): say so in
    // the answer instead of presenting it as the user's exact place.
    const approximate =
      ctx.location.source === "vercel" ||
      ctx.location.source === "ip_auto" ||
      ctx.location.source === "ip_fallback";
    const formatted =
      formatConsolidatedWeather(forecast, ctx, locationName, type, dayOffset) +
      (approximate
        ? `\nLocation note: ${locationName} is approximate, auto-detected from your connection — tell me the city, state, and country if that is not where you are.`
        : "");
    const provider = forecast.provider === "open-meteo" ? "open_meteo" : "nws";

    const dayPeriods = periodsForDay(forecast.periods, dayOffset);
    const summaryDay = dayPeriods.find((p) => p.isDaytime) ?? dayPeriods[0] ?? forecast.periods[0];

    await recordToolCall(ctx.userId, {
      capabilityId: capability,
      provider,
      action: `weather.${type}`,
      success: true,
      inputSummary: { lat, lon, locationName },
      outputSummary: {
        tempC: toCelsius(summaryDay?.temperature, summaryDay?.temperatureUnit),
        checkedAt: forecast.checkedAt,
      },
    });

    return { success: true, data, formatted, provider };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Weather fetch failed";
    await recordToolCall(ctx.userId, {
      capabilityId: capability,
      provider: "nws",
      action: `weather.${type}`,
      success: false,
      inputSummary: { lat, lon, locationName },
      outputSummary: { error: message },
    });
    return { success: false, error: message };
  }
}
