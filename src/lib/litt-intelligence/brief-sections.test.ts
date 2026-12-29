import { describe, it, expect } from "vitest";
import { sectionsFromBrief, briefRequestsAnySection } from "./brief-sections";

// 2026-12-18 defect, second half: the plan path never read the
// brief's section words, so the Dec 18 live plan missed the asked-for
// about section and photo gallery while Reviews rode along
// unrequested. These pin the parser that now reads them.
describe("sectionsFromBrief", () => {
  it("reads every requested section from the exact live brief", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const s = sectionsFromBrief(brief);
    expect(s.services).toBe(true);
    expect(s.about).toBe(true);
    expect(s.gallery).toBe(true);
    expect(s.hours).toBe(true);
    expect(s.booking).toBe(true);
    expect(s.pricing).toBe(true);
    expect(s.reviews).toBe(false);
    expect(s.menu).toBe(false);
  });

  it("covers the customer's section vocabulary", () => {
    expect(sectionsFromBrief("add an about us page").about).toBe(true);
    expect(sectionsFromBrief("include photos of our work").gallery).toBe(true);
    expect(sectionsFromBrief("a gallery of pictures").gallery).toBe(true);
    expect(sectionsFromBrief("opening times listed").hours).toBe(true);
    expect(sectionsFromBrief("customers can book an appointment").booking).toBe(true);
    expect(sectionsFromBrief("a reservations form").booking).toBe(true);
    expect(sectionsFromBrief("contact details at the bottom").contact).toBe(true);
    expect(sectionsFromBrief("an FAQ with common questions").faq).toBe(true);
    expect(sectionsFromBrief("show the menu").menu).toBe(true);
    expect(sectionsFromBrief("pricing page").pricing).toBe(true);
    expect(sectionsFromBrief("customer reviews").reviews).toBe(true);
    expect(sectionsFromBrief("testimonials from clients").reviews).toBe(true);
  });

  it("returns all-false when the brief names no sections", () => {
    const s = sectionsFromBrief("Build a website for my dog grooming business in Spring Lake, Michigan.");
    expect(Object.values(s).every((v) => v === false)).toBe(true);
    expect(briefRequestsAnySection("Build a website for my dog grooming business in Spring Lake, Michigan.")).toBe(false);
    expect(sectionsFromBrief("")).toEqual(s);
    expect(briefRequestsAnySection("")).toBe(false);
  });
});


describe("sectionsFromBrief — 2026-12-29 qualification negations", () => {
  it("refused sections are not requested sections", () => {
    const s = sectionsFromBrief("A website, not a business: no services, no booking, no contact form, no pricing.");
    expect(s.services).toBe(false);
    expect(s.booking).toBe(false);
    expect(s.contact).toBe(false);
    expect(s.pricing).toBe(false);
  });

  it("a topic is not an About section; a named About section still counts", () => {
    expect(sectionsFromBrief("Build a website about backyard astronomy").about).toBe(false);
    expect(sectionsFromBrief("Build a website with an about section").about).toBe(true);
  });
});
