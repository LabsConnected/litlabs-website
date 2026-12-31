import { describe, expect, it } from "vitest";
import { extractOfficialStoreHoursEvidence } from "./store-hours-official-page";

const hints = {
  business: "Best Buy",
  place: "Muskegon",
  targetDates: [{ month: 11, day: 30, year: 2026 }],
};

function jsonLd(payload: unknown): string {
  return `<html><head><script type="application/ld+json">${JSON.stringify(payload)}</script></head><body></body></html>`;
}

describe("extractOfficialStoreHoursEvidence", () => {
  it("reads compact schema openingHours from the official branch entity", () => {
    const html = jsonLd({
      "@type": "Store",
      name: "Best Buy Muskegon",
      address: { addressLocality: "Muskegon" },
      openingHours: ["Mo,Tu,We,Sa 10:00-21:00", "Th 10:00-19:00", "Fr,Su 10:00-20:00"],
    });
    const out = extractOfficialStoreHoursEvidence(html, hints);
    expect(out?.compact).toBe(true);
    expect(out?.evidence).toContain("Hours: Fr,Su 10:00-20:00, Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00");
  });

  it("reads openingHoursSpecification and expands day ranges", () => {
    const html = jsonLd({
      "@type": "Store",
      name: "Target Grand Rapids",
      address: { addressLocality: "Grand Rapids" },
      openingHoursSpecification: [
        { dayOfWeek: ["Monday", "https://schema.org/Tuesday"], opens: "08:00", closes: "22:00" },
      ],
      openingHours: ["Mo-Fr 08:00-22:00"],
    });
    const out = extractOfficialStoreHoursEvidence(html, {
      business: "Target",
      place: "Grand Rapids",
      targetDates: [{ month: 11, day: 30, year: 2026 }],
    });
    expect(out?.evidence).toContain("Mo,Tu,We,Th,Fr 08:00-22:00");
  });

  it("specialOpeningHoursSpecification pins the exact date, closed included", () => {
    const html = jsonLd({
      "@type": "Store",
      name: "Best Buy Muskegon",
      address: { addressLocality: "Muskegon" },
      openingHours: ["Mo,Tu,We,Sa 10:00-21:00"],
      specialOpeningHoursSpecification: [
        { validFrom: "2026-12-30", validThrough: "2026-12-30" },
      ],
    });
    const out = extractOfficialStoreHoursEvidence(html, hints);
    expect(out?.exactDated).toBe(true);
    expect(out?.evidence).toContain("WednesdayDec. 30Closed");
  });

  it("a department entity never answers the main-store ask", () => {
    const html = jsonLd([
      {
        "@type": "Store",
        name: "Geek Squad at Best Buy Muskegon",
        address: { addressLocality: "Muskegon" },
        openingHours: ["Mo,Tu,We 11:00-19:00"],
      },
      {
        "@type": "Store",
        name: "Best Buy Muskegon",
        address: { addressLocality: "Muskegon" },
        openingHours: ["Mo,Tu,We,Sa 10:00-21:00"],
      },
    ]);
    const out = extractOfficialStoreHoursEvidence(html, hints);
    expect(out?.evidence).toContain("10:00-21:00");
    expect(out?.evidence).not.toContain("11:00-19:00");
  });

  it("ambiguous entities with different schedules extract nothing", () => {
    const html = jsonLd([
      { "@type": "Store", name: "Store A", openingHours: ["Mo,Tu,We 10:00-21:00"] },
      { "@type": "Store", name: "Store B", openingHours: ["Mo,Tu,We 09:00-20:00"] },
    ]);
    expect(extractOfficialStoreHoursEvidence(html, hints)).toBeNull();
  });

  it("reads a visible dated Store Hours list", () => {
    const html = `<html><body><h2>Store Hours</h2>
      <div>MondayDec. 28</div><div>8:00 AM - 10:00 PM</div>
      <div>TuesdayDec. 29</div><div>10:00 AM - 9:00 PM</div>
      <div>WednesdayDec. 30</div><div>10:00 AM - 9:00 PM</div>
      <p>Geek Squad hours may vary from Store hours.</p></body></html>`;
    const out = extractOfficialStoreHoursEvidence(html, hints);
    expect(out?.exactDated).toBe(true);
    expect(out?.evidence).toContain("WednesdayDec. 30 10:00 AM - 9:00 PM");
  });

  it("a curbside-headed dated list is not store evidence", () => {
    const html = `<html><body><h2>Curbside Hours</h2>
      <div>MondayDec. 28 8:00 AM - 10:00 PM</div>
      <div>TuesdayDec. 29 10:00 AM - 9:00 PM</div>
      <div>WednesdayDec. 30 10:00 AM - 9:00 PM</div></body></html>`;
    expect(extractOfficialStoreHoursEvidence(html, hints)).toBeNull();
  });

  it("disagreeing dated lists on one page extract nothing", () => {
    const list = (wed: string) =>
      `<div>Store Hours MondayDec. 28 8:00 AM - 10:00 PM TuesdayDec. 29 10:00 AM - 9:00 PM WednesdayDec. 30 ${wed}</div>`;
    const html = `<html><body>${list("10:00 AM - 9:00 PM")}${list("11:00 AM - 7:00 PM")}</body></html>`;
    expect(extractOfficialStoreHoursEvidence(html, hints)).toBeNull();
  });

  it("no schedule on the page extracts nothing", () => {
    expect(
      extractOfficialStoreHoursEvidence(
        "<html><body>Shop TVs and appliances. Geek Squad hours may vary from Store hours.</body></html>",
        hints,
      ),
    ).toBeNull();
  });
});
