import { describe, it, expect } from "vitest";
import { designFromBrief } from "./brief-design";

// 2026-12-18 defect: "dark design with green accents" planned as
// ocean/210 on two live runs because nothing read the brief's design
// words. These pin the parser that now reads them.
describe("designFromBrief", () => {
  it("reads dark + green from the exact live brief", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const design = designFromBrief(brief);
    expect(design.theme).toBe("dark");
    expect(design.accentHue).toBe(150);
  });

  it("keeps the historical blue/ocean reading for a blue brief", () => {
    const design = designFromBrief(
      "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button.",
    );
    expect(design.theme).toBe("ocean");
    expect(design.accentHue).toBe(210);
  });

  it("returns nothing when the brief states no design", () => {
    expect(
      designFromBrief("Build a website for a dog grooming business in Spring Lake with services and a booking form."),
    ).toEqual({});
    expect(designFromBrief("hello there")).toEqual({});
    expect(designFromBrief("")).toEqual({});
  });

  it("honors an explicit accent color without inventing a theme", () => {
    const design = designFromBrief("Build a site for my bakery with purple accents everywhere.");
    expect(design.accentHue).toBe(272);
    expect(design.theme).toBeUndefined();
  });

  it("honors light wording with a colored accent", () => {
    const design = designFromBrief("A light, airy page for a florist, red accents on the buttons.");
    expect(design.theme).toBe("light");
    expect(design.accentHue).toBe(0);
  });

  it("points a green-only brief at the forest family", () => {
    const design = designFromBrief("Website for a landscaping crew, green colors throughout.");
    expect(design.theme).toBe("forest");
    expect(design.accentHue).toBe(150);
  });

  it("does not trip on words that merely contain a color or light/dark", () => {
    // "golden" (retriever) and "delight" must not register as gold/light.
    expect(designFromBrief("Build a page for golden retriever puppies, a pure delight.")).toEqual({});
  });
});
