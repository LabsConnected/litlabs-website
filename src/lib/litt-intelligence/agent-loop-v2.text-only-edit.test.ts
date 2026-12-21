// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await original() as Record<string, unknown>),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));

import {
  runAgentLoopV2,
  resumeAgentLoopV2,
  headlineChangeFromPatchInputs,
  isTextOnlyEditRequest,
  type ResumeInput,
} from "./agent-loop-v2";
import { buildAssistantToolCallMessage, callLLMWithTools, type LLMMessage } from "./llm-tool-calling";

/**
 * Run 11 fixes (2026-12-21) — defects 1 and 4.
 *
 * Defect 1: a headline edit ("Change the main headline to: …") is a
 * text-only edit. Its approved plan covered one file; after the
 * patch landed, the model proposed project.insert_asset — a step
 * outside the plan that surfaced as a surprise mid-run approval
 * card. In a text-only edit run the image-placement tools are now
 * withheld from the offer and refused if emitted anyway (initial
 * segment, resume segment, and the deferred batch alike).
 *
 * Defect 4: the same edit left the hero image's alt text reading
 * the OLD headline. A patch that changes a page's headline now
 * syncs image alts that mirror the old headline, in the same edit.
 */

const HEADLINE_EDIT = "Change the main headline to: Spring Lake's happiest dogs start here";
const BUILD_BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.";

const OLD_HEADLINE = "Gentle Grooming for Spring Lake Dogs";
const NEW_HEADLINE = "Spring Lake's happiest dogs start here";
const PAGE = [
  "<!DOCTYPE html>",
  `<html><head><title>${OLD_HEADLINE}</title></head><body>`,
  `<header><img src="assets/images/hero.jpg" alt="${OLD_HEADLINE}">`,
  `<h1>${OLD_HEADLINE}</h1>`,
  `<nav><a href="#services">Services</a> <a href="#gallery">Gallery</a> <button>Book a groom</button></nav></header>`,
  `<main><img src="assets/images/shop.jpg" alt="The grooming salon interior">`,
  "<p>Warm and professional dog grooming in Spring Lake.</p></main>",
  "</body></html>",
].join("\n");

/** The page plus the asset files it references, so enrichment's
 *  broken-ref repair leaves the images (and their alts) in place. */
const SEEDED = {
  "index.html": PAGE,
  "assets/images/hero.jpg": "hero-bytes",
  "assets/images/shop.jpg": "shop-bytes",
};

const HEADLINE_PATCH = {
  projectId: "p-test",
  path: "index.html",
  patches: [
    {
      search: `<h1>${OLD_HEADLINE}</h1>`,
      replace: `<h1>${NEW_HEADLINE}</h1>`,
    },
  ],
};

function toolCallReply(toolCallId: string, toolId: string, inputs: Record<string, unknown>) {
  return {
    text: "",
    toolCalls: [{ toolCallId, toolId, inputs }],
    finishReason: "tool_calls",
    model: "test-model",
  };
}
const doneReply = {
  text: "Done — I changed the headline.",
  toolCalls: [],
  finishReason: "stop",
  model: "test-model",
};

function memoryTransport(seed?: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(seed ?? {}));
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
    readFile: vi.fn(async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`404 not found: ${p}`);
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (p: string, content: string) => {
      files.set(p, content);
      return { saved: true };
    }),
    applyPatch: vi.fn(
      async (p: string, patches: Array<{ search: string; replace: string }>) => {
        const current = files.get(p);
        if (current === undefined) throw new Error(`404 not found: ${p}`);
        let updated = current;
        for (const patch of patches) {
          if (!updated.includes(patch.search)) {
            throw new Error(`patch search text not found in ${p}`);
          }
          updated = updated.replace(patch.search, () => patch.replace);
        }
        files.set(p, updated);
        return { applied: true };
      },
    ),
    listFiles: vi.fn(async (dir: string) => {
      const prefix = dir === "." || dir === "" ? "" : `${dir.replace(/\/$/, "")}/`;
      const entries: Array<{ name: string; type: string }> = [];
      const dirs = new Set<string>();
      for (const k of files.keys()) {
        if (prefix && !k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash === -1) entries.push({ name: rest, type: "file" });
        else dirs.add(rest.slice(0, slash));
      }
      for (const d of dirs) entries.push({ name: d, type: "folder" });
      return { entries };
    }),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

const actConfig = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "act" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
};

describe("run11 defect 1 — isTextOnlyEditRequest classification", () => {
  it("classifies the Run 11 headline edit as text-only", () => {
    expect(isTextOnlyEditRequest(HEADLINE_EDIT)).toBe(true);
  });

  it("classifies the Run 11 build brief as NOT text-only", () => {
    expect(isTextOnlyEditRequest(BUILD_BRIEF)).toBe(false);
  });

  it("an explicit no-image instruction on an edit is text-only", () => {
    expect(isTextOnlyEditRequest("Don't add any photos, just fix the headline")).toBe(true);
    expect(isTextOnlyEditRequest("Make the homepage headline shorter")).toBe(true);
  });

  it("any image work in the request takes it out of the text-only class", () => {
    expect(isTextOnlyEditRequest("Swap the hero image for a photo of a puppy")).toBe(false);
    expect(isTextOnlyEditRequest("Change the headline and add a photo of the shop")).toBe(false);
    expect(isTextOnlyEditRequest("Add a gallery section with dog photos")).toBe(false);
  });

  it("empty or build-shaped requests are not text-only edits", () => {
    expect(isTextOnlyEditRequest("")).toBe(false);
    expect(isTextOnlyEditRequest(undefined)).toBe(false);
    expect(isTextOnlyEditRequest("Build a website for my bakery")).toBe(false);
  });
});

describe("run11 defect 1 — placement calls in a text-only edit run", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("initial segment: an emitted insert_asset is refused, never an approval card", async () => {
    const { transport } = memoryTransport(SEEDED);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "project.insert_asset", {
          projectId: "p-test",
          url: "https://example.com/dog.jpg",
          name: "hero-dog",
        }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(HEADLINE_EDIT, transport, actConfig);

    expect(result.pendingApproval).toBeUndefined();
    const refusal = result.toolCalls.find((t) => t.toolId === "project.insert_asset");
    expect(refusal?.success).toBe(false);
    expect(refusal?.summary).toMatch(/text-only edit does not place images/i);
    expect(result.cancelled).toBe(false);
  });

  it("resume segment (the Run 11 shape): the approved headline patch lands, a following insert_asset is refused, and the run completes", async () => {
    const { transport, files } = memoryTransport(SEEDED);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-2", "project.insert_asset", {
          projectId: "p-test",
          url: "https://example.com/dog.jpg",
          name: "hero-dog",
        }),
      )
      .mockResolvedValueOnce(doneReply);

    const assistantMsg: LLMMessage = buildAssistantToolCallMessage(
      [{ toolId: "apply_patch", toolCallId: "tc-1", inputs: HEADLINE_PATCH }],
      "Updating your headline.",
      undefined,
    );
    const resume: ResumeInput = {
      pausedMessages: [
        { role: "user", content: HEADLINE_EDIT },
        assistantMsg,
      ],
      toolId: "apply_patch",
      toolCallId: "tc-1",
      inputs: HEADLINE_PATCH,
      decision: "approved",
      config: { ...actConfig },
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
    };

    const result = await resumeAgentLoopV2(resume, transport);

    // The approved patch landed…
    expect(files.get("index.html")).toContain(`<h1>${NEW_HEADLINE}</h1>`);
    // …the surprise insert was refused, not gated…
    expect(result.pendingApproval).toBeUndefined();
    const refusal = result.toolCalls.find((t) => t.toolId === "project.insert_asset");
    expect(refusal?.success).toBe(false);
    expect(refusal?.summary).toMatch(/text-only edit does not place images/i);
    // …and the run completed instead of dying on the extra step.
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeUndefined();
  });

  it("deferred batch: an insert_asset deferred behind the approved patch is refused, not re-gated", async () => {
    const { transport, files } = memoryTransport(SEEDED);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(doneReply);

    const assistantMsg: LLMMessage = buildAssistantToolCallMessage(
      [
        { toolId: "apply_patch", toolCallId: "tc-1", inputs: HEADLINE_PATCH },
        {
          toolId: "project.insert_asset",
          toolCallId: "tc-2",
          inputs: { projectId: "p-test", url: "https://example.com/dog.jpg", name: "hero-dog" },
        },
      ],
      "Updating your headline.",
      undefined,
    );
    const resume: ResumeInput = {
      pausedMessages: [
        { role: "user", content: HEADLINE_EDIT },
        assistantMsg,
      ],
      toolId: "apply_patch",
      toolCallId: "tc-1",
      inputs: HEADLINE_PATCH,
      decision: "approved",
      config: { ...actConfig },
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
      deferredToolCalls: [
        {
          toolCallId: "tc-2",
          toolId: "project.insert_asset",
          inputs: { projectId: "p-test", url: "https://example.com/dog.jpg", name: "hero-dog" },
        },
      ],
    };

    const result = await resumeAgentLoopV2(resume, transport);

    expect(files.get("index.html")).toContain(`<h1>${NEW_HEADLINE}</h1>`);
    expect(result.pendingApproval).toBeUndefined();
    const refusal = result.toolCalls.find((t) => t.toolId === "project.insert_asset");
    expect(refusal?.success).toBe(false);
    expect(refusal?.summary).toMatch(/text-only edit does not place images/i);
    expect(result.cancelled).toBe(false);
  });

  it("a build run is untouched: insert_asset still gates for approval there", async () => {
    const { transport } = memoryTransport(SEEDED);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
      toolCallReply("tc-1", "project.insert_asset", {
        projectId: "p-test",
        url: "https://example.com/dog.jpg",
        name: "hero-dog",
      }),
    );

    const result = await runAgentLoopV2(BUILD_BRIEF, transport, actConfig);

    expect(result.pendingApproval).toBeTruthy();
    expect(result.pendingApproval?.toolId).toBe("project.insert_asset");
  });
});

describe("run11 defect 4 — headline change read off patch inputs", () => {
  it("extracts the old and new headline from an H1 patch pair", () => {
    expect(headlineChangeFromPatchInputs(HEADLINE_PATCH)).toEqual({
      oldText: OLD_HEADLINE,
      newText: NEW_HEADLINE,
    });
  });

  it("stands down for patches that touch no headline", () => {
    expect(
      headlineChangeFromPatchInputs({
        path: "index.html",
        patches: [{ search: "<p>Warm</p>", replace: "<p>Warm and friendly</p>" }],
      }),
    ).toBeNull();
    expect(headlineChangeFromPatchInputs({ path: "index.html", content: "x" })).toBeNull();
    expect(headlineChangeFromPatchInputs(undefined)).toBeNull();
  });

  it("the Run 11 resume shape syncs the hero alt to the new headline in the same edit", async () => {
    const { transport, files } = memoryTransport(SEEDED);
    vi.mocked(callLLMWithTools).mockReset();
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(doneReply);

    const assistantMsg: LLMMessage = buildAssistantToolCallMessage(
      [{ toolId: "apply_patch", toolCallId: "tc-1", inputs: HEADLINE_PATCH }],
      "Updating your headline.",
      undefined,
    );
    const resume: ResumeInput = {
      pausedMessages: [
        { role: "user", content: HEADLINE_EDIT },
        assistantMsg,
      ],
      toolId: "apply_patch",
      toolCallId: "tc-1",
      inputs: HEADLINE_PATCH,
      decision: "approved",
      config: { ...actConfig },
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
    };

    await resumeAgentLoopV2(resume, transport);

    const page = files.get("index.html") ?? "";
    // Hero alt followed the headline (the apostrophe is written
    // entity-escaped, as attribute values are)…
    expect(page).toContain(`alt="Spring Lake&#39;s happiest dogs start here"`);
    expect(page).not.toContain(`alt="${OLD_HEADLINE}"`);
    // …and the independently-worded alt was left alone.
    expect(page).toContain('alt="The grooming salon interior"');
  });
});
