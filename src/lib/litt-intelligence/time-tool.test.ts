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
