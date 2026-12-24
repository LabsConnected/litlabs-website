import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  repairSitePlan,
  validateSitePlan,
  composeSiteHtml,
  applySectionEdit,
  type SitePlan,
} from "./site-compose";
import { getPack } from "./topic-packs";
import { handleSiteCompose, handleSitePatch } from "./tool-handlers-v2";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * PR #1362 Greptile round-3 triage (2026-12-22) — threads 5, 6, 7
 * were reproduced against the round-2 package. These are the
 * triage acceptance cases as permanent tests: the shared time
 * grammar rejected shorthand hours the brief itself used, a review
 * the owner supplied in chat traced on the pack path but not on
 * the pack-less compose / patch paths (and a patch could silently
 * empty a testimonials section), and plan-carried provenance
 * stamps were honored without re-verification.
 */

const PACK = getPack("pets-animals")!;

type Sec = Record<string, unknown>;
const sectionsOf = (plan: Record<string, unknown>): Sec[] =>
  plan.sections as Sec[];
const sectionOf = (plan: Record<string, unknown>, kind: string): Sec | undefined =>
  sectionsOf(plan).find((s) => s.kind === kind);

// ─── Fix 5: the shared time grammar speaks shorthand ────────────────

describe("round-3 fix 5 — shorthand and 24-hour ranges trace like full forms", () => {
  const planWithHours = (items: unknown[]) => ({
    title: "Lakeside Paws",
    hero: { heading: "Dog grooming in Spring Lake" },
    sections: [{ kind: "hours", heading: "Hours", items }],
  });
  const FULL_BRIEF =
    "Build a website for my dog grooming business in Spring Lake. " +
    "We are open Monday 9 AM to 5 PM.";
  const keptItems = (brief: string, items: unknown[]) => {
    const repaired = repairSitePlan(planWithHours(items), PACK, { userBrief: brief });
    return sectionOf(repaired, "hours")!.items;
  };

  it("keeps a row whose range carries the meridiem only on the close ('9–5 PM')", () => {
    expect(keptItems(FULL_BRIEF, [{ day: "Monday", hours: "9–5 PM" }])).toEqual([
      { day: "Monday", hours: "9–5 PM" },
    ]);
  });

  it("keeps a row stated in 24-hour form ('09:00–17:00')", () => {
    expect(keptItems(FULL_BRIEF, [{ day: "Monday", hours: "09:00–17:00" }])).toEqual([
      { day: "Monday", hours: "09:00–17:00" },
    ]);
  });

  it("keeps a row whose range carries the meridiem only on the open ('9 AM – 5')", () => {
    expect(keptItems(FULL_BRIEF, [{ day: "Monday", hours: "9 AM – 5" }])).toEqual([
      { day: "Monday", hours: "9 AM – 5" },
    ]);
  });

  it("keeps a full-form row when the brief itself used shorthand ('open Monday 9-5')", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We are open Monday 9-5.";
    expect(keptItems(brief, [{ day: "Monday", hours: "9 AM – 5 PM" }])).toEqual([
      { day: "Monday", hours: "9 AM – 5 PM" },
    ]);
  });

  it("keeps a full-form row when the brief used 24-hour form ('Mon 09:00–17:00')", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "Hours: Mon 09:00–17:00.";
    expect(keptItems(brief, [{ day: "Monday", hours: "9 AM – 5 PM" }])).toEqual([
      { day: "Monday", hours: "9 AM – 5 PM" },
    ]);
  });

  it("still collapses a row whose times the brief never stated, in any format", () => {
    for (const hours of ["8 AM – 8 PM", "10 AM – 2 PM", "10–2 PM"]) {
      expect(keptItems(FULL_BRIEF, [{ day: "Monday", hours }])).toEqual([
        { day: "Visit", hours: "By appointment — book online for current hours" },
      ]);
    }
  });
});

// ─── Fix 6 (compose level): stamps are re-verified ──────────────────

describe("round-3 fix 6 — a tracedToBrief stamp is re-verified against the trace source", () => {
  const INVENTED = "Absolutely wonderful service, my dog has never looked better in her entire life!";
  const REAL = "The staff were gentle with our nervous puppy and he came home smelling wonderful.";
  const FACTS = "Dog grooming in Spring Lake. Baths, haircuts and nail trims.";
  const BRIEF_WITH_REAL =
    `Build my site. Priya Nair wrote: "${REAL}"`;

  const packlessPlan = (items: unknown[]): SitePlan => {
    const v = validateSitePlan({
      title: "Ember Roast",
      sections: [
        { kind: "testimonials", heading: "Reviews", items },
        { kind: "footer", text: "Ember Roast" },
      ],
    });
    expect(v.ok).toBe(true);
    return v.plan!;
  };

  it("drops a forged stamp whose quote does not trace to the plumbed source", () => {
    const html = composeSiteHtml(
      packlessPlan([{ quote: INVENTED, tracedToBrief: true }]),
      { briefText: FACTS },
    );
    expect(html).not.toContain("Absolutely wonderful");
  });

  it("renders a genuine stamp whose quote traces to the plumbed source", () => {
    const html = composeSiteHtml(
      packlessPlan([{ quote: REAL, tracedToBrief: true, author: "Priya Nair" }]),
      { briefText: BRIEF_WITH_REAL },
    );
    expect(html).toContain("gentle with our nervous puppy");
    expect(html).toContain("Priya Nair");
  });

  it("applySectionEdit drops a forged stamp whose quote does not trace", () => {
    const page = composeSiteHtml(
      packlessPlan([{ quote: "A real review the owner supplied herself.", ownerSupplied: true }]),
    );
    const r = applySectionEdit(
      page,
      "testimonials",
      { items: [{ quote: INVENTED, tracedToBrief: true }] },
      { briefText: FACTS },
    );
    expect(r.ok).toBe(true);
    expect(r.html).not.toContain("Absolutely wonderful");
  });
});

// ─── Fix 6 (handler level): the request text is a trace source ──────

const profileMocks = vi.hoisted(() => ({
  getBusinessProfile: vi.fn(),
}));

vi.mock("@/lib/business-profile-server", () => ({
  getBusinessProfile: profileMocks.getBusinessProfile,
}));

const repoMocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  renameProject: vi.fn(),
}));

vi.mock("@/lib/projects/project-repository", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/projects/project-repository")>();
  return {
    ...original,
    getProject: repoMocks.getProject,
    renameProject: repoMocks.renameProject,
  };
});

/** Minimal WorkspaceTransport backed by a temp dir (same pattern as
 * site-compose-project-naming.test.ts). */
function makeTestTransport(root: string): WorkspaceTransport {
  const resolve = (p: string) => {
    if (p.includes("..")) throw new Error("Path traversal rejected");
    return join(root, p.replace(/^\//, ""));
  };
  return {
    projectId: "proj-test",
    userId: "user-test",
    workspaceId: "ws-test",
    workspaceRoot: root,
    fileOpsReachable: true,
    probeReachable: async () => true,
    listFiles: async () => ({ entries: [] }),
    readFile: async (path: string) => {
      const { readFileSync, statSync } = await import("node:fs");
      const full = resolve(path);
      const content = readFileSync(full, "utf-8");
      return { content, size: statSync(full).size };
    },
    readBinaryFile: async () => ({ content: "", size: 0 }),
    writeFile: async (path: string, content: string) => {
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname: d } = await import("node:path");
      const full = resolve(path);
      mkdirSync(d(full), { recursive: true });
      writeFileSync(full, content, "utf-8");
      return { saved: true };
    },
    writeBinaryFile: async () => ({ saved: true }),
    deleteFile: async () => ({ deleted: true }),
    mkdir: async () => {},
    rename: async () => {},
    startPreview: async () => ({ status: "failed" as const, workspaceId: "ws-test", error: "not implemented in test" }),
    getPreviewStatus: async () => ({ status: "failed" as const, workspaceId: "ws-test", logs: [] }),
    stopPreview: async () => ({ status: "stopped" as const, workspaceId: "ws-test" }),
  } as unknown as WorkspaceTransport;
}

describe("round-3 fix 6 — handlers trace against the profile AND the run's request text", () => {
  const CHAT_REVIEW =
    "The groomers were so patient with my anxious rescue dog, and she came home looking beautiful.";
  const REQUEST_WITH_REVIEW =
    "Build a website for my dog grooming business in Spring Lake. " +
    `Please add this review from my customer Dana Whitfield: "${CHAT_REVIEW}"`;
  const INVENTED = "Absolutely wonderful service, my dog has never looked better in her entire life!";
  const OLD_REVIEW = "A real review the owner supplied herself.";

  let root: string;
  let transport: WorkspaceTransport;

  const planWithTestimonials = (items: unknown[]) => ({
    title: "Lakeside Paws",
    sections: [
      { kind: "testimonials", heading: "Reviews", items },
      { kind: "footer", text: "Lakeside Paws" },
    ],
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "litt-round3-handlers-"));
    transport = makeTestTransport(root);
    // The owner's profile carries NO review text — the chat review
    // exists only in the run's request text.
    profileMocks.getBusinessProfile.mockReset();
    profileMocks.getBusinessProfile.mockImplementation(async () => ({
      businessName: "Lakeside Paws",
      description: "Dog grooming in Spring Lake, Michigan.",
      location: "Spring Lake, Michigan",
      services: ["Baths", "Haircuts", "Nail trims"],
    }));
    repoMocks.getProject.mockReset();
    repoMocks.renameProject.mockReset();
    repoMocks.getProject.mockImplementation(async () => ({
      id: "proj-test",
      name: "Lakeside Paws",
      topicPackId: undefined,
    }));
    repoMocks.renameProject.mockImplementation(
      async (_projectId: string, _userId: string, name: string) => ({ id: "proj-test", name }),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const pageOnDisk = () => readFileSync(join(root, "index.html"), "utf-8");

  const composePageWithOldReview = async () => {
    const res = await handleSiteCompose(
      { plan: planWithTestimonials([{ quote: OLD_REVIEW, ownerSupplied: true }]) },
      transport,
      {},
    );
    expect(res.success).toBe(true);
    expect(pageOnDisk()).toContain(OLD_REVIEW);
  };

  it("(a) packless compose renders the owner's chat-supplied review with attribution", async () => {
    const res = await handleSiteCompose(
      { plan: planWithTestimonials([{ quote: CHAT_REVIEW, author: "Dana Whitfield" }]) },
      transport,
      { userRequestText: REQUEST_WITH_REVIEW },
    );
    expect(res.success).toBe(true);
    expect(pageOnDisk()).toContain("patient with my anxious rescue dog");
    expect(pageOnDisk()).toContain("Dana Whitfield");
  });

  it("(d) compose still drops an invented quote that is in neither the profile nor the request", async () => {
    const res = await handleSiteCompose(
      { plan: planWithTestimonials([{ quote: INVENTED }]) },
      transport,
      { userRequestText: "Build a website for my dog grooming business in Spring Lake." },
    );
    expect(res.success).toBe(true);
    expect(pageOnDisk()).not.toContain("Absolutely wonderful");
  });

  it("(b) a testimonials patch with the chat review keeps the section rendered", async () => {
    await composePageWithOldReview();
    const res = await handleSitePatch(
      { section: "testimonials", items: [{ quote: CHAT_REVIEW, author: "Dana Whitfield" }] },
      transport,
      { userRequestText: REQUEST_WITH_REVIEW },
    );
    expect(res.success).toBe(true);
    expect(pageOnDisk()).toContain("patient with my anxious rescue dog");
    expect(pageOnDisk()).toContain("Dana Whitfield");
    expect(res.warning).toBeUndefined();
  });

  it("(c) a patch that empties a rendered testimonials section surfaces the drop", async () => {
    await composePageWithOldReview();
    const res = await handleSitePatch(
      { section: "testimonials", items: [{ quote: INVENTED }] },
      transport,
      { userRequestText: "Please refresh the reviews section of my site." },
    );
    expect(res.success).toBe(true);
    // The invented item still drops (thread-3 control)…
    expect(pageOnDisk()).not.toContain("Absolutely wonderful");
    // …the section now renders empty…
    expect(pageOnDisk()).not.toContain(OLD_REVIEW);
    // …and the result NAMES the drop instead of reporting
    // unqualified success.
    expect(res.droppedTestimonials).toEqual({ before: 1, after: 0 });
    expect(typeof res.warning).toBe("string");
    expect(res.warning).toMatch(/testimonial/i);
  });
});
