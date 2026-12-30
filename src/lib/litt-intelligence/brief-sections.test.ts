import { describe, it, expect } from "vitest";
import {
  sectionsFromBrief,
  briefRequestsAnySection,
  requestedGalleryPhotoCount,
  inspectBriefGallery,
  briefGalleryNote,
  refusedSectionsFromBrief,
  refusedSectionsInHtml,
  stripRefusedSectionsFromHtml,
} from "./brief-sections";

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

// 2026-12-30 staging defect: the brief asked for "a photo gallery
// section with at least four photos", the built page shipped a
// 3-photo gallery, and the run closed unqualified — no layer read
// the requested count. These pin the parser and the judge minimum.
describe("requestedGalleryPhotoCount", () => {
  it("reads the exact staging brief's count", () => {
    expect(
      requestedGalleryPhotoCount(
        'Build a one-page website for a dog grooming business in Austin called "Happy Paws Austin". ' +
          "Include a photo gallery section with at least four photos, plus services, hours, and contact. " +
          "No booking section. Do not publish.",
      ),
    ).toBe(4);
  });

  it("reads digit and reordered forms", () => {
    expect(requestedGalleryPhotoCount("a gallery with 6 photos")).toBe(6);
    expect(requestedGalleryPhotoCount("include at least 5 pictures in the gallery")).toBe(5);
    expect(requestedGalleryPhotoCount("a 6-photo gallery of our work")).toBe(6);
    expect(requestedGalleryPhotoCount("gallery of eight")).toBe(8);
  });

  it("a delta edit is not a gallery total", () => {
    expect(requestedGalleryPhotoCount("Add two more photos to the gallery section.")).toBeNull();
    expect(requestedGalleryPhotoCount("add 3 additional photos to the gallery")).toBeNull();
  });

  it("a refused gallery asks for no photos; no count named is null", () => {
    expect(requestedGalleryPhotoCount("No gallery section and no booking section.")).toBeNull();
    expect(requestedGalleryPhotoCount("Include a photo gallery, services, and hours.")).toBeNull();
    expect(requestedGalleryPhotoCount("")).toBeNull();
  });
});

describe("inspectBriefGallery requested minimum", () => {
  const page = (n: number) =>
    `<section id="gallery-2"><h2>Gallery</h2>${Array.from(
      { length: n },
      (_, i) => `<img src="assets/images/p${i + 1}.jpg" alt="dog ${i + 1}">`,
    ).join("")}</section>`;
  const files = new Set([1, 2, 3, 4].map((i) => `assets/images/p${i}.jpg`));

  it("3 photos pass the floor minimum but fail a requested four", () => {
    expect(inspectBriefGallery(page(3), files).passed).toBe(true);
    const asked = inspectBriefGallery(page(3), files, "", 4);
    expect(asked.passed).toBe(false);
    expect(asked.minimum).toBe(4);
    expect(briefGalleryNote(asked)).toContain("short of the 4 photos");
  });

  it("4 photos pass a requested four", () => {
    expect(inspectBriefGallery(page(4), files, "", 4).passed).toBe(true);
  });
});

// 2026-12-30 staging defect: "Paws No Gallery Austin" + "No gallery
// section" — the hero h1 is the business name, which contains the
// refused word, so the stripper removed the whole hero (and the
// judge would have flagged it). The page shipped zero photos and
// failed thin coverage. An h1 labels the page, not a section.
describe("refused sections vs business-name h1", () => {
  const brief =
    'Build a one-page website for a dog grooming business in Austin called "Paws No Gallery Austin". ' +
    "Include services, hours, and contact. No gallery section. No booking section. Do not publish.";
  const refused = refusedSectionsFromBrief(brief);
  const page =
    `<section class="hero hero-split no-image"><div class="container"><div>` +
    `<h1>Paws No Gallery Austin</h1><p class="lead">Gentle grooming.</p></div>` +
    `<div class="hero-media"><img data-litt-image="dog grooming" alt="Paws No Gallery Austin"></div></div></section>` +
    `<section id="services-1"><h2>Services</h2><p>Baths and cuts.</p></section>` +
    `<section id="gallery-2"><h2>Gallery</h2><img src="assets/images/p1.jpg" alt="dog"></section>`;

  it("keeps the hero whose h1 name contains the refused word", () => {
    const stripped = stripRefusedSectionsFromHtml(page, refused);
    expect(stripped).toContain("<h1>Paws No Gallery Austin</h1>");
    expect(stripped).toContain("hero-media");
    expect(stripped).toContain('id="services-1"');
  });

  it("still strips and judges a real h2-labelled gallery section", () => {
    const stripped = stripRefusedSectionsFromHtml(page, refused);
    expect(stripped).not.toContain('id="gallery-2"');
    expect(refusedSectionsInHtml(page, refused)).toEqual(["gallery"]);
    expect(refusedSectionsInHtml(stripped, refused)).toEqual([]);
  });
});
