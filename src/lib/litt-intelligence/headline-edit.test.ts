import { describe, expect, it } from "vitest";
import {
  applyHeadlineCompletion,
  extractExactHeroHeadline,
  extractHeadlineEditRequest,
  inspectHeadline,
  syncImageAltWithHeadline,
} from "./headline-edit";
import { settleHeadlineEdit } from "./agent-loop-v2";

/**
 * Run-7 edit defect (2026-12-20): the edit run changed only the
 * <title> and reported "The <title> tag and the site's primary
 * heading now both reflect this change," while the visible H1 still
 * read the old headline after reload. These tests pin the judge's
 * contract: a title-only change is NOT a headline change; the
 * visible H1 is the headline; completion writes the H1 and the
 * verdict is re-inspected on the result.
 */

const REQUESTED = "Spring Lake's Gentle Dog Grooming";
const OLD = "Gentle Grooming & Spa for Spring Lake Dogs";

/** Run 7's exact post-edit page: title changed, H1 untouched. */
const TITLE_ONLY_PAGE = `<!doctype html><html><head><title>${REQUESTED}</title></head><body>
<section class="hero"><h1>${OLD}</h1><p>Dog grooming in Spring Lake.</p></section>
</body></html>`;

describe("extractHeadlineEditRequest", () => {
  it("extracts a quoted headline target", () => {
    expect(
      extractHeadlineEditRequest(`Change the main headline to "${REQUESTED}"`),
    ).toBe(REQUESTED);
  });

  it("extracts an unquoted headline target that runs to the end of the message", () => {
    expect(
      extractHeadlineEditRequest(`Change the page headline to ${REQUESTED}`),
    ).toBe(REQUESTED);
    expect(extractHeadlineEditRequest(`Set the headline to: ${REQUESTED}`)).toBe(REQUESTED);
    expect(
      extractHeadlineEditRequest(`Update the heading to ${REQUESTED} please`),
    ).toBe(REQUESTED);
  });

  it("stands down on asks that are not specific headline edits", () => {
    expect(extractHeadlineEditRequest("Make the headline better")).toBeNull();
    expect(extractHeadlineEditRequest("Change the price text to $45")).toBeNull();
    expect(extractHeadlineEditRequest("Change the headline color to green")).toBeNull();
    expect(extractHeadlineEditRequest("Build me a dog grooming site")).toBeNull();
    expect(extractHeadlineEditRequest("")).toBeNull();
  });
});

describe("inspectHeadline", () => {
  it("judges run 7's title-only edit as title-only — never as a headline change", () => {
    const v = inspectHeadline(TITLE_ONLY_PAGE, REQUESTED);
    expect(v.verdict).toBe("title-only");
    expect(v.verdict).not.toBe("in-h1");
    expect(v.h1Text).toBe(OLD);
    expect(v.titleText).toBe(REQUESTED);
  });

  it("verifies a headline that is actually in the H1 (entities and nested markup included)", () => {
    const page = `<!doctype html><html><head><title>Other</title></head><body>
<h1>Spring Lake&#39;s <span>Gentle Dog</span> Grooming</h1></body></html>`;
    expect(inspectHeadline(page, REQUESTED).verdict).toBe("in-h1");
  });

  it("distinguishes body presence from headline presence", () => {
    const page = `<!doctype html><html><head><title>Other</title></head><body>
<h1>${OLD}</h1><p>Now offering: ${REQUESTED}</p></body></html>`;
    expect(inspectHeadline(page, REQUESTED).verdict).toBe("in-body-not-h1");
  });

  it("reports absent when the requested text is nowhere on the page", () => {
    const page = `<!doctype html><html><head><title>${OLD}</title></head><body><h1>${OLD}</h1></body></html>`;
    expect(inspectHeadline(page, REQUESTED).verdict).toBe("absent");
  });
});

describe("applyHeadlineCompletion", () => {
  it("completes run 7's edit: the visible H1 becomes the requested headline", () => {
    const out = applyHeadlineCompletion(TITLE_ONLY_PAGE, REQUESTED);
    expect(out).not.toBeNull();
    expect(inspectHeadline(out!, REQUESTED).verdict).toBe("in-h1");
  });

  it("syncs the title only when it previously mirrored the old H1", () => {
    const mirrored = `<!doctype html><html><head><title>${OLD}</title></head><body><h1>${OLD}</h1></body></html>`;
    const out = applyHeadlineCompletion(mirrored, REQUESTED)!;
    expect(out).toContain(`<title>${REQUESTED}</title>`);
    const independent = `<!doctype html><html><head><title>My Custom Title</title></head><body><h1>${OLD}</h1></body></html>`;
    const out2 = applyHeadlineCompletion(independent, REQUESTED)!;
    expect(out2).toContain(`<title>My Custom Title</title>`);
    expect(inspectHeadline(out2, REQUESTED).verdict).toBe("in-h1");
  });

  it("escapes the requested text and returns null when the page has no H1", () => {
    const out = applyHeadlineCompletion(
      `<!doctype html><html><body><h1>Old</h1></body></html>`,
      "Tom & Jerry <Grooming>",
    )!;
    expect(out).toContain("Tom &amp; Jerry &lt;Grooming&gt;");
    expect(
      applyHeadlineCompletion(`<!doctype html><html><body><p>No heading</p></body></html>`, REQUESTED),
    ).toBeNull();
  });
});

describe("settleHeadlineEdit — the finale judge over persisted state", () => {
  function makeTransport(files: Record<string, string>) {
    const map = new Map(Object.entries(files));
    return {
      files: map,
      projectId: "p1",
      workspaceId: "w1",
      userId: "u1",
      async listFiles(dir: string) {
        const prefix = dir ? `${dir}/` : "";
        const names = new Map<string, string>();
        for (const k of map.keys()) {
          if (dir && !k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const seg = rest.split("/")[0];
          names.set(seg, rest.includes("/") ? "folder" : "file");
        }
        if (!dir) names.delete("");
        return { entries: [...names].map(([name, type]) => ({ name, type })) };
      },
      async readFile(p: string) {
        const c = map.get(p);
        if (c === undefined) throw new Error(`ENOENT ${p}`);
        return { content: c, size: c.length };
      },
      async writeFile(p: string, c: string) {
        map.set(p, c);
        return { saved: true };
      },
    };
  }

  it("completes run 7's title-only edit on the persisted page and verifies by re-reading it", async () => {
    const transport = makeTransport({ "index.html": TITLE_ONLY_PAGE });
    const result = await settleHeadlineEdit({
      userMessage: `Change the main headline to "${REQUESTED}"`,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.failure).toBeUndefined();
    expect(result.note).toContain("Headline check");
    expect(result.note).toContain("only reached the page title");
    // The PERSISTED page changed — not just the judge's memory of it.
    const persisted = transport.files.get("index.html")!;
    expect(inspectHeadline(persisted, REQUESTED).verdict).toBe("in-h1");
  });

  it("verifies an edit that already landed in the H1 without rewriting the page", async () => {
    const page = `<!doctype html><html><head><title>${REQUESTED}</title></head><body><h1>${REQUESTED}</h1></body></html>`;
    const transport = makeTransport({ "index.html": page });
    const result = await settleHeadlineEdit({
      userMessage: `Change the main headline to "${REQUESTED}"`,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.failure).toBeUndefined();
    expect(result.note).toContain("Headline check");
    expect(result.note).not.toContain("only reached the page title");
    expect(transport.files.get("index.html")).toBe(page);
  });

  it("fails honestly when the requested headline cannot be landed or confirmed", async () => {
    const noH1 = `<!doctype html><html><head><title>${OLD}</title></head><body><p>No heading element.</p></body></html>`;
    const transport = makeTransport({ "index.html": noH1 });
    const result = await settleHeadlineEdit({
      userMessage: `Change the main headline to "${REQUESTED}"`,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.note).toBeUndefined();
    expect(result.failure).toContain("did not land");
    expect(result.failure).toContain("page title alone was not counted");
  });

  it("stands down when the message is not a specific headline edit", async () => {
    const transport = makeTransport({ "index.html": TITLE_ONLY_PAGE });
    const result = await settleHeadlineEdit({
      userMessage: "Make the headline better",
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result).toEqual({});
    expect(transport.files.get("index.html")).toBe(TITLE_ONLY_PAGE);
  });
});

describe("run11 defect 4 — syncImageAltWithHeadline", () => {
  const PAGE_WITH_ALTS = `<!doctype html><html><body>
<header><img src="assets/hero.jpg" alt="${OLD}"><h1>${OLD}</h1></header>
<main><img src="assets/shop.jpg" alt="The grooming salon interior"><img src="assets/deco.jpg" alt=""></main>
</body></html>`;

  it("rewrites an alt that mirrors the old headline, and only that alt", () => {
    const out = syncImageAltWithHeadline(PAGE_WITH_ALTS, OLD, REQUESTED);
    expect(out).not.toBeNull();
    expect(out!.replacements).toBe(1);
    expect(out!.content).toContain(`alt="Spring Lake&#39;s Gentle Dog Grooming"`);
    expect(out!.content).not.toContain(`alt="${OLD}"`);
    // Independently-worded and decorative alts are byte-identical.
    expect(out!.content).toContain('alt="The grooming salon interior"');
    expect(out!.content).toContain('alt=""');
  });

  it("matches an entity-escaped alt and preserves single-quote style", () => {
    const page = `<img src="h.jpg" alt='Gentle Grooming &amp; Spa for Spring Lake Dogs'>`;
    const out = syncImageAltWithHeadline(page, OLD, REQUESTED);
    expect(out).not.toBeNull();
    expect(out!.content).toContain(`alt='Spring Lake&#39;s Gentle Dog Grooming'`);
  });

  it("stands down when no alt mirrors the old headline", () => {
    const page = `<img src="h.jpg" alt="A happy groomed dog">`;
    expect(syncImageAltWithHeadline(page, OLD, REQUESTED)).toBeNull();
    expect(syncImageAltWithHeadline(PAGE_WITH_ALTS, OLD, OLD)).toBeNull();
    expect(syncImageAltWithHeadline(PAGE_WITH_ALTS, "", REQUESTED)).toBeNull();
  });

  it("applyHeadlineCompletion syncs a mirroring hero alt in the same edit", () => {
    const page = `<!doctype html><html><head><title>${OLD}</title></head><body>
<section class="hero"><img src="assets/hero.jpg" alt="${OLD}"><h1>${OLD}</h1></section>
</body></html>`;
    const out = applyHeadlineCompletion(page, REQUESTED)!;
    expect(out).toContain(`<h1>${REQUESTED}</h1>`);
    expect(out).toContain(`alt="Spring Lake&#39;s Gentle Dog Grooming"`);
    expect(out).not.toContain(OLD);
  });
});

describe("pilot 2026-12-30: exact headline phrasing", () => {
  it("extracts only the headline from 'to exactly: X. Keep everything else…'", () => {
    expect(
      extractHeadlineEditRequest(
        "Change the hero headline to exactly: Edited pilot headline 20261231035054. Keep everything else the same. Do not publish.",
      ),
    ).toBe("Edited pilot headline 20261231035054");
  });
});

describe("keep-exactly is a do-not-touch instruction, not copy (2026-12-31)", () => {
  it("stands down on keep/leave exactly-as-it-is phrasing", () => {
    expect(extractExactHeroHeadline("Keep the hero headline exactly as it is.")).toBeNull();
    expect(extractExactHeroHeadline("Leave the headline exactly unchanged")).toBeNull();
    expect(extractHeadlineEditRequest("Keep the hero headline exactly as it is.")).toBeNull();
    expect(
      extractHeadlineEditRequest("Change the hero headline to exactly as it is"),
    ).toBeNull();
  });

  it("still extracts real exact copy, including quoted 'As it is'", () => {
    expect(
      extractExactHeroHeadline('The hero headline must be exactly "As it is"'),
    ).toBe("As it is");
    expect(
      extractExactHeroHeadline("The hero headline must be exactly: Fresh bread daily."),
    ).toBe("Fresh bread daily");
  });
});
