/**
 * Realtime internet capability — acceptance tests.
 *
 * Proves the shared realtime layer:
 *   - SSRF defense blocks private/internal/metadata/localhost/file://
 *   - safeFetch enforces timeout, size cap, redirect re-validation
 *   - weatherForecast returns structured NWS data (mocked upstream)
 *   - webSearch is truthful when empty (no invented results)
 *   - the default ToolRegistry exposes web.fetch/web.search/weather.forecast
 *   - tool handlers route errors truthfully (never blank)
 *
 * Uses node:test mock to stub global fetch, and the dnsResolver injection
 * seam on safeFetch/weatherForecast/webSearch to avoid real DNS. No real
 * network calls are made.
 */

import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import {
  safeFetch,
  assertSafeUrl,
  isPrivateIp,
  webSearch,
  weatherForecast,
  locationLocalTodayKey,
  selectForecastDayPeriods,
  clearRealtimeCaches,
  SafeFetchError,
  createDefaultRegistry,
  REALTIME_TOOL_IDS,
  type DnsResolver,
} from "../index.js";

// ─── Mock helpers ──────────────────────────────────────────────────

const originalFetch = globalThis.fetch;

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeTextResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain", ...headers } });
}

function makeRedirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

/** Install a fetch mock. Returns the mock.fn so tests can assert calls. */
function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): ReturnType<typeof mock.fn> {
  const fn = mock.fn(impl);
  globalThis.fetch = fn as unknown as typeof globalThis.fetch;
  return fn;
}

/** A fake resolver that returns the given public addresses. */
function publicResolver(addresses: string[] = ["93.184.216.34"]): DnsResolver {
  return async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
}

/** A fake resolver that returns a private address (SSRF probe). */
function privateResolver(privateIp = "10.0.0.5"): DnsResolver {
  return async () => [{ address: privateIp, family: privateIp.includes(":") ? 6 : 4 }];
}

/** A fake resolver that simulates DNS resolution failure. */
function failingResolver(): DnsResolver {
  return async () => { throw new Error("ENOTFOUND"); };
}

function restoreFetch(): void {
  globalThis.fetch = originalFetch;
}

// ─── isPrivateIp ───────────────────────────────────────────────────

describe("realtime — isPrivateIp", () => {
  it("blocks RFC1918, loopback, link-local, metadata, CGNAT", () => {
    assert.equal(isPrivateIp("10.0.0.1"), true);
    assert.equal(isPrivateIp("172.16.0.1"), true);
    assert.equal(isPrivateIp("172.31.255.255"), true);
    assert.equal(isPrivateIp("192.168.1.1"), true);
    assert.equal(isPrivateIp("127.0.0.1"), true);
    assert.equal(isPrivateIp("169.254.169.254"), true); // cloud metadata
    assert.equal(isPrivateIp("0.0.0.0"), true);
    assert.equal(isPrivateIp("100.64.0.1"), true); // CGNAT
    // 172.32 is NOT private
    assert.equal(isPrivateIp("172.32.0.1"), false);
  });

  it("allows public IPv4", () => {
    assert.equal(isPrivateIp("8.8.8.8"), false);
    assert.equal(isPrivateIp("1.1.1.1"), false);
    assert.equal(isPrivateIp("104.16.123.96"), false);
  });

  it("blocks IPv6 loopback/link-local/unique-local, allows public", () => {
    assert.equal(isPrivateIp("::1"), true);
    assert.equal(isPrivateIp("fe80::1"), true);
    assert.equal(isPrivateIp("fd12:3456::1"), true);
    assert.equal(isPrivateIp("fc00::1"), true);
    assert.equal(isPrivateIp("::ffff:127.0.0.1"), true); // v4-mapped loopback
    assert.equal(isPrivateIp("2606:4700:4700::1111"), false); // public (Cloudflare)
  });
});

// ─── assertSafeUrl ─────────────────────────────────────────────────

describe("realtime — assertSafeUrl (static checks, no DNS)", () => {
  it("blocks non-http(s) schemes", () => {
    assert.equal(assertSafeUrl("file:///etc/passwd").safe, false);
    assert.equal(assertSafeUrl("ftp://example.com/x").safe, false);
    assert.equal(assertSafeUrl("gopher://x").safe, false);
  });

  it("blocks localhost + .localhost", () => {
    assert.equal(assertSafeUrl("http://localhost/").safe, false);
    assert.equal(assertSafeUrl("http://app.localhost/").safe, false);
    assert.equal(assertSafeUrl("http://localhost.localdomain/").safe, false);
  });

  it("blocks private IP literals (v4 + v6)", () => {
    assert.equal(assertSafeUrl("http://127.0.0.1/").safe, false);
    assert.equal(assertSafeUrl("http://10.0.0.1/").safe, false);
    assert.equal(assertSafeUrl("http://192.168.1.1/").safe, false);
    assert.equal(assertSafeUrl("http://169.254.169.254/").safe, false);
    assert.equal(assertSafeUrl("http://[::1]/").safe, false);
  });

  it("blocks URLs with userinfo credentials", () => {
    assert.equal(assertSafeUrl("http://user:pass@example.com/").safe, false);
  });

  it("allows public http(s) URLs", () => {
    assert.equal(assertSafeUrl("https://example.com/").safe, true);
    assert.equal(assertSafeUrl("http://api.weather.gov/points/40,-90").safe, true);
    assert.equal(assertSafeUrl("https://api.duckduckgo.com/?q=test").safe, true);
  });

  it("rejects invalid URLs", () => {
    assert.equal(assertSafeUrl("not a url").safe, false);
    assert.equal(assertSafeUrl("http://").safe, false);
  });
});

// ─── safeFetch — SSRF + behavior ───────────────────────────────────

describe("realtime — safeFetch SSRF + behavior", () => {
  afterEach(restoreFetch);

  it("blocks a hostname that DNS-resolves to a private IP", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({ ok: true })));
    await assert.rejects(
      () => safeFetch("https://internal.example.com/", { dnsResolver: privateResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.equal((err as SafeFetchError).kind, "blocked");
        assert.match((err as Error).message, /private\/internal IP/);
        return true;
      },
    );
  });

  it("blocks a DNS resolution failure", async () => {
    await assert.rejects(
      () => safeFetch("https://nonexistent.invalid/", { dnsResolver: failingResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.equal((err as SafeFetchError).kind, "blocked");
        return true;
      },
    );
  });

  it("re-validates redirects through the SSRF pipeline (redirect to private blocked)", async () => {
    // First hop: public host → 302 redirect to http://127.0.0.1 (private).
    // 127.0.0.1 is an IP literal — assertSafeUrl catches it on the next hop.
    mockFetch((url: string) => {
      if (url.includes("example.com")) return Promise.resolve(makeRedirect("http://127.0.0.1/secret"));
      return Promise.resolve(makeJsonResponse({ leaked: true }));
    });
    await assert.rejects(
      () => safeFetch("https://example.com/", { dnsResolver: publicResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.equal((err as SafeFetchError).kind, "blocked");
        return true;
      },
    );
  });

  it("follows a safe redirect and returns the final body", async () => {
    mockFetch((url: string) => {
      if (url.includes("example.com/old")) return Promise.resolve(makeRedirect("https://example.com/new"));
      if (url.includes("example.com/new")) return Promise.resolve(makeTextResponse("final body"));
      throw new Error(`unexpected url ${url}`);
    });
    const res = await safeFetch("https://example.com/old", { dnsResolver: publicResolver() });
    assert.equal(res.status, 200);
    assert.equal(res.content, "final body");
    assert.equal(res.ok, true);
  });

  it("enforces the response-size cap (truncation)", async () => {
    const big = "x".repeat(1024);
    mockFetch(() => Promise.resolve(makeTextResponse(big)));
    const res = await safeFetch("https://example.com/big", { maxBytes: 100, dnsResolver: publicResolver() });
    assert.equal(res.truncated, true);
    assert.ok(res.bytes <= 100);
  });

  it("enforces a timeout (AbortError → timeout kind)", async () => {
    // The mock must honor the abort signal — otherwise the never-resolving
    // promise hangs the test runner. Real fetch rejects on abort; the mock
    // replicates that by listening to init.signal.
    mockFetch((_url, init) => new Promise<Response>((_, reject) => {
      const signal = (init as RequestInit | undefined)?.signal;
      if (signal) {
        if (signal.aborted) reject(new DOMException("aborted", "AbortError"));
        else signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }
    }));
    await assert.rejects(
      () => safeFetch("https://example.com/slow", { timeoutMs: 50, dnsResolver: publicResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.equal((err as SafeFetchError).kind, "timeout");
        return true;
      },
    );
  });

  it("returns content + metadata for a normal public fetch", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({ hello: "world" })));
    const res = await safeFetch("https://example.com/api", { dnsResolver: publicResolver() });
    assert.equal(res.status, 200);
    assert.match(res.contentType, /application\/json/);
    assert.match(res.content, /hello/);
  });
});

// ─── weatherForecast (mocked upstream) ─────────────────────────────

describe("realtime — weatherForecast", () => {
  afterEach(() => {
    restoreFetch();
    // The forecast pipeline caches geocode/points/forecast per process —
    // every test must start from a cold cache or a prior test's mock
    // data would leak into the next assertion.
    clearRealtimeCaches();
  });

  function mockWeatherUpstream(): void {
    mockFetch((url: string) => {
      if (url.startsWith("https://api.zippopotam.us/us/")) {
        return Promise.resolve(makeJsonResponse({
          "post code": "49456",
          places: [{ latitude: "43.1264", longitude: "-86.1718", "place name": "Spring Lake", "state abbreviation": "MI" }],
        }));
      }
      if (url.includes("api.weather.gov/points/")) {
        return Promise.resolve(makeJsonResponse({
          properties: { forecast: "https://api.weather.gov/gridbox/GRR/40,60/forecast" },
        }, 200, { "content-type": "application/geo+json" }));
      }
      if (url.includes("api.weather.gov/gridbox/")) {
        return Promise.resolve(makeJsonResponse({
          updated: "2026-08-20T10:00:00+00:00",
          properties: {
            periods: [
              {
                number: 1, name: "Today", startTime: "2026-08-20T10:00:00-04:00", endTime: "2026-08-20T18:00:00-04:00",
                isDaytime: true, temperature: 78, temperatureUnit: "F", windSpeed: "10 mph", windDirection: "SW",
                shortForecast: "Sunny", detailedForecast: "Sunny, with a high near 78.",
                probabilityOfPrecipitation: { value: 5 },
              },
              {
                number: 2, name: "Tonight", startTime: "2026-08-20T18:00:00-04:00", endTime: "2026-08-21T06:00:00-04:00",
                isDaytime: false, temperature: 62, temperatureUnit: "F", windSpeed: "5 mph", windDirection: "S",
                shortForecast: "Mostly Clear", detailedForecast: "Mostly clear, with a low around 62.",
                probabilityOfPrecipitation: { value: 0 },
              },
              {
                number: 3, name: "Tomorrow", startTime: "2026-08-21T10:00:00-04:00", endTime: "2026-08-21T18:00:00-04:00",
                isDaytime: true, temperature: 81, temperatureUnit: "F", windSpeed: "8 mph", windDirection: "W",
                shortForecast: "Partly Sunny", detailedForecast: "Partly sunny, with a high near 81.",
                probabilityOfPrecipitation: { value: 20 },
              },
            ],
          },
        }, 200, { "content-type": "application/geo+json" }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  it("returns structured NWS forecast for a valid ZIP", async () => {
    mockWeatherUpstream();
    const res = await weatherForecast("49456", { dnsResolver: publicResolver() });
    assert.equal(res.location.zip, "49456");
    assert.equal(res.location.place, "Spring Lake");
    assert.equal(res.location.state, "MI"); // NWS relativeLocation; points URL asserted Michigan coords
    assert.equal(res.source.provider, "National Weather Service");
    assert.ok(res.periods.length >= 3);
    const tomorrow = res.periods.find((p) => p.name === "Tomorrow");
    assert.ok(tomorrow, "expected a Tomorrow period");
    assert.equal(tomorrow!.temperature, 81);
    assert.equal(tomorrow!.temperatureUnit, "F");
    assert.equal(tomorrow!.probabilityOfPrecipitation, 20);
    assert.equal(res.generatedAt, "2026-08-20T10:00:00+00:00");
  });

  it("rejects an invalid ZIP (not 5 digits)", async () => {
    await assert.rejects(() => weatherForecast("abc"), SafeFetchError);
    await assert.rejects(() => weatherForecast("123456"), SafeFetchError);
  });

  it("fails safely when the geocoder returns no places", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({ "post code": "00000", places: [] })));
    await assert.rejects(
      () => weatherForecast("00000", { dnsResolver: publicResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.match((err as Error).message, /No location found/);
        return true;
      },
    );
  });

  it("fails safely on a malformed NWS forecast (no periods)", async () => {
    mockFetch((url: string) => {
      if (url.startsWith("https://api.zippopotam.us/")) {
        return Promise.resolve(makeJsonResponse({
          "post code": "49456",
          places: [{ latitude: "43.1", longitude: "-86.1", "place name": "Spring Lake", "state abbreviation": "MI" }],
        }));
      }
      if (url.includes("/points/")) {
        return Promise.resolve(makeJsonResponse({ properties: { forecast: "https://api.weather.gov/gridbox/X/1,1/forecast" } }, 200, { "content-type": "application/geo+json" }));
      }
      return Promise.resolve(makeJsonResponse({ updated: "x", properties: { periods: [] } }, 200, { "content-type": "application/geo+json" }));
    });
    await assert.rejects(
      () => weatherForecast("49456", { dnsResolver: publicResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.match((err as Error).message, /no periods/);
        return true;
      },
    );
  });

  it("serves a repeat lookup entirely from cache — zero upstream fetches", async () => {
    // First call: geocode + points + forecast (3 fetches). Second call
    // inside the TTL: every layer is cached, so the repeat lookup costs
    // zero upstream requests. This is the latency win the cache exists
    // for — measured by fetch-call count, not wall clock.
    const fetchMock = mock.fn((url: string) => {
      if (url.startsWith("https://api.zippopotam.us/us/")) {
        return Promise.resolve(makeJsonResponse({
          "post code": "49456",
          places: [{ latitude: "43.1264", longitude: "-86.1718", "place name": "Spring Lake", "state abbreviation": "MI" }],
        }));
      }
      if (url.includes("api.weather.gov/points/")) {
        return Promise.resolve(makeJsonResponse({
          properties: { forecast: "https://api.weather.gov/gridbox/GRR/40,60/forecast" },
        }, 200, { "content-type": "application/geo+json" }));
      }
      if (url.includes("api.weather.gov/gridbox/")) {
        return Promise.resolve(makeJsonResponse({
          updated: new Date().toISOString(),
          properties: { periods: [{ number: 1, name: "Today", startTime: "2026-12-05T10:00:00-05:00", endTime: "2026-12-05T18:00:00-05:00", isDaytime: true, temperature: 30, temperatureUnit: "F", windSpeed: "5 mph", windDirection: "NW", shortForecast: "Sunny", detailedForecast: "Sunny.", probabilityOfPrecipitation: { value: 0 } }] },
        }, 200, { "content-type": "application/geo+json" }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await weatherForecast("49456", { dnsResolver: publicResolver() });
    const afterFirst = fetchMock.mock.calls.length;
    assert.equal(afterFirst, 3, "cold cache should cost 3 fetches");

    const second = await weatherForecast("49456", { dnsResolver: publicResolver() });
    assert.equal(fetchMock.mock.calls.length, afterFirst, "warm cache should cost zero additional fetches");
    assert.equal(second.location.zip, "49456");
    assert.equal(second.stale, false);
  });

  it("flags stale forecasts — generatedAt older than 24h", async () => {
    mockFetch((url: string) => {
      if (url.startsWith("https://api.zippopotam.us/us/")) {
        return Promise.resolve(makeJsonResponse({
          "post code": "49456",
          places: [{ latitude: "43.1", longitude: "-86.1", "place name": "Spring Lake", "state abbreviation": "MI" }],
        }));
      }
      if (url.includes("/points/")) {
        return Promise.resolve(makeJsonResponse({ properties: { forecast: "https://api.weather.gov/gridbox/X/1,1/forecast" } }, 200, { "content-type": "application/geo+json" }));
      }
      return Promise.resolve(makeJsonResponse({
        // Real NWS shape: issuance lives in properties.updateTime, NOT a
        // top-level `updated` field.
        properties: {
          updateTime: "2020-01-01T00:00:00+00:00", // ancient issuance
          periods: [{ number: 1, name: "Today", startTime: "2020-01-01T10:00:00-05:00", endTime: "2020-01-01T18:00:00-05:00", isDaytime: true, temperature: 30, temperatureUnit: "F", windSpeed: "5 mph", windDirection: "NW", shortForecast: "Sunny", detailedForecast: "Sunny.", probabilityOfPrecipitation: { value: 0 } }],
        },
      }, 200, { "content-type": "application/geo+json" }));
    });
    const res = await weatherForecast("49456", { dnsResolver: publicResolver() });
    assert.equal(res.stale, true);
    assert.ok(res.forecastAgeMinutes !== null && res.forecastAgeMinutes > 24 * 60);
  });

  it("flags missing generatedAt as stale — unverifiable is not fresh", async () => {
    mockFetch((url: string) => {
      if (url.startsWith("https://api.zippopotam.us/us/")) {
        return Promise.resolve(makeJsonResponse({
          "post code": "49456",
          places: [{ latitude: "43.1", longitude: "-86.1", "place name": "Spring Lake", "state abbreviation": "MI" }],
        }));
      }
      if (url.includes("/points/")) {
        return Promise.resolve(makeJsonResponse({ properties: { forecast: "https://api.weather.gov/gridbox/X/1,1/forecast" } }, 200, { "content-type": "application/geo+json" }));
      }
      return Promise.resolve(makeJsonResponse({
        // no `updated` field at all
        properties: { periods: [{ number: 1, name: "Today", startTime: "2026-12-05T10:00:00-05:00", endTime: "2026-12-05T18:00:00-05:00", isDaytime: true, temperature: 30, temperatureUnit: "F", windSpeed: "5 mph", windDirection: "NW", shortForecast: "Sunny", detailedForecast: "Sunny.", probabilityOfPrecipitation: { value: 0 } }] },
      }, 200, { "content-type": "application/geo+json" }));
    });
    const res = await weatherForecast("49456", { dnsResolver: publicResolver() });
    assert.equal(res.generatedAt, null);
    assert.equal(res.forecastAgeMinutes, null);
    assert.equal(res.stale, true);
  });
});

// ─── weatherForecast: resolved location + Open-Meteo fallback ──────

describe("realtime — weatherForecast consolidated locations", () => {
  afterEach(() => {
    restoreFetch();
    clearRealtimeCaches();
  });

  it("accepts resolved lat/lon directly (NWS primary, no ZIP geocode step)", async () => {
    const urls: string[] = [];
    mockFetch((url: string) => {
      urls.push(url);
      if (url.includes("api.weather.gov/points/")) {
        return Promise.resolve(makeJsonResponse({
          properties: {
            forecast: "https://api.weather.gov/gridbox/GRR/40,60/forecast",
            relativeLocation: { properties: { city: "Spring Lake", state: "MI" } },
          },
        }, 200, { "content-type": "application/geo+json" }));
      }
      return Promise.resolve(makeJsonResponse({
        properties: {
          updateTime: "2026-12-25T10:00:00+00:00",
          periods: [{
            number: 1, name: "Today", startTime: "2026-12-25T06:00:00-05:00",
            endTime: "2026-12-25T18:00:00-05:00", isDaytime: true, temperature: 35,
            temperatureUnit: "F", windSpeed: "10 mph", windDirection: "W",
            shortForecast: "Cloudy", detailedForecast: "Cloudy.",
            probabilityOfPrecipitation: { value: 10 },
          }],
        },
      }, 200, { "content-type": "application/geo+json" }));
    });
    const res = await weatherForecast(
      { latitude: 43.1264, longitude: -86.1718, place: "Spring Lake", state: "MI", zip: "49456" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.provider, "nws");
    assert.equal(res.source.provider, "National Weather Service");
    assert.equal(res.location.place, "Spring Lake");
    assert.ok(res.checkedAt, "freshness stamp present");
    assert.equal(urls.some((u) => u.includes("zippopotam")), false);
  });

  it("falls back internally to Open-Meteo for non-US locations", async () => {
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({
          results: [{ name: "Paris", latitude: 48.85, longitude: 2.35, country: "France", country_code: "FR", admin1: "Ile-de-France" }],
        }));
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        return Promise.resolve(makeJsonResponse({
          current: { time: "2026-12-25T13:00", temperature_2m: 8, wind_speed_10m: 12, wind_direction_10m: 240, weather_code: 3, is_day: 1 },
          daily: {
            time: ["2026-12-25", "2026-12-26"],
            temperature_2m_max: [9, 10], temperature_2m_min: [3, 4],
            weather_code: [3, 61], precipitation_probability_max: [20, 60],
            wind_speed_10m_max: [15, 18],
          },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await weatherForecast(
      { city: "Paris", country: "France" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.provider, "open-meteo");
    assert.equal(res.source.provider, "Open-Meteo");
    assert.equal(res.location.place, "Paris");
    assert.ok(res.periods.some((p) => p.name === "Today"));
    assert.ok(res.periods.some((p) => p.name === "Tomorrow"));
    assert.ok(res.checkedAt, "freshness stamp present");
  });
});

// ─── webSearch (mocked upstream) ───────────────────────────────────

describe("realtime — webSearch", () => {
  afterEach(restoreFetch);

  it("returns structured results when DuckDuckGo has an abstract", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({
      AbstractText: "TypeScript is a typed superset of JavaScript.",
      AbstractSource: "Wikipedia",
      AbstractURL: "https://en.wikipedia.org/wiki/TypeScript",
      Answer: "",
      RelatedTopics: [{ Text: "TS handbook", FirstURL: "https://www.typescriptlang.org/docs/" }],
    })));
    const res = await webSearch("typescript", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.abstract, "TypeScript is a typed superset of JavaScript.");
    assert.equal(res.abstractSource, "Wikipedia");
    assert.equal(res.abstractUrl, "https://en.wikipedia.org/wiki/TypeScript");
    assert.ok(res.relatedTopics.length >= 1);
  });

  it("is truthful when no instant answer exists (empty=true, no invented data)", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({
      AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
    })));
    const res = await webSearch("some obscure nonsense query xyzzy", { dnsResolver: publicResolver() });
    assert.equal(res.empty, true);
    assert.equal(res.answer, null);
    assert.equal(res.abstract, null);
    assert.equal(res.relatedTopics.length, 0);
  });

  it("falls back to the lite endpoint when instant answers are empty", async () => {
    // Observed failure: practical queries ("best buy hours") return an
    // empty Instant Answer and the caller fell through to a tool-less
    // model refusal. The lite endpoint returns real result snippets.
    const liteHtml = `
      <table>
        <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.bestbuy.com%2Fsite%2Fstore-locator&amp;rut=abc" class='result-link'>Best Buy Store Locator</a></td></tr>
        <tr><td class='result-snippet'>Find stores and view store hours, directions, and events.</td></tr>
        <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fhours&amp;rut=def" class='result-link'>Hours Page</a></td></tr>
        <tr><td class='result-snippet'>Store hours and locations.</td></tr>
      </table>`;
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.resolve(new Response(liteHtml, { status: 200, headers: { "content-type": "text/html" } }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("best buy hours", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.via, "lite");
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].title, "Best Buy Store Locator");
    assert.equal(res.results[0].url, "https://www.bestbuy.com/site/store-locator");
    assert.match(res.results[0].snippet ?? "", /store hours/i);
  });

  it("stays truthfully empty when the lite fallback also fails", async () => {
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.reject(new Error("connection reset"));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("unanswerable xyzzy", { dnsResolver: publicResolver() });
    assert.equal(res.empty, true);
    assert.equal(res.via, "none");
    assert.equal(res.results.length, 0);
  });

  it("records WHY the lite fallback failed instead of staying silent", async () => {
    // Regression (production, 2026-11-29): the lite call sat inside a
    // silent catch — every lite failure (bot-check, timeout, reset)
    // audited as a successful zero-result search. The reason must ride
    // the payload so callers can log it.
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.reject(new Error("connection reset"));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("unanswerable xyzzy", { dnsResolver: publicResolver() });
    assert.equal(res.empty, true);
    assert.equal(res.via, "none");
    assert.match(res.liteError ?? "", /connection reset/);
  });

  it("sends a browser User-Agent to the lite endpoint", async () => {
    // DuckDuckGo serves its bot-check challenge to non-browser agents
    // (verified live 2026-11-29: the old "LiTT-CLI/0.1" UA got HTTP 202
    // with zero results). The lite request must look like a browser.
    let liteInit: RequestInit | undefined;
    mockFetch((url, init) => {
      if (url.includes("lite.duckduckgo.com")) {
        liteInit = init;
        return Promise.resolve(new Response("<html><body>no results</body></html>", {
          status: 200, headers: { "content-type": "text/html" },
        }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    await webSearch("best buy hours", { dnsResolver: publicResolver() });
    const headers = (liteInit?.headers ?? {}) as Record<string, string>;
    const ua = headers["User-Agent"] ?? headers["user-agent"] ?? "";
    assert.match(ua, /Mozilla\/5\.0/);
    assert.doesNotMatch(ua, /LiTT-CLI/);
  });

  it("treats a DuckDuckGo bot-check challenge (HTTP 202) as a recorded lite failure", async () => {
    // The live 2026-11-29 challenge page: HTTP 202, anomaly-modal
    // markup, "Please complete the following challenge", zero results.
    // It must surface as a failure reason — never as silent empty.
    const challengeHtml = `
      <html><body>
        <div class="anomaly-modal">
          <p>Unfortunately, bots use DuckDuckGo too.</p>
          <p>Please complete the following challenge to confirm this search was made by a human.</p>
        </div>
      </body></html>`;
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.resolve(new Response(challengeHtml, {
          status: 202, headers: { "content-type": "text/html" },
        }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("Grand Haven State Park phone number", { dnsResolver: publicResolver() });
    assert.equal(res.empty, true);
    assert.equal(res.via, "none");
    assert.equal(res.results.length, 0);
    assert.match(res.liteError ?? "", /bot-check challenge/);
    assert.match(res.liteError ?? "", /202/);
  });

  it("treats a 200 challenge page with no result links as a recorded lite failure", async () => {
    const challengeHtml = `
      <html><body>
        <div class="anomaly-modal">
          <p>Please complete the following challenge to confirm this search was made by a human.</p>
        </div>
      </body></html>`;
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.resolve(new Response(challengeHtml, {
          status: 200, headers: { "content-type": "text/html" },
        }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("Grand Haven State Park phone number", { dnsResolver: publicResolver() });
    assert.equal(res.empty, true);
    assert.match(res.liteError ?? "", /bot-check challenge/);
  });

  it("returns usable lite results WITH source URLs for a practical query", async () => {
    // The acceptance shape: a business phone number the Instant Answer
    // API cannot answer. The lite hits — real titles, destination URLs,
    // and the number in a snippet — are the fallback's usable output.
    const liteHtml = `
      <table>
        <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.michigan.gov%2FdNR%2Fplaces%2Fstate-parks%2Fgrand-haven&amp;rut=abc" class='result-link'>Grand Haven State Park - Michigan DNR</a></td></tr>
        <tr><td class='result-snippet'>Phone: 616-847-1309. 1001 S Harbor Dr, Grand Haven, MI 49417.</td></tr>
        <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fgrand-haven&amp;rut=def" class='result-link'>Grand Haven State Park Campground</a></td></tr>
        <tr><td class='result-snippet'>Reservations and park information.</td></tr>
      </table>`;
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.resolve(new Response(liteHtml, { status: 200, headers: { "content-type": "text/html" } }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("Grand Haven State Park phone number", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.via, "lite");
    assert.equal(res.liteError, null);
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].title, "Grand Haven State Park - Michigan DNR");
    assert.equal(res.results[0].url, "https://www.michigan.gov/dNR/places/state-parks/grand-haven");
    assert.match(res.results[0].snippet ?? "", /616-847-1309/);
  });

  it("falls back to Bing when DuckDuckGo lite is bot-checked", async () => {
    // Larry, 2026-12-11: DDG lite returns HTTP 202 from his PC and no
    // Brave key is configured locally, so chat search returned nothing.
    const dest = Buffer.from("https://www.yelp.com/search?cflt=groomer&find_loc=Spring+Lake", "utf8")
      .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const bingHtml = `<html><body><ol><li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;u=a1${dest}&amp;ntb=1">Best Pet Groomers near Spring Lake - Yelp</a></h2><div class="b_caption"><p>Grooming services and prices near Spring Lake, MI.</p></div></li></ol></body></html>`;
    mockFetch((url) => {
      if (url.includes("lite.duckduckgo.com")) {
        return Promise.resolve(new Response("<div class=\"anomaly-modal\">challenge</div>", {
          status: 202, headers: { "content-type": "text/html" },
        }));
      }
      if (url.includes("bing.com/search")) {
        return Promise.resolve(new Response(bingHtml, {
          status: 200, headers: { "content-type": "text/html" },
        }));
      }
      return Promise.resolve(makeJsonResponse({
        AbstractText: "", AbstractSource: "", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("dog grooming prices Spring Lake Michigan", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.via, "bing");
    assert.equal(res.results.length, 1);
    assert.match(res.results[0].url ?? "", /yelp\.com/);
    assert.match(res.results[0].snippet ?? "", /Spring Lake/);
  });

  it("does not call the lite endpoint when an instant answer exists", async () => {
    const fn = mockFetch((url) => {
      assert.ok(!url.includes("lite.duckduckgo.com"), "lite endpoint must not be fetched");
      return Promise.resolve(makeJsonResponse({
        AbstractText: "Has an answer", AbstractSource: "S", AbstractURL: "", Answer: "", RelatedTopics: [],
      }));
    });
    const res = await webSearch("answerable", { dnsResolver: publicResolver() });
    assert.equal(res.via, "instant");
    assert.equal(res.results.length, 0);
    assert.equal(fn.mock.callCount(), 1);
  });

  it("rejects an empty query", async () => {
    await assert.rejects(() => webSearch(""), SafeFetchError);
    await assert.rejects(() => webSearch("   "), SafeFetchError);
  });

  it("accepts DuckDuckGo application/x-javascript content-type (valid JSON body)", async () => {
    // DuckDuckGo Instant Answers sometimes responds with
    // content-type: application/x-javascript even though the body is JSON.
    // The fix accepts this content type but still JSON.parse the body.
    mockFetch(() => Promise.resolve(makeJsonResponse({
      AbstractText: "Test answer",
      AbstractSource: "TestSource",
      AbstractURL: "https://example.com/test",
      Answer: "",
      RelatedTopics: [],
    }, 200, { "content-type": "application/x-javascript" })));
    const res = await webSearch("test query", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.abstract, "Test answer");
  });

  it("accepts DuckDuckGo application/javascript content-type (valid JSON body)", async () => {
    mockFetch(() => Promise.resolve(makeJsonResponse({
      AbstractText: "JS content type test",
      AbstractSource: "TestSource",
      AbstractURL: "https://example.com/js",
      Answer: "",
      RelatedTopics: [],
    }, 200, { "content-type": "application/javascript" })));
    const res = await webSearch("js content type", { dnsResolver: publicResolver() });
    assert.equal(res.empty, false);
    assert.equal(res.abstract, "JS content type test");
  });

  it("rejects malformed/non-JSON body even with accepted content-type", async () => {
    mockFetch(() => Promise.resolve(new Response("not valid json {{{", {
      status: 200,
      headers: { "content-type": "application/x-javascript" },
    })));
    await assert.rejects(
      () => webSearch("malformed test", { dnsResolver: publicResolver() }),
      (err: unknown) => {
        assert.ok(err instanceof SafeFetchError);
        assert.match((err as Error).message, /Malformed/);
        return true;
      },
    );
  });
});

// ─── Default ToolRegistry parity ───────────────────────────────────

describe("realtime — default ToolRegistry parity", () => {
  it("exposes web.fetch, web.search, weather.forecast in the default registry", () => {
    const registry = createDefaultRegistry();
    const ids = registry.list().map((t) => t.id);
    for (const id of REALTIME_TOOL_IDS) {
      assert.ok(ids.includes(id), `default registry should include ${id}`);
      const entry = registry.get(id);
      assert.ok(entry, `${id} should have an entry`);
      assert.equal(entry!.metadata.readOnly, true, `${id} must be read-only`);
      assert.equal(entry!.metadata.mutating, false, `${id} must be non-mutating`);
    }
  });

  it("weather.forecast handler returns a truthful error on bad ZIP (no blank result)", async () => {
    const registry = createDefaultRegistry();
    const ctx = { cwd: ".", projectId: null, userId: null, shell: { execute: async () => ({ ok: true }) } as never };
    const res = await registry.execute("weather.forecast", ctx, { zip: "nope" });
    assert.equal(res.status, "failed");
    assert.equal(res.success, false);
    assert.ok(res.message.length > 0, "error must not be blank");
    assert.match(res.message, /ZIP/);
  });

  it("web.fetch handler returns a truthful SSRF block for localhost", async () => {
    const registry = createDefaultRegistry();
    const ctx = { cwd: ".", projectId: null, userId: null, shell: { execute: async () => ({ ok: true }) } as never };
    const res = await registry.execute("web.fetch", ctx, { url: "http://localhost/admin" });
    assert.equal(res.status, "failed");
    assert.equal(res.success, false);
    assert.ok(res.message.length > 0);
    assert.match(res.message, /Blocked/);
  });

  it("web.search handler returns a truthful error on missing query", async () => {
    const registry = createDefaultRegistry();
    const ctx = { cwd: ".", projectId: null, userId: null, shell: { execute: async () => ({ ok: true }) } as never };
    const res = await registry.execute("web.search", ctx, {});
    assert.equal(res.status, "failed");
    assert.equal(res.success, false);
    assert.ok(res.message.length > 0);
  });
});

describe("realtime — region match (Greptile P1)", () => {
  afterEach(() => { restoreFetch(); clearRealtimeCaches(); });
  it("MI abbreviation matches Michigan, not the first same-name result", async () => {
    clearRealtimeCaches();
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Spring Lake", latitude: 40.1, longitude: -74.0, country: "United States", country_code: "US", admin1: "New Jersey" },
          { name: "Spring Lake", latitude: 43.1264, longitude: -86.1718, country: "United States", country_code: "US", admin1: "Michigan" },
        ]}));
      }
      if (url.includes("api.weather.gov/points/")) {
        assert.ok(url.includes("43.1264"), `points for Michigan coords, got ${url}`);
        return Promise.resolve(makeJsonResponse({ properties: {
          forecast: "https://api.weather.gov/gridbox/GRR/40,60/forecast",
          relativeLocation: { properties: { city: "Spring Lake", state: "MI" } },
        }}, 200, { "content-type": "application/geo+json" }));
      }
      return Promise.resolve(makeJsonResponse({ properties: { periods: [{
        number: 1, name: "Today", startTime: "2026-12-26T06:00:00-05:00",
        endTime: "2026-12-26T18:00:00-05:00", isDaytime: true, temperature: 35,
        temperatureUnit: "F", windSpeed: "10 mph", shortForecast: "Cloudy",
        probabilityOfPrecipitation: { value: 10 },
      }] }}, 200, { "content-type": "application/geo+json" }));
    });
    const res = await weatherForecast(
      { city: "Spring Lake", region: "MI", country: "US" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.location.state, "MI"); // NWS relativeLocation; points URL asserted Michigan coords
  });
});

// ─── Greptile weather threads (PR #1377) ───────────────────────────

describe("realtime — Greptile weather threads", () => {
  afterEach(() => { restoreFetch(); clearRealtimeCaches(); });

  const openMeteoDay = (over: Record<string, unknown> = {}) => ({
    utc_offset_seconds: 39600,
    timezone: "Australia/Sydney",
    current: { time: "2026-12-27T02:00", temperature_2m: 24, wind_speed_10m: 10, wind_direction_10m: 90, weather_code: 61, is_day: 0 },
    hourly: {
      time: ["2026-12-27T02:00", "2026-12-27T03:00"],
      temperature_2m: [24, 23], precipitation_probability: [80, 70],
      weather_code: [61, 63], wind_speed_10m: [10, 9], is_day: [0, 0],
    },
    daily: {
      time: ["2026-12-27", "2026-12-28", "2026-12-29"],
      temperature_2m_max: [29, 31, 27], temperature_2m_min: [21, 22, 20],
      weather_code: [61, 0, 3], precipitation_probability_max: [80, 0, 10],
      wind_speed_10m_max: [18, 12, 14],
    },
    ...over,
  });

  it("Sydney: Open-Meteo local timestamps carry the UTC offset and WMO codes", async () => {
    // 15:00 UTC on Dec 26 is already 02:00 Dec 27 in Sydney (AEDT, +11).
    // Open-Meteo returns naive local timestamps; without the offset the
    // day picker compared them against the UTC date, so "today" matched
    // no periods and "tomorrow" returned Sydney's current day.
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Sydney", latitude: -33.87, longitude: 151.21, country: "Australia", country_code: "AU", admin1: "New South Wales" },
        ]}));
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        return Promise.resolve(makeJsonResponse(openMeteoDay()));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await weatherForecast(
      { city: "Sydney", region: "NSW", country: "Australia" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.provider, "open-meteo");
    assert.equal(res.periods[0].startTime, "2026-12-27T02:00+11:00");
    assert.ok(res.periods.every((p) => p.startTime.endsWith("+11:00")), "every period carries the offset");
    // Rain must not be reported as clear (WMO 0) in structured data.
    assert.equal(res.periods[0].weatherCode, 61);
    assert.equal(res.periods.find((p) => p.name === "Today")?.weatherCode, 61);
    assert.equal(res.periods.find((p) => p.name === "Tomorrow")?.weatherCode, 0);
    assert.deepEqual(res.hourlyPeriods?.map((p) => p.weatherCode), [61, 63]);
    assert.ok(res.hourlyPeriods?.every((p) => p.startTime.endsWith("+11:00")));
  });

  it("Perth, WA, Australia matches Western Australia, not Washington", async () => {
    const forecastUrls: string[] = [];
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Perth", latitude: 56.4, longitude: -3.43, country: "United Kingdom", country_code: "GB", admin1: "Scotland" },
          { name: "Perth", latitude: -31.95, longitude: 115.86, country: "Australia", country_code: "AU", admin1: "Western Australia" },
        ]}));
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        forecastUrls.push(url);
        return Promise.resolve(makeJsonResponse(openMeteoDay({ utc_offset_seconds: 28800, timezone: "Australia/Perth" })));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await weatherForecast(
      { city: "Perth", region: "WA", country: "Australia" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.location.latitude, -31.95);
    assert.equal(res.location.state, "Western Australia");
    assert.ok(forecastUrls[0].includes("latitude=-31.95"), forecastUrls[0]);
  });

  it("WA with an explicit US country still means Washington (AU result refused)", async () => {
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Perth", latitude: -31.95, longitude: 115.86, country: "Australia", country_code: "AU", admin1: "Western Australia" },
        ]}));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    await assert.rejects(
      () => weatherForecast({ city: "Perth", region: "WA", country: "US" }, { dnsResolver: publicResolver() }),
      /refusing another place/,
    );
  });

  it("Toronto, ON, Canada matches Ontario", async () => {
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Toronto", latitude: 43.7, longitude: -79.42, country: "Canada", country_code: "CA", admin1: "Ontario" },
        ]}));
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        return Promise.resolve(makeJsonResponse(openMeteoDay({ utc_offset_seconds: -18000, timezone: "America/Toronto" })));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await weatherForecast(
      { city: "Toronto", region: "ON", country: "Canada" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.location.state, "Ontario");
    assert.ok(res.periods[0].startTime.endsWith("-05:00"), res.periods[0].startTime);
  });

  it("Toronto, ON with no country still matches Ontario", async () => {
    mockFetch((url: string) => {
      if (url.includes("geocoding-api.open-meteo.com")) {
        return Promise.resolve(makeJsonResponse({ results: [
          { name: "Toronto", latitude: 43.7, longitude: -79.42, country: "Canada", country_code: "CA", admin1: "Ontario" },
        ]}));
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        return Promise.resolve(makeJsonResponse(openMeteoDay({ utc_offset_seconds: -18000, timezone: "America/Toronto" })));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await weatherForecast(
      { city: "Toronto", region: "ON" },
      { dnsResolver: publicResolver() },
    );
    assert.equal(res.location.state, "Ontario");
  });
});

describe("realtime — location-local day selection", () => {
  const period = (startTime: string) => ({
    number: 1, name: "P", startTime, endTime: startTime, isDaytime: true,
    temperature: 20, temperatureUnit: "C", windSpeed: null, windDirection: null,
    shortForecast: null, detailedForecast: null, probabilityOfPrecipitation: null,
  });
  const sydneyNow = Date.parse("2026-12-26T15:00:00Z"); // 02:00 Dec 27 AEDT

  it("offset timestamps: today is the location's date, not the UTC date", () => {
    const periods = [
      period("2026-12-27T02:00+11:00"),
      period("2026-12-27T06:00+11:00"),
      period("2026-12-28T06:00+11:00"),
    ];
    assert.equal(locationLocalTodayKey(periods, sydneyNow), "2026-12-27");
    assert.equal(selectForecastDayPeriods(periods, 0, sydneyNow).length, 2);
    assert.deepEqual(
      selectForecastDayPeriods(periods, 1, sydneyNow).map((p) => p.startTime),
      ["2026-12-28T06:00+11:00"],
    );
  });

  it("naive local timestamps: first period's date is local today, not UTC", () => {
    const periods = [period("2026-12-27T02:00"), period("2026-12-28T06:00")];
    assert.equal(locationLocalTodayKey(periods, sydneyNow), "2026-12-27");
    assert.equal(selectForecastDayPeriods(periods, 0, sydneyNow).length, 1);
    assert.equal(selectForecastDayPeriods(periods, 1, sydneyNow).length, 1);
  });
});
