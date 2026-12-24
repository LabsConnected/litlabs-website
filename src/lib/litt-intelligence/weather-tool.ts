/**
 * LiTT Weather Tool
 *
 * Combines user context, permission gate, and the Open-Meteo
 * weather provider into a single callable tool.
 *
 * Flow:
 *   1. Load user context (location, temperature unit)
 *   2. Check permission (weather.current capability + location set)
 *   3. Geocode city if needed
 *   4. Fetch weather from Open-Meteo
 *   5. Format result using user's temperature preference
 *   6. Audit log the call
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
  getCurrentWeather,
  getHourlyForecast,
  getDailyForecast,
  describeWeatherCode,
  type WeatherResult,
} from "./weather-provider";

export type WeatherToolResponse =
  | {
      success: true;
      data: WeatherResult;
      formatted: string;
    }
  | {
      success: false;
      error: string;
    };

export async function fetchWeatherForUser(
  ctx: UserContext,
  options?: { type?: "current" | "hourly" | "daily"; dayOffset?: number },
): Promise<WeatherToolResponse> {
  const type = options?.type ?? "current";
  const dayOffset = options?.dayOffset ?? 0;
  const capability = type === "current" ? "weather.current" : type === "hourly" ? "weather.hourly" : "weather.daily";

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
    // A ZIP city value resolves directly through the geocoder.
    // One normalization path, country-aware (round-1 claim 1,
    // round-2 claim 3): a saved/platform region code ("MI")
    // normalizes to the full name admin1 carries, exactly as an
    // explicitly parsed region does — and a non-US country keeps
    // the region as stated ("WA" + AU is Western Australia,
    // never Washington). A stated country must match too.
    const region = normalizeRegion(ctx.location.region, ctx.location.country);
    const country = ctx.location.country;
    const geo = await geocodeCity(
      ctx.location.city,
      region || country ? 10 : 1,
    );
    const match =
      region || country
        ? geo.find(
            (g) =>
              (!region ||
                regionMatchesAdmin1(region, g.admin1, country)) &&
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
      error: "No location available. Set your city in Settings.",
    };
  }

  try {
    let result: WeatherResult;
    if (type === "hourly") {
      result = await getHourlyForecast(lat, lon);
    } else if (type === "daily") {
      result = await getDailyForecast(lat, lon);
    } else {
      result = await getCurrentWeather(lat, lon);
    }

    const formatted = formatWeatherResult(result, ctx, locationName, type, dayOffset);

    // The audit summary must describe the day the user asked about,
    // not the provider's synthetic "current" carrier for daily/hourly.
    const summaryDay =
      type === "daily" && result.daily && result.daily.length > 0
        ? result.daily[
            Math.min(Math.max(dayOffset, 0), result.daily.length - 1)
          ]
        : null;

    await recordToolCall(ctx.userId, {
      capabilityId: capability,
      provider: "open_meteo",
      action: `weather.${type}`,
      success: true,
      inputSummary: { lat, lon, locationName },
      outputSummary: {
        tempC: summaryDay ? summaryDay.tempMax : result.current.temperature,
        weatherCode: summaryDay
          ? summaryDay.weatherCode
          : result.current.weatherCode,
      },
    });

    return { success: true, data: result, formatted };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Weather fetch failed";
    await recordToolCall(ctx.userId, {
      capabilityId: capability,
      provider: "open_meteo",
      action: `weather.${type}`,
      success: false,
      inputSummary: { lat, lon, locationName },
      outputSummary: { error: message },
    });
    return { success: false, error: message };
  }
}

/**
 * Provenance line for every weather answer: the provider, the
 * observation instant it reports, and when this server retrieved it.
 * A live-data answer must carry its source and timestamp — values
 * presented without them are indistinguishable from a guess or a
 * stale snippet (the 2026-12-05 live-data accuracy defect).
 */
function weatherSourceLine(result: WeatherResult, observedLocal?: string): string {
  const retrieved = `${new Date(result.fetchedAt).toISOString().slice(11, 16)} UTC`;
  return observedLocal
    ? `\nSource: Open-Meteo — observed ${observedLocal} local · retrieved ${retrieved}`
    : `\nSource: Open-Meteo · retrieved ${retrieved}`;
}

function formatDayLabel(dateStr: string): string {
  // Open-Meteo daily dates are YYYY-MM-DD in the location's timezone;
  // anchor at noon so the label never shifts a day in US timezones.
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function formatDailyForecast(
  result: WeatherResult,
  ctx: UserContext,
  locationName: string,
  dayOffset: number,
): string {
  const days = result.daily!;
  const idx = Math.min(Math.max(dayOffset, 0), days.length - 1);
  const day = days[idx];
  const label =
    idx === 0 ? "Today" : idx === 1 ? "Tomorrow" : formatDayLabel(day.date);

  let text = `Weather forecast for ${locationName} — ${label} (${formatDayLabel(day.date)}):\n`;
  text += `${describeWeatherCode(day.weatherCode)}, high ${formatTemperature(ctx, day.tempMax)} / low ${formatTemperature(ctx, day.tempMin)}\n`;
  text += `Rain chance: ${day.precipitationProbabilityMax}%, wind up to ${day.windSpeedMax} km/h`;

  if (idx !== 0) {
    const today = days[0];
    text += `\nFor reference, today: ${describeWeatherCode(today.weatherCode)}, ${formatTemperature(ctx, today.tempMax)} / ${formatTemperature(ctx, today.tempMin)}`;
  }

  text += weatherSourceLine(result);
  return text;
}

function formatHourlyForecast(
  result: WeatherResult,
  ctx: UserContext,
  locationName: string,
): string {
  const hours = result.hourly!;
  const first = hours[0];
  const firstTime = new Date(first.time).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  let text = `Hourly forecast for ${locationName}:\n`;
  text += `Around ${firstTime}: ${describeWeatherCode(first.weatherCode)}, ${formatTemperature(ctx, first.temperature)}, wind ${first.windSpeed} km/h`;

  const nextRain = hours.find((h) => h.precipitationProbability >= 50);
  if (nextRain) {
    const rainTime = new Date(nextRain.time).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
    text += `\nRain likely around ${rainTime} (${nextRain.precipitationProbability}% chance).`;
  }

  text += weatherSourceLine(result);
  return text;
}

function formatWeatherResult(
  result: WeatherResult,
  ctx: UserContext,
  locationName: string,
  type: "current" | "hourly" | "daily" = "current",
  dayOffset = 0,
): string {
  // Daily and hourly answers are built ONLY from the forecast entries
  // the user asked about. The provider's synthetic "current" carrier
  // for those types (today's max relabeled, humidity hardcoded 0) must
  // never be presented as current conditions.
  if (type === "daily" && result.daily && result.daily.length > 0) {
    return formatDailyForecast(result, ctx, locationName, dayOffset);
  }
  if (type === "hourly" && result.hourly && result.hourly.length > 0) {
    return formatHourlyForecast(result, ctx, locationName);
  }

  const c = result.current;
  const desc = describeWeatherCode(c.weatherCode);
  const temp = formatTemperature(ctx, c.temperature);
  const feels = formatTemperature(ctx, c.apparentTemperature);

  let text = `Weather for ${locationName}:\n`;
  text += `${desc}, ${temp} (feels like ${feels})\n`;
  text += `Humidity: ${c.humidity}%, Wind: ${c.windSpeed} km/h`;
  text += weatherSourceLine(result, c.time.replace("T", " "));

  return text;
}
