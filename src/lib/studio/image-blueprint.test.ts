import { describe, it, expect } from "vitest";
import {
  parseImageBlueprintSlots,
  stampImageBlueprint,
  stampRenderedScreenshotChecks,
  validateHtmlImageBlueprint,
  validateImageBlueprint,
  validateRenderedScreenshotChecks,
  validateStampedRenderedChecks,
  type ImageBlueprintSlot,
  type RenderedScreenshotCheck,
} from "./image-blueprint";

const slot: ImageBlueprintSlot = {
  projectId: "p1",
  slotId: "hero-1",
  page: "index.html",
  section: "hero",
  purpose: "first impression",
  aspectRatio: "16:9",
  focalPoint: "right third",
  sourceQuery: "dog grooming",
  source: "real-photo",
};

const PAGE = `<html><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<img data-litt-image="dog grooming bath" alt="Dog in a bath"></section>
<section id="gallery-1"><h2>Gallery</h2>
<img data-litt-image="happy groomed dog" data-litt-slot="gallery" alt="Groomed dog">
<img data-litt-image="dog haircut" data-litt-slot="gallery" alt="Haircut"></section>
</body></html>`;

function checksFor(
  slots: ImageBlueprintSlot[],
  overrides: Partial<RenderedScreenshotCheck> = {},
): RenderedScreenshotCheck[] {
  return slots.flatMap((s) =>
    (["desktop", "mobile"] as const).map((viewport) => ({
      projectId: "p1",
      slotId: s.slotId,
      viewport,
      screenshotRef: `shots/${s.slotId}-${viewport}.png`,
      visible: true,
      aspectOk: true,
      focalOk: true,
      ...overrides,
    })),
  );
}

describe("project-scoped image blueprint", () => {
  it("accepts complete own-project slot", () => {
    expect(validateImageBlueprint("p1", [slot])).toEqual([]);
  });

  it("rejects inherited foreign slot", () => {
    expect(validateImageBlueprint("p2", [slot])).toContain(
      "hero-1: foreign project",
    );
  });

  it("rejects duplicate slots and duplicate placed assets", () => {
    expect(validateImageBlueprint("p1", [slot, { ...slot }])).toContain(
      "hero-1: duplicate slot",
    );
    const a = { ...slot, assetId: "asset-1" };
    const b = { ...slot, slotId: "gallery-1", assetId: "asset-1" };
    expect(validateImageBlueprint("p1", [a, b])).toContain(
      "gallery-1: duplicate asset asset-1",
    );
  });

  it("rejects missing contract fields, placeholder source, bad aspect", () => {
    const bad = {
      ...slot,
      purpose: "",
      source: "placeholder.svg",
      aspectRatio: "wide",
    };
    const errors = validateImageBlueprint("p1", [bad]);
    expect(errors).toContain("hero-1: missing purpose");
    expect(errors).toContain("hero-1: placeholder source");
    expect(errors).toContain("hero-1: invalid aspectRatio wide");
  });
});

describe("stampImageBlueprint", () => {
  it("stamps every slot with page/section/purpose/aspect/focal/query/source", () => {
    const stamped = stampImageBlueprint(PAGE, {
      projectId: "p1",
      page: "index.html",
    });
    expect(stamped.errors).toEqual([]);
    expect(stamped.slots).toHaveLength(3);
    expect(stamped.slots[0]).toMatchObject({
      projectId: "p1",
      page: "index.html",
      section: "hero",
      aspectRatio: "16:9",
      sourceQuery: "dog grooming bath",
      source: "real-photo",
    });
    expect(stamped.slots[1].purpose).toBe("gallery");
    // Round-trips through the markup exactly.
    expect(parseImageBlueprintSlots(stamped.html)).toEqual(stamped.slots);
    expect(validateHtmlImageBlueprint("p1", stamped.html)).toEqual([]);
    // Slot ids are unique.
    expect(new Set(stamped.slots.map((s) => s.slotId)).size).toBe(3);
  });

  it("refuses a foreign blueprint already in the markup, unchanged", () => {
    const foreign = stampImageBlueprint(PAGE, {
      projectId: "other-project",
      page: "index.html",
    }).html;
    const result = stampImageBlueprint(foreign, {
      projectId: "p1",
      page: "index.html",
    });
    expect(result.html).toBe(foreign);
    expect(result.errors.join(" ")).toMatch(/foreign project/);
  });

  it("refuses duplicate slots already in the markup, unchanged", () => {
    const stamped = stampImageBlueprint(PAGE, {
      projectId: "p1",
      page: "index.html",
    }).html;
    const dup = stamped.replace(
      /data-litt-blueprint-slot="[^"]*"/,
      `data-litt-blueprint-slot="${parseImageBlueprintSlots(stamped)[1].slotId}"`,
    );
    const result = stampImageBlueprint(dup, {
      projectId: "p1",
      page: "index.html",
    });
    expect(result.html).toBe(dup);
    expect(result.errors.join(" ")).toMatch(/duplicate slot/);
  });

  it("a partial blueprint fails: unblueprinted images beside checked ones", () => {
    const stamped = stampImageBlueprint(PAGE, {
      projectId: "p1",
      page: "index.html",
    }).html;
    const partial = stamped.replace(
      "</body>",
      '<img src="assets/images/sneaked.jpg" alt="sneaked"></body>',
    );
    expect(validateHtmlImageBlueprint("p1", partial)).toContain(
      "sneaked: missing blueprint",
    );
    // No blueprint at all renders no opinion unless required.
    expect(validateHtmlImageBlueprint("p1", PAGE)).toEqual([]);
    expect(
      validateHtmlImageBlueprint("p1", PAGE, { requireBlueprint: true })
        .length,
    ).toBeGreaterThan(0);
  });
});

describe("rendered screenshot check contract", () => {
  const stamped = stampImageBlueprint(PAGE, {
    projectId: "p1",
    page: "index.html",
  });

  it("passes with desktop+mobile visible/aspect/focal checks per slot", () => {
    expect(
      validateRenderedScreenshotChecks("p1", stamped.slots, checksFor(stamped.slots)),
    ).toEqual([]);
  });

  it("fails when a slot has no rendered check", () => {
    const errors = validateRenderedScreenshotChecks("p1", stamped.slots, []);
    expect(errors).toContain(
      `${stamped.slots[0].slotId}: missing rendered check (desktop)`,
    );
    expect(errors).toContain(
      `${stamped.slots[0].slotId}: missing rendered check (mobile)`,
    );
  });

  it("fails duplicate, foreign, unknown, invisible, stretched, focal-lost checks", () => {
    const good = checksFor(stamped.slots);
    expect(
      validateRenderedScreenshotChecks("p1", stamped.slots, [...good, good[0]]),
    ).toContain(
      `${stamped.slots[0].slotId}: duplicate rendered check (desktop)`,
    );
    expect(
      validateRenderedScreenshotChecks(
        "p1",
        stamped.slots,
        checksFor(stamped.slots, { projectId: "other" }),
      ).join(" "),
    ).toMatch(/foreign rendered check/);
    expect(
      validateRenderedScreenshotChecks("p1", stamped.slots, [
        ...good,
        { ...good[0], slotId: "nope-1" },
      ]),
    ).toContain("nope-1: rendered check for unknown slot");
    for (const [patch, pattern] of [
      [{ visible: false }, /not visible/],
      [{ aspectOk: false }, /aspect mismatch/],
      [{ focalOk: false }, /focal point lost/],
      [{ screenshotRef: "" }, /missing screenshotRef/],
    ] as const) {
      const bad = checksFor(stamped.slots);
      bad[0] = { ...bad[0], ...patch };
      expect(
        validateRenderedScreenshotChecks("p1", stamped.slots, bad).join(" "),
      ).toMatch(pattern);
    }
  });

  it("stamps passing evidence into markup and re-validates it from the artifact", () => {
    const rendered = stampRenderedScreenshotChecks(
      stamped.html,
      "p1",
      checksFor(stamped.slots),
    );
    expect(rendered.errors).toEqual([]);
    expect(rendered.html).toContain("data-litt-rendered-check=");
    expect(validateStampedRenderedChecks("p1", rendered.html)).toEqual([]);
    // Partial stamped evidence fails; none stamped renders no opinion.
    const partial = rendered.html.replace(
      / data-litt-rendered-check="[^"]*"/,
      "",
    );
    expect(validateStampedRenderedChecks("p1", partial).join(" ")).toMatch(
      /missing rendered check/,
    );
    expect(validateStampedRenderedChecks("p1", stamped.html)).toEqual([]);
  });

  it("refuses to stamp evidence that does not satisfy the contract", () => {
    const result = stampRenderedScreenshotChecks(stamped.html, "p1", []);
    expect(result.html).toBe(stamped.html);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
