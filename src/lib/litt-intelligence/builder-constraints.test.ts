import { describe, it, expect } from "vitest";
import { deterministicComposeResponse } from "./llm-tool-calling";
import { composeSiteHtml, repairSitePlan, validateSitePlan } from "./site-compose";
import { getPack } from "./topic-packs";
import {
  refusedSectionsFromBrief,
  refusedSectionsInHtml,
  userConstraintsFromBrief,
} from "./brief-sections";
import { settleRunOutcome } from "./run-settlement";
import { verifyBuildOutputArtifact } from "./agent-loop-v2";
import { approvalReasonWithTarget } from "./approval-target";

// 2026-12-29 staging qualification (builder2-results.json): the
// exact brief below produced an approval card whose sections were
// Services · How it works · Why choose us · Service area · FAQ ·
// Contact · Happy guests · How we care · Hours · Book a visit with
// description "…easy booking" — the refused gallery and booking
// sections, renamed by the pack, topped back up by pack repair
// after the composer had honoured the refusal.
const BRIEF =
  'Build a one-page website for a dog grooming business in Austin called "Paws Up Austin". ' +
  "No gallery section and no booking section. Do not publish.";

const tools = [
  { id: "site.compose", name: "Compose Site", description: "x", parameters: {} },
] as never[];

function planInputs() {
  const res = deterministicComposeResponse(
    [{ role: "user", content: BRIEF }] as never[],
    tools,
  );
  expect(res).not.toBeNull();
  return res!.toolCalls![0].inputs as Record<string, unknown> & {
    sections: Array<Record<string, unknown>>;
  };
}

describe("refused sections + user constraints (Paws Up Austin)", () => {
  it("parses the refusals and the plain-words constraints", () => {
    const refused = refusedSectionsFromBrief(BRIEF);
    expect(refused.has("gallery")).toBe(true);
    expect(refused.has("booking")).toBe(true);
    expect(userConstraintsFromBrief(BRIEF)).toEqual([
      "No gallery section",
      "No booking section",
      "Do not publish",
    ]);
  });

  it("a contrast clause ends the negation's reach", () => {
    const refused = refusedSectionsFromBrief(
      "Build a site. No gallery, but add a booking form.",
    );
    expect(refused.has("gallery")).toBe(true);
    expect(refused.has("booking")).toBe(false);
  });

  it("deterministic plan carries no gallery/booking and no booking copy", () => {
    const inputs = planInputs();
    const kinds = inputs.sections.map((s) => s.kind);
    const headings = inputs.sections.map((s) => String(s.heading ?? ""));
    expect(inputs.title).toBe("Paws Up Austin");
    expect(kinds).not.toContain("gallery");
    expect(kinds).not.toContain("booking");
    expect(kinds).not.toContain("form");
    expect(headings).not.toContain("Happy guests");
    expect(headings).not.toContain("Book a visit");
    expect(String(inputs.description)).not.toMatch(/booking/i);
    expect(inputs.userConstraints).toEqual([
      "No gallery section",
      "No booking section",
      "Do not publish",
    ]);
    expect(inputs.refusedSections).toEqual(
      expect.arrayContaining(["gallery", "booking"]),
    );
  });

  it("pack repair does not top the refused sections back up, and the plan pack-validates", () => {
    const pack = getPack("pets-animals");
    expect(pack).toBeTruthy();
    const repaired = repairSitePlan(planInputs(), pack!, { userBrief: BRIEF });
    const sections = repaired.sections as Array<Record<string, unknown>>;
    const kinds = sections.map((s) => s.kind);
    const headings = sections.map((s) => String(s.heading ?? ""));
    expect(kinds).not.toContain("gallery");
    expect(kinds).not.toContain("booking");
    expect(kinds).not.toContain("form");
    expect(headings).not.toContain("Happy guests");
    expect(headings).not.toContain("Book a visit");
    expect(String(repaired.description)).not.toMatch(/booking/i);
    expect(JSON.stringify(sections)).not.toMatch(/easy booking|book a visit|book online/i);
    expect(repaired.userConstraints).toEqual([
      "No gallery section",
      "No booking section",
      "Do not publish",
    ]);
    const v = validateSitePlan(repaired, { pack: pack!, userBrief: BRIEF });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    // Execution-time validation (frozen approved inputs, brief via
    // execution context) agrees — no pack resurrection.
    const exec = validateSitePlan(repaired, { pack: pack! });
    expect(exec.errors).toEqual([]);
    expect(exec.ok).toBe(true);
  });

  it("generated HTML contains no refused section, form, or booking promotion", () => {
    const pack = getPack("pets-animals")!;
    const repaired = repairSitePlan(planInputs(), pack, { userBrief: BRIEF });
    const v = validateSitePlan(repaired, { pack, userBrief: BRIEF });
    expect(v.ok).toBe(true);
    const html = composeSiteHtml(v.plan!, { briefText: BRIEF });
    expect(html).toContain("Paws Up Austin");
    expect(html).not.toContain("Happy guests");
    expect(html).not.toContain("Book a visit");
    expect(html).not.toMatch(/<form\b/i);
    expect(html).not.toMatch(/easy booking/i);
    // 2026-12-29 staging preview: title scrubbed to "easy contact"
    // while the card text still promoted booking under a synonym.
    expect(html).not.toMatch(/request a time online/i);
    expect(html).not.toMatch(/request form|booking form/i);
    expect(html).not.toMatch(/by appointment/i);
    expect(refusedSectionsInHtml(html, refusedSectionsFromBrief(BRIEF))).toEqual([]);
  });

  it("compose strips a refused section a model plan smuggled in under a synonym heading", () => {
    const html = composeSiteHtml(
      {
        title: "Paws Up Austin",
        sections: [
          { kind: "services", heading: "Services", items: [{ title: "Bath", text: "Warm bath." }] },
          { kind: "testimonials", heading: "Happy guests", items: [{ quote: "Great", author: "Sam" }] },
          { kind: "booking", heading: "Book a visit", fields: [{ name: "name", label: "Name", type: "text" }] },
        ],
      } as never,
      { briefText: BRIEF },
    );
    expect(html).not.toContain("Happy guests");
    expect(html).not.toContain("Book a visit");
    expect(html).not.toMatch(/<form\b/i);
  });

  it("approval target names the plan title over a placeholder project", () => {
    expect(
      approvalReasonWithTarget("Approve this build?", "New Project", "Paws Up Austin"),
    ).toContain('Project target: "Paws Up Austin"');
    expect(
      approvalReasonWithTarget("Approve this build?", "Real Project", "Paws Up Austin"),
    ).toContain('Project target: "Real Project"');
  });
});

describe("verified-output settlement", () => {
  const base = {
    cancelled: false,
    toolCalls: [
      { toolId: "site.compose", success: true, summary: "composed", mutating: true, persisted: true },
    ],
    qualityVerdictOk: null,
  };

  it("a build run without a verified preview artifact fails honestly", () => {
    const s = settleRunOutcome({
      ...base,
      buildOutputRequired: true,
      buildOutputVerified: false,
      buildOutputFailure: "The build did not produce a saved page to preview, so it is not complete.",
    });
    expect(s.outcome).toBe("failed");
    expect(s.failureContributors[0]?.kind).toBe("build_output_missing");
  });

  it("a build run with a verified artifact completes; conversational runs are unaffected", () => {
    expect(
      settleRunOutcome({ ...base, buildOutputRequired: true, buildOutputVerified: true }).outcome,
    ).toBe("completed");
    expect(settleRunOutcome({ ...base, toolCalls: [] }).outcome).toBe("completed");
  });

  it("artifact verification re-reads the persisted page and judges refused sections", async () => {
    const page =
      "<!doctype html><html><head><title>Paws Up Austin</title></head><body>" +
      "<section class=\"services\"><h2>Services</h2><p>" + "Gentle grooming. ".repeat(20) +
      "</p></section></body></html>";
    const landed = [
      { toolId: "site.compose", success: true, summary: "composed", mutating: true, persisted: true, paths: ["index.html"] },
    ] as never[];
    const transport = {
      readFile: async (path: string) => {
        if (path === "index.html") return { content: page };
        throw new Error("missing");
      },
    } as never;
    await expect(verifyBuildOutputArtifact(transport, landed, BRIEF)).resolves.toEqual({
      verified: true,
    });

    // A clean PRE-EXISTING page never verifies a run that landed no
    // build write — that was the false-success path.
    const stale = await verifyBuildOutputArtifact(transport, [], BRIEF);
    expect(stale.verified).toBe(false);
    expect(stale.failure).toMatch(/did not produce a saved page/);
    const unpersisted = await verifyBuildOutputArtifact(
      transport,
      [{ toolId: "site.compose", success: true, summary: "x", mutating: true, persisted: false }] as never[],
      BRIEF,
    );
    expect(unpersisted.verified).toBe(false);

    const withGallery = page.replace(
      "</body>",
      "<section class=\"gallery\"><h2>Happy guests</h2></section></body>",
    );
    const dirty = {
      readFile: async () => ({ content: withGallery }),
    } as never;
    const verdict = await verifyBuildOutputArtifact(dirty, landed, BRIEF);
    expect(verdict.verified).toBe(false);
    expect(verdict.failure).toMatch(/refused \(gallery\)/);

    // The preview index.html is judged first: a clean mutated page
    // cannot hide a refused section in the actual preview.
    const dirtyPreviewCleanMutated = {
      readFile: async (path: string) => {
        if (path === "index.html") return { content: withGallery };
        if (path === "draft.html") return { content: page };
        throw new Error("missing");
      },
    } as never;
    const previewVerdict = await verifyBuildOutputArtifact(
      dirtyPreviewCleanMutated,
      [{ toolId: "files.write", success: true, summary: "wrote", mutating: true, persisted: true, paths: ["draft.html"] }] as never[],
      BRIEF,
    );
    expect(previewVerdict.verified).toBe(false);
    expect(previewVerdict.failure).toMatch(/refused \(gallery\)/);

    const empty = {
      readFile: async () => {
        throw new Error("missing");
      },
    } as never;
    const missing = await verifyBuildOutputArtifact(empty, landed, BRIEF);
    expect(missing.verified).toBe(false);
    expect(missing.failure).toMatch(/did not produce a saved page/);
  });
});

describe("requested gallery count stamp (2026-12-30)", () => {
  const GALLERY_BRIEF =
    'Build a one-page website for a dog grooming business in Austin called "Paws Gallery Austin". ' +
    "Include a photo gallery section with at least four photos, plus services, hours, and contact. " +
    "No booking section. Do not publish.";

  it("deterministic plan stamps galleryMinPhotos for the resume segment", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: GALLERY_BRIEF }] as never[],
      tools,
    );
    const inputs = res!.toolCalls![0].inputs as Record<string, unknown>;
    expect(inputs.galleryMinPhotos).toBe(4);
  });

  it("validateSitePlan carries the stamp without the brief", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: GALLERY_BRIEF }] as never[],
      tools,
    );
    const inputs = res!.toolCalls![0].inputs as Record<string, unknown>;
    const v = validateSitePlan(inputs);
    expect(v.ok).toBe(true);
    expect(v.plan?.galleryMinPhotos).toBe(4);
  });
});
