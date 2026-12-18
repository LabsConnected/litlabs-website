import { describe, it, expect } from "vitest";
import { formFieldsFromBrief } from "./brief-form-fields";

const RERUN_BRIEF =
  "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
  "Services with prices, about section, photo gallery, hours, and a booking form with " +
  "name, phone, dog breed, and preferred date. Dark design with green accents.";

describe("formFieldsFromBrief (2026-12-18 live rerun defect)", () => {
  it("reads the exact fields the rerun brief named, in brief order, with the brief's labels", () => {
    const fields = formFieldsFromBrief(RERUN_BRIEF);
    expect(fields).toEqual([
      { name: "name", label: "Name", type: "text", required: true },
      { name: "phone", label: "Phone", type: "tel", required: true },
      { name: "dog_breed", label: "Dog breed", type: "text" },
      { name: "date", label: "Preferred date", type: "date" },
    ]);
  });

  it("keeps dog breed and pet name as two different fields", () => {
    const fields = formFieldsFromBrief(
      "Build a site with a booking form with name, pet name, and dog breed.",
    );
    expect(fields?.map((f) => f.name)).toEqual(["name", "pet_name", "dog_breed"]);
  });

  it("maps contact-form vocabulary too", () => {
    const fields = formFieldsFromBrief(
      "Make a page with a contact form with email and message.",
    );
    expect(fields).toEqual([
      { name: "email", label: "Email", type: "email" },
      { name: "notes", label: "Message", type: "textarea" },
    ]);
  });

  it("returns null when the brief names no form fields (callers keep their defaults)", () => {
    expect(formFieldsFromBrief("Build a website for my dog grooming business in Spring Lake.")).toBeNull();
    expect(formFieldsFromBrief("Build a site with a booking form.")).toBeNull();
    expect(formFieldsFromBrief("")).toBeNull();
  });

  it("dedupes a field the brief names twice", () => {
    const fields = formFieldsFromBrief(
      "Build a site with a form with name, phone, and phone number.",
    );
    expect(fields?.map((f) => f.name)).toEqual(["name", "phone"]);
  });
});
