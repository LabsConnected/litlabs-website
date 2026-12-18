import { describe, it, expect } from "vitest";
import { deriveApprovalDetailsForTool } from "./ApprovalCard";

// 2026-12-18: the compose approval card showed only the plan's scalar
// params (title / description / theme / accentHue), so the approver
// could not see which sections the brief asked for or the plan would
// build. The plan already carries its sections — the card now lists
// their headings as one row.
describe("deriveApprovalDetailsForTool — site.compose sections row", () => {
  const sections = [
    { kind: "services", heading: "Services" },
    { kind: "gallery", heading: "Happy guests" },
    { kind: "about", heading: "How we care" },
    { kind: "booking", heading: "Book a visit" },
    { kind: "footer", text: "Spring Lake Dog Grooming — Spring Lake, Michigan" },
  ];

  it("lists section headings for flat compose inputs, footer excluded", () => {
    const details = deriveApprovalDetailsForTool("site.compose", {
      title: "Spring Lake Dog Grooming",
      description: "Gentle grooming and spa care for Spring Lake dogs.",
      theme: "dark",
      accentHue: 150,
      sections,
    });
    const row = details.params.find((p) => p.key === "sections");
    expect(row?.value).toBe("Services · Happy guests · How we care · Book a visit");
    // The scalars the card always showed are still there.
    expect(details.params.some((p) => p.key === "theme" && p.value === "dark")).toBe(true);
    expect(details.params.some((p) => p.key === "accentHue" && p.value === "150")).toBe(true);
  });

  it("reads sections nested under plan (repair write-back shape)", () => {
    const details = deriveApprovalDetailsForTool("site.compose", {
      plan: { title: "Spring Lake Dog Grooming", theme: "dark", accentHue: 150, sections },
    });
    const row = details.params.find((p) => p.key === "sections");
    expect(row?.value).toContain("Services");
    expect(row?.value).toContain("Book a visit");
  });

  it("adds no sections row when the plan carries none", () => {
    const details = deriveApprovalDetailsForTool("site.compose", { title: "Your Website", theme: "light" });
    expect(details.params.some((p) => p.key === "sections")).toBe(false);
  });

  it("does not add a sections row for other tools", () => {
    const details = deriveApprovalDetailsForTool("files.write", { path: "index.html", sections });
    expect(details.params.some((p) => p.key === "sections")).toBe(false);
  });
});
