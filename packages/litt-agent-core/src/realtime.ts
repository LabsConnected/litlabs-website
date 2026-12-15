/**
 * Realtime internet capability — shared across all LiTT surfaces.
 *
 * LiTT is the brain; the ToolRegistry is capability. The same logical
 * realtime capability (web.search, web.fetch, weather.forecast) must be
 * available regardless of whether LiTT is driven from the CLI cockpit,
 * web Studio, voice, or mobile. This module is the ONE implementation of
 * that capability — surfaces adapt it into their own registries but never
 * reimplement the network logic or the SSRF defense.
 *
 * What this module provides:
 *   - SSRF-safe HTTP client (`safeFetch`) — the single hardened boundary
 *     for all outbound external-network reads.
 *   - `weatherForecast` — real current U.S. weather via the National
 *     Weather Service (no API key, no model invention).
 *   - `webSearch` — real web search via DuckDuckGo Instant Answers
 *     (no API key). Truthful when empty.
 *   - Tool definitions + handlers + metadata that merge into the default
 *     `ToolRegistry`, so every surface using `@litt/agent-core` gets them.
 *
 * Security model (PHASE 3):
 *   - `web.fetch` is the only tool that accepts a caller-supplied URL, so
 *     it is the SSRF boundary. `weatherForecast` and `webSearch` call only
 *     hardcoded, known-safe public endpoints (zippopotam.us,
 *     api.weather.gov, api.duckduckgo.com) — they never fetch a
 *     user-supplied URL, so they are not SSRF-exposed.
 *   - `safeFetch` blocks: non-http(s) schemes, localhost, link-local,
 *     RFC1918 private ranges, unique-local IPv6, cloud metadata endpoints,
 *     and hostnames that DNS-resolve to any of those. Redirects are
 *     followed manually and re-validated at every hop. Timeouts,
 *     response-size limits, and redirect limits are enforced.
 *
 * No React, Next.js, Clerk, Supabase, or browser globals. Node >= 22
 * (global fetch, AbortController, node:dns/promises).
 */

import * as dnsPromises from "node:dns/promises";
import type {
  ToolDefinition,
  ToolHandler,
  ToolEntry,
  ToolMetadata,
  ToolResult,
} from "./types.js";

// ─── SSRF Defense ──────────────────────────────────────────────────

/** Cloud metadata + link-local endpoints that must never be reached. */
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal", // GCP
  "169.254.169.254", // AWS / Azure / GCP metadata (also caught by IP check)
  "metadata.azure.com", // Azure
]);

/** Maximum number of HTTP redirects to follow. */
const MAX_REDIRECTS = 5;

/** Default per-request timeout (ms). */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Maximum response body size (bytes). */
const MAX_RESPONSE_BYTES = 512 * 1024;

export interface SafeFetchOptions {
  /** Request timeout in ms (default 10s). */
  timeoutMs?: number;
  /** Max redirects (default 5). */
  maxRedirects?: number;
  /** Max response body bytes (default 512KB). */
  maxBytes?: number;
  /** Optional extra headers (e.g. User-Agent for NWS). */
  headers?: Record<string, string>;
  /** Acceptable content types; if set, response must match one. */
  acceptContentTypes?: string[];
  /** Injection seam for the DNS resolver (tests/surfaces may override). */
  dnsResolver?: DnsResolver;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  ok: boolean;
  contentType: string;
  content: string;
  bytes: number;
  truncated: boolean;
}

/**
 * True if an IPv4 or IPv6 address is private / loopback / link-local /
 * unspecified / cloud-metadata. Used by both the literal-IP check and the
 * DNS-resolution check.
 */
export function isPrivateIp(ip: string): boolean {
  // ─── IPv6 ───
  // Normalize by stripping the zone id (%eth0) and lowercasing.
  const v6 = ip.split("%")[0].toLowerCase();
  if (v6.includes(":")) {
    if (v6 === "::1") return true; // loopback
    if (v6 === "::" || v6 === "::ffff:0.0.0.0") return true; // unspecified
    if (v6.startsWith("fe80:")) return true; // link-local
    if (v6.startsWith("fc") || v6.startsWith("fd")) return true; // unique local fc00::/7
    // IPv4-mapped IPv6 (::ffff:a.b.c.d) — extract and re-check the v4 part.
    const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIpV4(mapped[1]);
    return false;
  }
  return isPrivateIpV4(ip);
}

function isPrivateIpV4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  return false;
}

export interface UrlSafetyViolation {
  safe: boolean;
  reason: string;
}

/**
 * Validate a URL's scheme + host WITHOUT DNS resolution. Catches the
 * cheap, deterministic SSRF cases. Use `assertPublicHostname` for the
 * DNS-resolution check; `safeFetch` runs both.
 */
export function assertSafeUrl(url: string): UrlSafetyViolation {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { safe: false, reason: `Invalid URL: ${url}` };
  }

  // Scheme: only http/https. file://, ftp://, gopher://, etc. are blocked.
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { safe: false, reason: `Blocked scheme: ${parsed.protocol}` };
  }

  // WHATWG URL serializes IPv6 hosts WITH brackets (e.g. "[::1]"); strip
  // them so isIpLiteral/isPrivateIp see the bare address.
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");

  // Blocked hostnames (localhost, cloud metadata names).
  if (BLOCKED_HOSTNAMES.has(host)) {
    return { safe: false, reason: `Blocked hostname: ${host}` };
  }

  // *.localhost
  if (host.endsWith(".localhost")) {
    return { safe: false, reason: `Blocked hostname: ${host}` };
  }

  // If the host is an IP literal, check it directly.
  if (isIpLiteral(host)) {
    if (isPrivateIp(host)) {
      return { safe: false, reason: `Blocked private/internal IP: ${host}` };
    }
  }

  // No userinfo (http://user:pass@host) — strip credentials to avoid
  // confusing downstream parsers / log injection.
  if (parsed.username || parsed.password) {
    return { safe: false, reason: "URL userinfo (credentials) is not allowed" };
  }

  return { safe: true, reason: "" };
}

/** True if `s` is a bare IPv4 or IPv6 literal (not a hostname). */
function isIpLiteral(s: string): boolean {
  // IPv4
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return true;
  // IPv6 (contains a colon, no brackets after normalization)
  if (s.includes(":")) return true;
  return false;
}

/**
 * DNS-resolve `hostname` and reject if ANY resolved address is private.
 * This catches hostnames that resolve to internal/metadata IPs (a common
 * SSRF vector). Note: this is a single-resolution check and does not
 * defend against DNS-rebinding-to-private after a public first resolution;
 * that is an accepted, documented limitation for this read-only client.
 */
/** A pluggable DNS resolver — defaults to node:dns/promises.lookup. */
export type DnsResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

/** Default resolver: real DNS via node:dns/promises (verbatim A+AAAA). */
export const defaultDnsResolver: DnsResolver = (hostname) =>
  dnsPromises.lookup(hostname, { all: true, verbatim: true });

/**
 * DNS-resolve `hostname` and reject if ANY resolved address is private.
 * This catches hostnames that resolve to internal/metadata IPs (a common
 * SSRF vector). Note: this is a single-resolution check and does not
 * defend against DNS-rebinding-to-private after a public first resolution;
 * that is an accepted, documented limitation for this read-only client.
 *
 * `resolver` is an injection seam — surfaces may pass a cached/custom
 * resolver, and tests pass a fake to avoid real network DNS.
 */
export async function assertPublicHostname(
  hostname: string,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<UrlSafetyViolation> {
  const host = hostname.toLowerCase();
  // IP literals are already checked by assertSafeUrl; nothing to resolve.
  if (isIpLiteral(host)) {
    return isPrivateIp(host)
      ? { safe: false, reason: `Blocked private/internal IP: ${host}` }
      : { safe: true, reason: "" };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolver(host);
  } catch {
    return { safe: false, reason: `DNS resolution failed for ${host}` };
  }
  if (records.length === 0) {
    return { safe: false, reason: `No DNS records for ${host}` };
  }
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      return { safe: false, reason: `${host} resolves to private/internal IP ${r.address}` };
    }
  }
  return { safe: true, reason: "" };
}

/**
 * SSRF-safe HTTP GET. The single hardened boundary for outbound external
 * reads. Used by `web.fetch` and (internally) by the weather/search
 * helpers for their hardcoded endpoints.
 *
 * Enforces: scheme allowlist, private-IP blocking (literal + DNS),
 * redirect re-validation at every hop, timeout, response-size limit.
 */
export async function safeFetch(
  url: string,
  opts: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  const resolver = opts.dnsResolver ?? defaultDnsResolver;

  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    // 1. Static URL safety (scheme, localhost, IP-literal).
    const staticCheck = assertSafeUrl(currentUrl);
    if (!staticCheck.safe) {
      throw new SafeFetchError(staticCheck.reason, "blocked");
    }
    // 2. DNS resolution check (hostname → public IPs only).
    const parsed = new URL(currentUrl);
    const dnsCheck = await assertPublicHostname(parsed.hostname, resolver);
    if (!dnsCheck.safe) {
      throw new SafeFetchError(dnsCheck.reason, "blocked");
    }

    // 3. Fetch with timeout + size cap.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual", // we handle redirects ourselves to re-validate
        signal: controller.signal,
        headers: { "Accept": "*/*", ...(opts.headers ?? {}) },
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new SafeFetchError(`Request timed out after ${timeoutMs}ms`, "timeout");
      }
      throw new SafeFetchError(
        `Fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        "network",
      );
    }
    clearTimeout(timer);

    // 4. Redirect handling — re-validate the Location through the full
    //    SSRF pipeline (static + DNS) on the next loop iteration.
    const status = response.status;
    if (status >= 300 && status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new SafeFetchError(`Redirect ${status} without Location header`, "network");
      }
      currentUrl = new URL(location, currentUrl).toString(); // resolve relative
      if (hop === maxRedirects) {
        throw new SafeFetchError(`Exceeded max redirects (${maxRedirects})`, "network");
      }
      continue;
    }

    // 5. Content-type check (optional).
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    if (opts.acceptContentTypes && opts.acceptContentTypes.length > 0) {
      if (!opts.acceptContentTypes.some((ct) => contentType.toLowerCase().startsWith(ct.toLowerCase()))) {
        throw new SafeFetchError(`Unexpected content-type: ${contentType}`, "network");
      }
    }

    // 6. Read body with a hard size cap.
    if (!response.body) {
      return {
        url: currentUrl,
        status,
        ok: response.ok,
        contentType,
        content: "",
        bytes: 0,
        truncated: false,
      };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            truncated = true;
            chunks.push(value.subarray(0, maxBytes - (total - value.byteLength)));
            break;
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      throw new SafeFetchError(
        `Body read failed: ${err instanceof Error ? err.message : String(err)}`,
        "network",
      );
    } finally {
      reader.releaseLock?.();
    }
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    return {
      url: currentUrl,
      status,
      ok: response.ok,
      contentType,
      content: buf.toString("utf8"),
      bytes: buf.byteLength,
      truncated,
    };
  }
  // Unreachable: the loop returns on a non-redirect response and throws
  // on too many redirects. Keep a defensive fallback.
  throw new SafeFetchError("Exceeded max redirects", "network");
}

/** Categorised fetch error so callers can distinguish SSRF blocks. */
export class SafeFetchError extends Error {
  readonly kind: "blocked" | "timeout" | "network";
  constructor(message: string, kind: "blocked" | "timeout" | "network") {
    super(message);
    this.name = "SafeFetchError";
    this.kind = kind;
  }
}

// ─── Weather (NWS) ─────────────────────────────────────────────────

/** A single NWS forecast period, trimmed to the fields LiTT surfaces. */
export interface ForecastPeriod {
  number: number;
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number | null;
  temperatureUnit: string | null;
  windSpeed: string | null;
  windDirection: string | null;
  shortForecast: string | null;
  detailedForecast: string | null;
  /** Probability of precipitation (0-100), or null if unavailable. */
  probabilityOfPrecipitation: number | null;
}

export interface WeatherForecastResult {
  location: {
    zip: string;
    place: string;
    state: string;
    latitude: number;
    longitude: number;
  };
  /** ISO timestamp of the forecast update from NWS. */
  generatedAt: string | null;
  /**
   * Age of `generatedAt` in minutes at the time this result was produced.
   * Null when NWS omitted `updated` or it did not parse — an absent
   * timestamp is reported, never assumed fresh.
   */
  forecastAgeMinutes: number | null;
  /**
   * True when the forecast issuance is missing, unparseable, or older
   * than FORECAST_STALE_MS (24h). NWS re-issues forecasts several times
   * a day, so a day-old `updated` means the upstream data itself is
   * stale — callers must surface that, not silently repeat it.
   */
  stale: boolean;
  periods: ForecastPeriod[];
  source: {
    provider: string;
    forecastUrl: string;
  };
}

interface ZippopotamResponse {
  "post code": string;
  places: Array<{
    latitude: string;
    longitude: string;
    "place name": string;
    "state abbreviation": string;
  }>;
}

interface NwsPointsResponse {
  properties: {
    forecast: string;
    relativeLocation?: {
      properties: { city: string; state: string };
    };
  };
}

interface NwsForecastResponse {
  // NWS does NOT send a top-level `updated` — issuance time lives in
  // properties.updateTime (last update) / properties.generatedAt. The
  // top-level field is kept as a fallback for fixtures/proxies.
  updated?: string;
  properties: {
    updateTime?: string;
    generatedAt?: string;
    periods: Array<{
      number: number;
      name: string;
      startTime: string;
      endTime: string;
      isDaytime: boolean;
      temperature: number;
      temperatureUnit: string;
      windSpeed: string;
      windDirection: string;
      shortForecast: string;
      detailedForecast: string;
      probabilityOfPrecipitation?: { value: number | null };
    }>;
  };
}

const NWS_USER_AGENT = "LiTT-Agent-Core/1.0 (litlabs-realtime)";

// ─── Bounded freshness caching ─────────────────────────────────────
// weatherForecast costs THREE sequential HTTPS round-trips (geocode →
// /points → /forecast). The first two resolve effectively-static data;
// the forecast itself is re-issued by NWS several times a day, so a
// short TTL keeps repeat lookups fast WITHOUT serving data older than
// the source would plausibly have. `generatedAt`/`stale` still reflect
// the REAL NWS issuance time on every response — a cache hit can never
// make stale data look fresh.
//
// Only successes are cached; errors always re-fetch. Entries are
// per-process (a CLI session, a Studio worker) — no cross-process or
// persisted state, so nothing survives a restart.

const GEO_TTL_MS = 24 * 60 * 60 * 1000; // ZIP → coords/place: effectively static
const POINTS_TTL_MS = 24 * 60 * 60 * 1000; // coords → forecast URL + office: effectively static
const FORECAST_TTL_MS = 15 * 60 * 1000; // NWS re-issues several times/day; 15m is honest freshness
export const FORECAST_STALE_MS = 24 * 60 * 60 * 1000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string, now: number): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number, now: number): void {
  // Bound the maps — a long-lived process must not grow them forever.
  if (cache.size > 500) cache.clear();
  cache.set(key, { value, expiresAt: now + ttlMs });
}

interface CachedGeo {
  latitude: number;
  longitude: number;
  place: string;
  state: string;
}

interface CachedPoints {
  forecastUrl: string;
  place: string;
  state: string;
}

interface CachedForecast {
  generatedAt: string | null;
  periods: ForecastPeriod[];
}

const geoCache = new Map<string, CacheEntry<CachedGeo>>();
const pointsCache = new Map<string, CacheEntry<CachedPoints>>();
const forecastCache = new Map<string, CacheEntry<CachedForecast>>();

/** Drop all realtime cache entries. Test hook + operator escape hatch. */
export function clearRealtimeCaches(): void {
  geoCache.clear();
  pointsCache.clear();
  forecastCache.clear();
}

/**
 * Fetch a real U.S. weather forecast for a 5-digit ZIP code via the
 * National Weather Service. No API key. No model invention — every field
 * comes from NWS structured data, and missing fields stay null rather
 * than being guessed.
 *
 * Flow: ZIP → geocode (zippopotam.us) → NWS /points → NWS /forecast.
 */
export async function weatherForecast(
  zip: string,
  opts: { dnsResolver?: DnsResolver; cache?: boolean } = {},
): Promise<WeatherForecastResult> {
  const clean = String(zip).trim();
  if (!/^\d{5}$/.test(clean)) {
    throw new SafeFetchError(
      `Invalid U.S. ZIP code: "${zip}". Expected 5 digits.`,
      "blocked",
    );
  }
  const useCache = opts.cache !== false;
  const now = Date.now();

  // 1. Geocode ZIP → lat/lon + place name (cached 24h — static data).
  let geo = useCache ? cacheGet(geoCache, clean, now) : null;
  if (!geo) {
    const geoRes = await safeFetch(`https://api.zippopotam.us/us/${clean}`, {
      timeoutMs: 8_000,
      acceptContentTypes: ["application/json"],
      dnsResolver: opts.dnsResolver,
    });
    if (!geoRes.ok || !geoRes.content) {
      throw new SafeFetchError(
        `Could not geocode ZIP ${clean} (zippopotam status ${geoRes.status})`,
        "network",
      );
    }
    let parsed: ZippopotamResponse;
    try {
      parsed = JSON.parse(geoRes.content) as ZippopotamResponse;
    } catch {
      throw new SafeFetchError("Malformed geocoding response", "network");
    }
    const place = parsed.places?.[0];
    if (!place) {
      throw new SafeFetchError(`No location found for ZIP ${clean}`, "network");
    }
    const lat = Number(place.latitude);
    const lon = Number(place.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new SafeFetchError("Geocoding returned non-numeric coordinates", "network");
    }
    geo = {
      latitude: lat,
      longitude: lon,
      place: place["place name"],
      state: place["state abbreviation"],
    };
    if (useCache) cacheSet(geoCache, clean, geo, GEO_TTL_MS, now);
  }

  // 2. NWS /points/{lat},{lon} → forecast URL (cached 24h — static per office).
  const pointsKey = `${geo.latitude.toFixed(4)},${geo.longitude.toFixed(4)}`;
  let points = useCache ? cacheGet(pointsCache, pointsKey, now) : null;
  let forecastUrl: string;
  if (!points) {
    const pointsRes = await safeFetch(
      `https://api.weather.gov/points/${geo.latitude.toFixed(4)},${geo.longitude.toFixed(4)}`,
      { timeoutMs: 8_000, headers: { "User-Agent": NWS_USER_AGENT }, acceptContentTypes: ["application/geo+json", "application/json"], dnsResolver: opts.dnsResolver },
    );
    if (!pointsRes.ok || !pointsRes.content) {
      throw new SafeFetchError(
        `NWS /points lookup failed (status ${pointsRes.status})`,
        "network",
      );
    }
    let parsed: NwsPointsResponse;
    try {
      parsed = JSON.parse(pointsRes.content) as NwsPointsResponse;
    } catch {
      throw new SafeFetchError("Malformed NWS /points response", "network");
    }
    const url = parsed.properties?.forecast;
    if (!url || typeof url !== "string") {
      throw new SafeFetchError("NWS /points did not return a forecast URL", "network");
    }
    const rel = parsed.properties?.relativeLocation?.properties;
    points = {
      forecastUrl: url,
      place: rel?.city ?? geo.place,
      state: rel?.state ?? geo.state,
    };
    forecastUrl = url;
    if (useCache) cacheSet(pointsCache, pointsKey, points, POINTS_TTL_MS, now);
  } else {
    forecastUrl = points.forecastUrl;
  }

  // 3. NWS forecast → periods (cached 15m — NWS re-issues several times/day).
  let fc = useCache ? cacheGet(forecastCache, forecastUrl, now) : null;
  if (!fc) {
    const fcRes = await safeFetch(forecastUrl, {
      timeoutMs: 10_000,
      headers: { "User-Agent": NWS_USER_AGENT },
      acceptContentTypes: ["application/geo+json", "application/json"],
      dnsResolver: opts.dnsResolver,
    });
    if (!fcRes.ok || !fcRes.content) {
      throw new SafeFetchError(
        `NWS forecast fetch failed (status ${fcRes.status})`,
        "network",
      );
    }
    let parsed: NwsForecastResponse;
    try {
      parsed = JSON.parse(fcRes.content) as NwsForecastResponse;
    } catch {
      throw new SafeFetchError("Malformed NWS forecast response", "network");
    }
    const rawPeriods = parsed.properties?.periods ?? [];
    if (rawPeriods.length === 0) {
      throw new SafeFetchError("NWS forecast returned no periods", "network");
    }
    fc = {
      generatedAt:
        parsed.properties?.updateTime
        ?? parsed.properties?.generatedAt
        ?? parsed.updated
        ?? null,
      periods: rawPeriods.slice(0, 6).map((p) => ({
        number: p.number,
        name: p.name,
        startTime: p.startTime,
        endTime: p.endTime,
        isDaytime: p.isDaytime,
        temperature: p.temperature ?? null,
        temperatureUnit: p.temperatureUnit ?? null,
        windSpeed: p.windSpeed ?? null,
        windDirection: p.windDirection ?? null,
        shortForecast: p.shortForecast ?? null,
        detailedForecast: p.detailedForecast ?? null,
        probabilityOfPrecipitation: p.probabilityOfPrecipitation?.value ?? null,
      })),
    };
    if (useCache) cacheSet(forecastCache, forecastUrl, fc, FORECAST_TTL_MS, now);
  }

  // Freshness is computed at RESPONSE time, not cache time: a cached
  // forecast's `updated` keeps aging honestly, and a missing/unparseable
  // timestamp is reported as unknown-stale rather than assumed fresh.
  const generatedMs = fc.generatedAt ? Date.parse(fc.generatedAt) : NaN;
  const forecastAgeMinutes = Number.isFinite(generatedMs)
    ? Math.max(0, Math.round((now - generatedMs) / 60000))
    : null;
  const stale = forecastAgeMinutes === null || forecastAgeMinutes * 60000 > FORECAST_STALE_MS;

  return {
    location: {
      zip: clean,
      place: points.place,
      state: points.state,
      latitude: geo.latitude,
      longitude: geo.longitude,
    },
    generatedAt: fc.generatedAt,
    forecastAgeMinutes,
    stale,
    periods: fc.periods,
    source: {
      provider: "National Weather Service",
      forecastUrl,
    },
  };
}

// ─── Web Search (DuckDuckGo Instant Answers) ───────────────────────

export interface WebSearchResult {
  query: string;
  /** Direct answer string, if DuckDuckGo returned one. */
  answer: string | null;
  /** Abstract summary + source URL, if available. */
  abstract: string | null;
  abstractSource: string | null;
  abstractUrl: string | null;
  /**
   * Topic picture for the abstract (DuckDuckGo `Image`, normalized to
   * an absolute https URL) + its heading as alt text. Null when the
   * instant answer carries no image — callers must not invent one.
   */
  image?: string | null;
  imageAlt?: string | null;
  /** Related topics (capped). */
  relatedTopics: Array<{ text: string; url?: string }>;
  /**
   * Lite-endpoint result hits — populated only when Instant Answers
   * returned nothing. Real parsed titles/snippets/URLs; never invented.
   */
  results: Array<{ title: string; url: string | null; snippet: string | null }>;
  /** Which endpoint produced data: instant API, lite fallback, or neither. */
  via: "instant" | "lite" | "bing" | "none";
  /** True when no instant answer was found (truthful empty state). */
  empty: boolean;
  /**
   * Why the lite fallback produced nothing, when it ran and failed or
   * was challenged (bot-check page, network error, unparseable page).
   * Null when lite was not attempted or returned results. Recorded so
   * an empty fallback is never indistinguishable from a failed one in
   * logs and audit records.
   */
  liteError: string | null;
}

interface DuckDuckGoResponse {
  Abstract: string;
  AbstractText: string;
  AbstractSource: string;
  AbstractURL: string;
  Answer: string;
  AnswerType: string;
  Heading?: string;
  Image?: string;
  ImageIsLogo?: number;
  Definition: string;
  RelatedTopics: Array<
    | { Text: string; FirstURL?: string }
    | { Topics?: Array<{ Text: string; FirstURL?: string }> }
  >;
}

/**
 * Real web search via the DuckDuckGo Instant Answer API (no API key).
 * Returns a truthful empty result when no instant answer exists — the
 * model must not invent results.
 */
export async function webSearch(
  query: string,
  opts: { dnsResolver?: DnsResolver } = {},
): Promise<WebSearchResult> {
  const q = String(query ?? "").trim();
  if (!q) {
    throw new SafeFetchError("Missing required input: query", "blocked");
  }
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
  const res = await safeFetch(url, {
    timeoutMs: 12_000,
    // DuckDuckGo Instant Answers may respond with any of these content types
    // even though the body is always JSON. Accept them all but still JSON.parse.
    acceptContentTypes: [
      "application/json",
      "application/x-javascript",
      "application/javascript",
      "text/javascript",
    ],
    dnsResolver: opts.dnsResolver,
  });
  if (!res.ok || !res.content) {
    throw new SafeFetchError(`Web search failed (status ${res.status})`, "network");
  }
  let ddg: DuckDuckGoResponse;
  try {
    ddg = JSON.parse(res.content) as DuckDuckGoResponse;
  } catch {
    throw new SafeFetchError("Malformed search response", "network");
  }

  const relatedTopics: Array<{ text: string; url?: string }> = [];
  for (const rt of ddg.RelatedTopics ?? []) {
    if (typeof rt === "object" && "Text" in rt && typeof rt.Text === "string") {
      relatedTopics.push({ text: rt.Text, url: rt.FirstURL });
    } else if (typeof rt === "object" && "Topics" in rt && Array.isArray(rt.Topics)) {
      for (const sub of rt.Topics) {
        if (sub && typeof sub.Text === "string") {
          relatedTopics.push({ text: sub.Text, url: sub.FirstURL });
        }
      }
    }
    if (relatedTopics.length >= 8) break;
  }

  const answer = ddg.Answer && ddg.Answer.length > 0 ? ddg.Answer : null;
  const abstract = ddg.AbstractText && ddg.AbstractText.length > 0 ? ddg.AbstractText : null;
  const abstractSource = ddg.AbstractSource && ddg.AbstractSource.length > 0 ? ddg.AbstractSource : null;
  const abstractUrl = ddg.AbstractURL && ddg.AbstractURL.length > 0 ? ddg.AbstractURL : null;
  // Topic picture: DDG returns a root-relative thumbnail path
  // ("/i/<hash>.jpg") for encyclopedic answers. Normalize to absolute
  // https; a logo is branding, not a topic picture, so it never rides.
  const rawImage = typeof ddg.Image === "string" ? ddg.Image.trim() : "";
  const image =
    rawImage && ddg.ImageIsLogo !== 1
      ? rawImage.startsWith("//")
        ? `https:${rawImage}`
        : rawImage.startsWith("/")
          ? `https://duckduckgo.com${rawImage}`
          : rawImage.startsWith("https://")
            ? rawImage
            : null
      : null;
  const imageAlt =
    image && typeof ddg.Heading === "string" && ddg.Heading.trim()
      ? ddg.Heading.trim()
      : null;
  let empty = !answer && !abstract && relatedTopics.length === 0;

  // Fallback: the Instant Answer API is encyclopedic — practical queries
  // (business hours, prices, current events) reliably return empty and the
  // caller falls through to a tool-less model that refuses (observed live:
  // "best buy hours" → generic refusal, a confirmed user-facing failure).
  // The keyless lite HTML endpoint returns real result snippets for the
  // same query; use it so the lane can report actual findings instead of
  // nothing.
  let results: WebSearchResult["results"] = [];
  let via: WebSearchResult["via"] = empty ? "none" : "instant";
  let liteError: string | null = null;
  if (empty) {
    try {
      results = await liteDuckDuckGo(q, opts);
      if (results.length > 0) {
        via = "lite";
        empty = false;
      }
    } catch (err) {
      // Lite is best-effort — a failure leaves the truthful empty state —
      // but it is NOT silent: the reason is recorded on the payload (and
      // from there into callers' audit records) so an empty fallback can
      // never again masquerade as a successful zero-result search.
      liteError = err instanceof Error ? err.message : String(err);
    }
    if (results.length === 0) {
      // Second keyless fallback (Larry, 2026-12-11 "web things not
      // working right"): DuckDuckGo bot-checks some IPs outright
      // (HTTP 202 from Larry's PC, verified live), and with no Brave
      // key configured that left chat with NO working search at all.
      // Bing's HTML results answer from the same IP — parse the real
      // titles/snippets/destinations; never invent.
      try {
        results = await bingSearch(q, opts);
        if (results.length > 0) {
          via = "bing";
          empty = false;
        }
      } catch (err) {
        const bingError = err instanceof Error ? err.message : String(err);
        liteError = liteError ? `${liteError}; Bing fallback: ${bingError}` : bingError;
      }
    }
  }

  return { query: q, answer, abstract, abstractSource, abstractUrl, image, imageAlt, relatedTopics, results, via, empty, liteError };
}

/** Minimal HTML entity decoding for lite-endpoint text. */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#x2F;/g, "/");
}

/**
 * User-Agent the lite endpoint is queried with. DuckDuckGo serves its
 * bot-check challenge (HTTP 202, an "anomaly-modal" page with zero
 * results) to non-browser agents — verified live 2026-11-29 from a
 * datacenter IP: the previous "LiTT-CLI/0.1" UA received the challenge
 * page while a browser UA received HTTP 200 with real result links for
 * the same query ("Grand Haven State Park phone number"). The lite
 * endpoint only answers browser-shaped requests, so present one.
 */
const LITE_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** Markers of DuckDuckGo's bot-check challenge page (carries no results). */
const LITE_CHALLENGE_MARKERS = [
  "anomaly-modal",
  "Please complete the following challenge",
];

/**
 * DuckDuckGo lite HTML endpoint — real web result titles, snippets, and
 * destination URLs for queries the Instant Answer API cannot cover.
 * Parses the stable `result-link`/`result-snippet` markup; returns at
 * most `max` hits. Throws on network failure, on a bot-check challenge
 * response, and when the page yields no parseable results — the caller
 * (webSearch) records the reason on the payload's `liteError` field
 * instead of letting the failure pass as a silent empty.
 */
async function liteDuckDuckGo(
  q: string,
  opts: { dnsResolver?: DnsResolver } = {},
  max = 6,
): Promise<WebSearchResult["results"]> {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`;
  const res = await safeFetch(url, {
    timeoutMs: 12_000,
    acceptContentTypes: ["text/html"],
    headers: { "User-Agent": LITE_BROWSER_USER_AGENT },
    dnsResolver: opts.dnsResolver,
  });
  if (!res.ok || !res.content) {
    throw new SafeFetchError(`Lite search failed (status ${res.status})`, "network");
  }
  const html = res.content;
  const titles = [...html.matchAll(/<a[^>]+href=['"]([^'"]+)['"][^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g)]
    .map((m) => ({ href: decodeEntities(m[1]), title: decodeEntities(m[2].replace(/<[^>]+>/g, "").trim()) }));
  const snippets = [...html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)]
    .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, "").trim()));
  if (titles.length === 0) {
    // No parseable results. DuckDuckGo answers suspected bots with a
    // challenge page (HTTP 202, or a 200 page carrying the challenge
    // markup) instead of results — that is a FAILURE of the fallback,
    // not an honest "no results", and it must stay visible as one.
    const challenged =
      res.status === 202 || LITE_CHALLENGE_MARKERS.some((m) => html.includes(m));
    throw new SafeFetchError(
      challenged
        ? `Lite search blocked by DuckDuckGo bot-check challenge (status ${res.status})`
        : `Lite search returned no parseable results (status ${res.status})`,
      "network",
    );
  }
  return titles.slice(0, max).map((t, i) => {
    // Result links route through /l/?uddg=<urlencoded> — decode the real
    // destination; a non-redirect href is used as-is.
    let url: string | null = null;
    const uddg = t.href.match(/[?&]uddg=([^&]+)/);
    if (uddg) {
      try { url = decodeURIComponent(uddg[1]); } catch { url = null; }
    } else if (t.href.startsWith("http")) {
      url = t.href;
    }
    return { title: t.title, url, snippet: snippets[i] ?? null };
  });
}


/**
 * Bing HTML search — second keyless fallback when DuckDuckGo lite is
 * bot-checked. Parses `b_algo` result blocks: title link (destination
 * carried base64url in the ck/a `u=a1...` parameter) and caption
 * snippet. Throws when no parseable results — recorded by the caller.
 */
async function bingSearch(
  q: string,
  opts: { dnsResolver?: DnsResolver } = {},
  max = 6,
): Promise<WebSearchResult["results"]> {
  const first = await bingSearchOnce(q, opts, max);
  // Bing sometimes answers a natural-language query with an entity
  // page ("dog grooming prices in Spring Lake Michigan" -> Dog
  // Wikipedia, verified live 2026-12-11) while the filler-stripped
  // query returns the real local results. Retry stripped when the
  // top hits barely mention the query's content words.
  const words = q.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length > 3 && !["what", "where", "when", "with", "near", "tell", "about", "them", "please", "look", "find", "show", "give"].includes(w));
  const topText = first.slice(0, 3).map((r) => `${r.title} ${r.snippet ?? ""}`).join(" ").toLowerCase();
  const hits = words.filter((w) => topText.includes(w)).length;
  if (words.length >= 3 && hits < Math.ceil(words.length / 2)) {
    const stripped = q.replace(/\?+\s*$/, "").replace(/\b(in|at|the|a|an)\b/gi, " ").replace(/\s+/g, " ").trim();
    if (stripped && stripped.toLowerCase() !== q.toLowerCase()) {
      try {
        const retry = await bingSearchOnce(stripped, opts, max);
        if (retry.length > 0) {
          const rel = retry.filter((r) => {
            const text = `${r.title} ${r.snippet ?? ""}`.toLowerCase();
            return words.filter((w) => text.includes(w)).length >= Math.min(2, words.length);
          });
          if (rel.length > 0) return rel;
        }
      } catch { /* keep first results */ }
    }
  }
  // Never present off-topic entity results as the answer: keep only
  // hits mentioning at least two of the query's content words (or one
  // for short queries). An honest empty beats Dog Wikipedia for a
  // grooming-prices question.
  const relevant = first.filter((r) => {
    const text = `${r.title} ${r.snippet ?? ""}`.toLowerCase();
    return words.filter((w) => text.includes(w)).length >= Math.min(2, words.length);
  });
  if (relevant.length > 0) return relevant;
  // Filler-heavy phrasing ("puppies and tell me about them") must not
  // zero out real hits: keep results mentioning at least one content
  // word (2026-12-12 empty-lookup defect).
  return first.filter((r) => {
    const text = `${r.title} ${r.snippet ?? ""}`.toLowerCase();
    return words.some((w) => text.includes(w));
  });
}

async function bingSearchOnce(
  q: string,
  opts: { dnsResolver?: DnsResolver } = {},
  max = 6,
): Promise<WebSearchResult["results"]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&cc=US&mkt=en-US`;
  const res = await safeFetch(url, {
    timeoutMs: 12_000,
    acceptContentTypes: ["text/html"],
    headers: { "User-Agent": LITE_BROWSER_USER_AGENT },
    dnsResolver: opts.dnsResolver,
  });
  if (!res.ok || !res.content) {
    throw new SafeFetchError(`Bing search failed (status ${res.status})`, "network");
  }
  const html = res.content;
  // Only b_algo blocks are organic results — answer boxes and entity
  // cards also carry h2 links (a "Dog - Wikipedia" card led the list
  // for a grooming-prices query in live verification).
  const blocks = html.split(/class="b_algo"/).slice(1);
  const titles: Array<{ href: string; title: string }> = [];
  const snippets: Array<string | null> = [];
  for (const block of blocks) {
    const link = block.match(/<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const title = decodeEntities(link[2].replace(/<[^>]+>/g, "").trim());
    if (!title) continue;
    titles.push({ href: decodeEntities(link[1]), title });
    const cap = block.match(/class="b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/);
    snippets.push(cap ? decodeEntities(cap[1].replace(/<[^>]+>/g, "").trim()) : null);
  }
  if (titles.length === 0) {
    throw new SafeFetchError(`Bing search returned no parseable results (status ${res.status})`, "network");
  }
  return titles.slice(0, max).map((t, i) => {
    let url: string | null = null;
    const u = t.href.match(/[?&]u=a1([^&]+)/);
    if (u) {
      try {
        const decoded = Buffer.from(u[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        if (decoded.startsWith("http")) url = decoded;
      } catch { url = null; }
    } else if (t.href.startsWith("http") && !t.href.includes("bing.com/ck/")) {
      url = t.href;
    }
    return { title: t.title, url, snippet: snippets[i] ?? null };
  });
}

// ─── Tool Definitions + Handlers ───────────────────────────────────

const WEB_FETCH_DEF: ToolDefinition = {
  id: "web.fetch",
  name: "fetch",
  description:
    "Fetch the content of a public web URL (HTTP/HTTPS). Use this to retrieve " +
    "current external documentation, pages, or JSON APIs. SSRF-protected: " +
    "private/internal/metadata hosts are blocked. Returns the response body as text.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Absolute http(s) URL to fetch" },
    },
    required: ["url"],
  },
  readOnly: true,
};

const WEB_SEARCH_DEF: ToolDefinition = {
  id: "web.search",
  name: "search",
  description:
    "Search the public web for current information (news, docs, prices, status). " +
    "Use this when the answer depends on data that may have changed after the " +
    "model's training cutoff. Returns real results; truthful empty when none.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
    },
    required: ["query"],
  },
  readOnly: true,
};

const WEATHER_FORECAST_DEF: ToolDefinition = {
  id: "weather.forecast",
  name: "forecast",
  description:
    "Get a real current U.S. weather forecast for a 5-digit ZIP code from the " +
    "National Weather Service. Returns structured periods (today/tomorrow/...) " +
    "with temperature, conditions, wind, and precipitation probability. Use this " +
    "for any weather/forecast question — never answer weather from memory.",
  inputSchema: {
    type: "object",
    properties: {
      zip: { type: "string", description: "5-digit U.S. ZIP code" },
    },
    required: ["zip"],
  },
  readOnly: true,
};

const REALTIME_META: ToolMetadata = {
  projectScoped: false,
  mutating: false,
  readOnly: true,
};

const webFetchHandler: ToolHandler = async (_ctx, args) => {
  const url = typeof args.url === "string" ? args.url : "";
  if (!url) {
    return { status: "failed", success: false, message: "Missing required arg: url", data: {} };
  }
  try {
    const res = await safeFetch(url);
    return {
      status: "success",
      success: true,
      message: `Fetched ${res.url} — ${res.status} (${res.bytes} bytes${res.truncated ? ", truncated" : ""})`,
      data: {
        url: res.url,
        status: res.status,
        contentType: res.contentType,
        content: res.content,
        bytes: res.bytes,
        truncated: res.truncated,
      },
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : String(err),
      data: { url },
    };
  }
};

const webSearchHandler: ToolHandler = async (_ctx, args) => {
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) {
    return { status: "failed", success: false, message: "Missing required arg: query", data: {} };
  }
  try {
    const res = await webSearch(query);
    return {
      status: "success",
      success: true,
      message: res.empty
        ? `No instant answers found for "${query}"`
        : `Search results for "${query}"`,
      data: res as unknown as Record<string, unknown>,
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : String(err),
      data: { query },
    };
  }
};

const weatherForecastHandler: ToolHandler = async (_ctx, args) => {
  const zip = typeof args.zip === "string" ? args.zip : "";
  if (!zip) {
    return { status: "failed", success: false, message: "Missing required arg: zip", data: {} };
  }
  try {
    const res = await weatherForecast(zip);
    return {
      status: "success",
      success: true,
      message:
        `Forecast for ${res.location.place}, ${res.location.state} (${res.location.zip}) — ` +
        `${res.periods.length} period(s)` +
        (res.stale
          ? ` — STALE: NWS issuance ${res.generatedAt ?? "timestamp missing"} is missing or older than 24h`
          : res.generatedAt
            ? ` — issued ${res.generatedAt}`
            : ""),
      data: res as unknown as Record<string, unknown>,
    };
  } catch (err) {
    return {
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : String(err),
      data: { zip },
    };
  }
};

/**
 * Realtime tool entries, merged into the default ToolRegistry so every
 * surface using @litt/agent-core gets web.search / web.fetch /
 * weather.forecast. All three are read-only and require no credentials,
 * so the ExecutionGateway allows them for untrusted (model) callers
 * without a grant.
 */
export const REALTIME_TOOL_ENTRIES: Record<string, ToolEntry> = {
  "web.fetch": { definition: WEB_FETCH_DEF, handler: webFetchHandler, metadata: REALTIME_META },
  "web.search": { definition: WEB_SEARCH_DEF, handler: webSearchHandler, metadata: REALTIME_META },
  "weather.forecast": { definition: WEATHER_FORECAST_DEF, handler: weatherForecastHandler, metadata: REALTIME_META },
};

/** IDs of the realtime tools — useful for parity tests across surfaces. */
export const REALTIME_TOOL_IDS = ["web.fetch", "web.search", "weather.forecast"] as const;
