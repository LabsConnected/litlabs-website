import { describe, it, expect } from "vitest";
import {
  detectTimeIntent,
  resolveTimeZoneForPlace,
  computeZonedDateTime,
  formatTimeAnswer,
  isValidTimeZone,
} from "./time-tool";

/**
 * Deterministic current-time tool — the fix for the 2026-12-05
 * live-data accuracy failure, where "What time is it in London?"
 * was answered from a stale search snippet (~22 minutes off, with
 * mutually inconsistent sources) instead of being computed.
 * Every expectation here is a fixed-clock fixture: the same instant
 * must produce the same answer in every lane, forever.
 */

// The incident instant: 2026-12-05 23:01 UTC (6:01 PM EST).
const INCIDENT = new Date("2026-12-05T23:01:00.000Z");

describe("detectTimeIntent", () => {
  it("fires with a named place across phrasings", () => {
    expect(detectTimeIntent("What time is it in London right now?")).toEqual({ place: "London" });
    expect(detectTimeIntent("what time is it in london?")).toEqual({ place: "london" });
    expect(detectTimeIntent("What's the time in Tokyo?")).toEqual({ place: "Tokyo" });
    expect(detectTimeIntent("What is the current time in New York?")).toEqual({ place: "New York" });
    expect(detectTimeIntent("What's the date in Paris?")).toEqual({ place: "Paris" });
    expect(detectTimeIntent("current time in Grand Haven, Michigan")).toEqual({ place: "Grand Haven, Michigan" });
    expect(detectTimeIntent("time in London now")).toEqual({ place: "London" });
  });

  it("fires placeless for 'what time is it?'", () => {
    expect(detectTimeIntent("What time is it?")).toEqual({ place: null });
    expect(detectTimeIntent("What's the current time?")).toEqual({ place: null });
    expect(detectTimeIntent("what day is it")).toEqual({ place: null });
  });

  it("does not fire for schedules, openings, or durations", () => {
    expect(detectTimeIntent("What time does the store open?")).toBeNull();
    expect(detectTimeIntent("What time is the game on Saturday?")).toBeNull();
    expect(detectTimeIntent("What time should I leave for the airport?")).toBeNull();
    expect(detectTimeIntent("How much time does the build take?")).toBeNull();
    expect(detectTimeIntent("What time zone is London in?")).toBeNull();
  });

  it("does not fire for non-time questions", () => {
    expect(detectTimeIntent("What is the capital of France?")).toBeNull();
    expect(detectTimeIntent("What's the weather in London?")).toBeNull();
    expect(detectTimeIntent("Write me a song")).toBeNull();
    expect(detectTimeIntent("How do I fix this function?")).toBeNull();
  });
});

describe("computeZonedDateTime — fixed-clock fixtures", () => {
  it("computes the incident instant correctly across zones", () => {
    const london = computeZonedDateTime(INCIDENT, "Europe/London");
    expect(london.timeLabel).toBe("11:01 PM");
    expect(london.zoneAbbrev).toBe("GMT");
    expect(london.dateLabel).toBe("Saturday, December 5, 2026");
    expect(london.utcLabel).toBe("23:01 UTC");

    const paris = computeZonedDateTime(INCIDENT, "Europe/Paris");
    expect(paris.timeLabel).toBe("12:01 AM");
    expect(paris.zoneAbbrev).toBe("CET");
    expect(paris.dateLabel).toBe("Sunday, December 6, 2026");

    const newYork = computeZonedDateTime(INCIDENT, "America/New_York");
    expect(newYork.timeLabel).toBe("6:01 PM");
    expect(newYork.zoneAbbrev).toBe("EST");

    // Southern hemisphere is a day ahead and in DST. (ICU has no
    // named short form for Sydney in either locale — the accurate
    // offset form is what the platform clock itself reports.)
    const sydney = computeZonedDateTime(INCIDENT, "Australia/Sydney");
    expect(sydney.timeLabel).toBe("10:01 AM");
    expect(sydney.zoneAbbrev).toBe("GMT+11");
    expect(sydney.dateLabel).toBe("Sunday, December 6, 2026");
  });

  it("handles the US spring-forward transition (Mar 8, 2026)", () => {
    const instant = new Date("2026-03-08T07:30:00.000Z");
    const ny = computeZonedDateTime(instant, "America/New_York");
    expect(ny.timeLabel).toBe("3:30 AM");
    expect(ny.zoneAbbrev).toBe("EDT");
    // London is still on GMT until Mar 29.
    const london = computeZonedDateTime(instant, "Europe/London");
    expect(london.timeLabel).toBe("7:30 AM");
    expect(london.zoneAbbrev).toBe("GMT");
  });

  it("handles the US fall-back transition (Nov 1, 2026)", () => {
    const instant = new Date("2026-11-01T06:30:00.000Z");
    const ny = computeZonedDateTime(instant, "America/New_York");
    expect(ny.timeLabel).toBe("1:30 AM");
    expect(ny.zoneAbbrev).toBe("EST");
    // London fell back a week earlier (Oct 25).
    const london = computeZonedDateTime(instant, "Europe/London");
    expect(london.timeLabel).toBe("6:30 AM");
    expect(london.zoneAbbrev).toBe("GMT");
  });

  it("handles the UK spring-forward transition (Mar 29, 2026)", () => {
    const instant = new Date("2026-03-29T01:30:00.000Z");
    const london = computeZonedDateTime(instant, "Europe/London");
    expect(london.timeLabel).toBe("2:30 AM");
    expect(london.zoneAbbrev).toBe("BST");
  });
});

describe("resolveTimeZoneForPlace", () => {
  const noGeocode = async () => [];

  it("resolves curated places without touching the geocoder", async () => {
    await expect(resolveTimeZoneForPlace("London", noGeocode)).resolves.toBe("Europe/London");
    await expect(resolveTimeZoneForPlace("Grand Haven, Michigan", noGeocode)).resolves.toBe("America/Detroit");
    await expect(resolveTimeZoneForPlace("eastern time", noGeocode)).resolves.toBe("America/New_York");
    await expect(resolveTimeZoneForPlace("Tokyo", noGeocode)).resolves.toBe("Asia/Tokyo");
  });

  it("resolves a timezone named directly", async () => {
    await expect(resolveTimeZoneForPlace("UTC", noGeocode)).resolves.toBe("UTC");
    await expect(resolveTimeZoneForPlace("Europe/London", noGeocode)).resolves.toBe("Europe/London");
  });

  it("falls back to the geocoder for unlisted places", async () => {
    const geocode = async () => [{ timezone: "Asia/Tokyo" }];
    await expect(resolveTimeZoneForPlace("Kyoto", geocode)).resolves.toBe("Asia/Tokyo");
  });

  it("claim 6: splits city + trailing region, comma or not, abbreviation or full name", async () => {
    // Geocoder mirroring Open-Meteo: the full phrase "Spring Lake
    // Michigan" returns nothing; "Spring Lake" returns NC first,
    // Michigan third. Only region-aware selection lands Detroit.
    const springLakes = async (city: string) =>
      city.toLowerCase() === "spring lake"
        ? [
            { timezone: "America/New_York", admin1: "North Carolina" },
            { timezone: "America/New_York", admin1: "New Jersey" },
            { timezone: "America/Detroit", admin1: "Michigan" },
          ]
        : [];
    await expect(
      resolveTimeZoneForPlace("Spring Lake Michigan", springLakes),
    ).resolves.toBe("America/Detroit");
    await expect(
      resolveTimeZoneForPlace("Spring Lake, MI", springLakes),
    ).resolves.toBe("America/Detroit");
    await expect(
      resolveTimeZoneForPlace("Spring Lake, mi", springLakes),
    ).resolves.toBe("America/Detroit");
    // Control: full-name comma form already worked.
    await expect(
      resolveTimeZoneForPlace("Spring Lake, Michigan", springLakes),
    ).resolves.toBe("America/Detroit");
    // Honesty: a stated region with no match never guesses another.
    await expect(
      resolveTimeZoneForPlace("Spring Lake, Texas", springLakes),
    ).resolves.toBeNull();
    await expect(
      resolveTimeZoneForPlace("Spring Lake Texas", springLakes),
    ).resolves.toBeNull();
  });

  it("returns null when nothing can resolve the place", async () => {
    await expect(resolveTimeZoneForPlace("Atlantis", noGeocode)).resolves.toBeNull();
    await expect(
      resolveTimeZoneForPlace("Atlantis", async () => [{ timezone: null }]),
    ).resolves.toBeNull();
    await expect(
      resolveTimeZoneForPlace("Atlantis", async () => {
        throw new Error("geocoder down");
      }),
    ).resolves.toBeNull();
  });
});

describe("formatTimeAnswer", () => {
  it("leads with the computed time and carries its provenance", () => {
    const text = formatTimeAnswer({
      placeLabel: "London",
      timeZone: "Europe/London",
      now: INCIDENT,
    });
    expect(text).toContain("The current time in London is 11:01 PM GMT");
    expect(text).toContain("Saturday, December 5, 2026");
    expect(text).toContain("Source: computed from the server clock (23:01 UTC)");
    expect(text).toContain("Europe/London");
  });
});

describe("isValidTimeZone", () => {
  it("accepts real zones and rejects non-zones", () => {
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("london")).toBe(false);
  });
});

describe("resolveTimeZoneForPlace — PR #1364 round 2 (country-aware)", () => {
  it("claim 1: 'Windsor, Ontario' geocodes the city, matches the province", async () => {
    const seen: string[] = [];
    const geocode = async (city: string) => {
      seen.push(city);
      return city === "Windsor"
        ? [
            { timezone: "Europe/London", admin1: "England", country: "United Kingdom" },
            { timezone: "America/Toronto", admin1: "Ontario", country: "Canada" },
          ]
        : [];
    };
    await expect(
      resolveTimeZoneForPlace("Windsor, Ontario", geocode),
    ).resolves.toBe("America/Toronto");
    expect(seen).toEqual(["Windsor"]);
  });

  it("claim 3: 'Perth, WA, AU' is Western Australia, never Washington or Scotland", async () => {
    const geocode = async (city: string) =>
      city === "Perth"
        ? [
            { timezone: "Europe/London", admin1: "Scotland", country: "United Kingdom" },
            { timezone: "Australia/Perth", admin1: "Western Australia", country: "Australia" },
          ]
        : [];
    await expect(
      resolveTimeZoneForPlace("Perth, WA, AU", geocode),
    ).resolves.toBe("Australia/Perth");
    // Control: bare Perth still resolves from the curated table.
    await expect(resolveTimeZoneForPlace("Perth", async () => [])).resolves.toBe(
      "Australia/Perth",
    );
  });

  it("a stated region overrides the curated city table ('London, Ontario')", async () => {
    const geocode = async (city: string) =>
      city === "London"
        ? [
            { timezone: "Europe/London", admin1: "England", country: "United Kingdom" },
            { timezone: "America/Toronto", admin1: "Ontario", country: "Canada" },
          ]
        : [];
    await expect(
      resolveTimeZoneForPlace("London, Ontario", geocode),
    ).resolves.toBe("America/Toronto");
    // Control: bare London still resolves from the table.
    await expect(resolveTimeZoneForPlace("London", async () => [])).resolves.toBe(
      "Europe/London",
    );
  });

  it("claim 2: unicode cities and ZIPs reach the geocoder intact", async () => {
    const seen: string[] = [];
    const geocode = async (city: string) => {
      seen.push(city);
      if (city === "Tromsø")
        return [{ timezone: "Europe/Oslo", admin1: "Troms", country: "Norway" }];
      if (city === "São Paulo")
        return [
          { timezone: "America/Sao_Paulo", admin1: "São Paulo", country: "Brazil" },
        ];
      if (city === "32501")
        return [
          { timezone: "America/Chicago", admin1: "Florida", country: "United States" },
        ];
      return [];
    };
    await expect(resolveTimeZoneForPlace("Tromsø", geocode)).resolves.toBe(
      "Europe/Oslo",
    );
    await expect(resolveTimeZoneForPlace("São Paulo", geocode)).resolves.toBe(
      "America/Sao_Paulo",
    );
    await expect(
      resolveTimeZoneForPlace("32501, Florida", geocode),
    ).resolves.toBe("America/Chicago");
    await expect(
      resolveTimeZoneForPlace("Florida 32501", geocode),
    ).resolves.toBe("America/Chicago");
    expect(seen).toEqual(["Tromsø", "São Paulo", "32501", "32501"]);
  });
});

describe("resolveTimeZoneForPlace — PR #1364 round 3 (code-to-code country)", () => {
  it("claim 2: 'Prague, CZ' matches the geocoder country_code, not only its name", async () => {
    const geocode = async (city: string) =>
      city === "Prague"
        ? [
            { timezone: "America/Chicago", admin1: "Oklahoma", country: "United States", countryCode: "US" },
            { timezone: "Europe/Prague", admin1: "Prague", country: "Czechia", countryCode: "CZ" },
          ]
        : [];
    await expect(
      resolveTimeZoneForPlace("Prague, CZ", geocode),
    ).resolves.toBe("Europe/Prague");
    await expect(
      resolveTimeZoneForPlace("Prague, Czechia", geocode),
    ).resolves.toBe("Europe/Prague");
  });

  it("claim 1/3: 'De Pere, Wisconsin' and 'Victoria, BC' geocode the whole city", async () => {
    const seen: string[] = [];
    const geocode = async (city: string) => {
      seen.push(city);
      if (city === "De Pere")
        return [{ timezone: "America/Chicago", admin1: "Wisconsin", country: "United States", countryCode: "US" }];
      if (city === "Victoria")
        return [
          { timezone: "Australia/Melbourne", admin1: "Victoria", country: "Australia", countryCode: "AU" },
          { timezone: "America/Vancouver", admin1: "British Columbia", country: "Canada", countryCode: "CA" },
        ];
      return [];
    };
    await expect(
      resolveTimeZoneForPlace("De Pere, Wisconsin", geocode),
    ).resolves.toBe("America/Chicago");
    await expect(
      resolveTimeZoneForPlace("Victoria, BC", geocode),
    ).resolves.toBe("America/Vancouver");
    expect(seen).toEqual(["De Pere", "Victoria"]);
  });
});
