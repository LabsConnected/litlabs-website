// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

// site.compose / site.patch are registered enabled only on the local
// small lane (tool-registry reads the env at registration time), so
// the env must be set before any module in the import graph loads —
// the same setup as agent-loop-v2.compose-readback.test.ts.
vi.hoisted(() => {
  process.env.LITT_LOCAL_SMALL = "1";
});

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

import { runAgentLoopV2, resumeAgentLoopV2 } from "./agent-loop-v2";
import { callLLMWithTools } from "./llm-tool-calling";
import {
  restoreQualityLoopSession,
  noteBuildArtifacts,
  notePreviewReady,
  finalizeQualityLoop,
} from "./quality-loop-flow";

/**
 * Run 13 denial-test defect (2026-12-21) — edit integrity.
 *
 * A MIXED edit on a compose-built project ("Change the main headline
 * to: … — and also add a new photo …") was answered by the step-1
 * deterministic precompute with a FULL recompose: the plan was
 * synthesized from the edit text alone (default hero, pack services),
 * allowOverwrite was pre-declared, and the approved compose
 * regenerated index.html wholesale — the requested headline never
 * landed while unrequested service mutations rode along (Flea baths
 * removed, Teeth brushing restored), and the run closed as a
 * success. The pre-approval write validation now bounces
 * site.compose when the run started from a built page and the
 * request is edit-shaped but not a build/redesign, steering the
 * model to the patch tools.
 *
 * The same file covers the run-13 honesty fix at the loop level: a
 * compose write's own verified read-back now files the static
 * artifact check (TEST evidence), which compose builds previously
 * could never earn from their own segment.
 */

const MIXED_EDIT =
  "Change the main headline to: Spring Lake's happiest dogs start here — and also add a new photo of a groomed dog at the very top of the page.";
const OLD_HEADLINE = "Gentle Grooming & Spa for Spring Lake Dogs";
const BUILT_PAGE = [
  "<!DOCTYPE html>",
  "<html><head><title>Spring Lake Dog Grooming</title></head><body>",
  `<header><h1>${OLD_HEADLINE}</h1></header>`,
  "<main>",
  '<section class="services"><h2>Services</h2>',
  '<div class="card"><h3>Baths</h3><p>A bath washes your dog\'s coat.</p></div>',
  '<div class="card"><h3>Haircuts</h3><p>A haircut trims and styles your dog\'s coat.</p></div>',
  '<div class="card"><h3>Flea baths</h3><p>A flea bath is a bath with flea-treatment shampoo.</p></div>',
  "</section>",
  '<section class="gallery"><h2>Gallery</h2></section>',
  "</main>",
  "</body></html>",
].join("\n");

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

function memoryTransport(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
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

const COMPOSE_PLAN = {
  title: "Spring Lake Dog Grooming",
  hero: { heading: OLD_HEADLINE, subheading: "Warm and professional", cta: "Book a groom", image: "dog grooming" },
  sections: [
    { kind: "services", heading: "Services", items: [{ title: "Full groom", text: "Bath plus breed-standard haircut." }] },
    { kind: "footer", text: "Spring Lake, Michigan" },
  ],
  allowOverwrite: true,
};

const actConfig = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "auto" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
};

describe("run 13 — edit-shaped recompose bounce", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a mixed edit on a built page: site.compose is bounced pre-approval and the page is untouched", async () => {
    const { transport, files } = memoryTransport({ "index.html": BUILT_PAGE });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(MIXED_EDIT, transport, actConfig);

    // The compose never became an approval card and never executed.
    expect(result.pendingApproval).toBeUndefined();
    const bounce = result.toolCalls.find((t) => t.toolId === "site.compose");
    expect(bounce?.success).toBe(false);
    expect(bounce?.summary).toContain("edit-shaped request on an existing page");
    // The page is byte-identical: no wholesale regeneration, so the
    // unrequested service mutations of the live defect cannot ride
    // along (Flea baths survives; no Teeth brushing appears).
    expect(files.get("index.html")).toBe(BUILT_PAGE);
    expect(files.get("index.html")).toContain("Flea baths");
    expect(files.get("index.html")).not.toContain("Teeth brushing");
  });

  it("P0-4: 'make the header blue' on a built page is bounced pre-approval, same as the mixed edit", async () => {
    const { transport, files } = memoryTransport({ "index.html": BUILT_PAGE });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("Make the header blue", transport, actConfig);

    expect(result.pendingApproval).toBeUndefined();
    const bounce = result.toolCalls.find((t) => t.toolId === "site.compose");
    expect(bounce?.success).toBe(false);
    expect(bounce?.summary).toContain("edit-shaped request on an existing page");
    expect(files.get("index.html")).toBe(BUILT_PAGE);
  });

  it("control: 'make the site dark' is NOT bounced — a whole-site style request still reaches the compose approval gate (flagged, not reclassified)", async () => {
    const { transport } = memoryTransport({ "index.html": BUILT_PAGE });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("Make the site dark", transport, actConfig);
    expect(result.pendingApproval?.toolId).toBe("site.compose");
  });

  it("control: a genuine rebuild request on a built page still reaches the compose approval gate", async () => {
    const { transport } = memoryTransport({ "index.html": BUILT_PAGE });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("Rebuild my website with a fresh design", transport, actConfig);
    expect(result.pendingApproval?.toolId).toBe("site.compose");
  });

  it("control: a build brief on a fresh project still reaches the compose approval gate", async () => {
    const { transport } = memoryTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths.",
      transport,
      actConfig,
    );
    expect(result.pendingApproval?.toolId).toBe("site.compose");
  });
});

describe("run 13 — compose read-back files the static artifact check (TEST evidence)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    // Registration already happened at import (above). The small-lane
    // flag would skip the quality session, so clear it for this run:
    // the production combination is a cloud run — compose available
    // AND the quality session live.
    delete process.env.LITT_LOCAL_SMALL;
  });
  afterEach(() => {
    process.env.LITT_LOCAL_SMALL = "1";
  });

  it("an approved compose build earns TEST evidence from its own verified read-back", async () => {
    const { transport, files } = memoryTransport();
    const qualityLoop = {
      enabled: true,
      runId: "run-13-honesty",
      projectId: "p-test",
      userId: "u-test",
    };
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", COMPOSE_PLAN))
      .mockResolvedValueOnce(doneReply);

    const paused = await runAgentLoopV2(
      "Build a website for my dog grooming business in Spring Lake, Michigan.",
      transport,
      { ...actConfig, qualityLoop },
    );
    expect(paused.pendingApproval?.toolId).toBe("site.compose");

    const gate = paused.pendingApproval!;
    const result = await resumeAgentLoopV2(
      {
        pausedMessages: gate.pausedMessages,
        toolId: gate.toolId,
        toolCallId: gate.toolCallId,
        inputs: gate.inputs,
        decision: "approved",
        config: {
          ...actConfig,
          qualityLoop: { ...qualityLoop, state: paused.qualityLoopState },
        },
        stepsUsedBeforePause: gate.stepsUsedAtPause ?? 1,
        hadInterveningMutation: gate.hadInterveningMutationAtPause ?? false,
        priorToolCalls: gate.priorToolCalls,
      },
      transport,
    );

    expect(files.get("index.html")).toContain("Spring Lake Dog Grooming");
    // The regression, stated precisely: before the fix, a compose
    // build's verified read-back was dropped by noteReadBackToSession
    // (site.compose was not a "file-edit" tool), so NO static
    // artifact check observation ever entered the session from the
    // loop — the only TEST filing anywhere was the approval
    // boundary's length-based guess, now removed. The session
    // snapshot must now carry the artifact-check observation the
    // compose's own read-back produced.
    const snapshot = result.qualityLoopState as unknown as {
      observations?: Array<{ stage: string; evidence: { summary: string } }>;
    };
    const artifactObs = (snapshot.observations ?? []).filter(
      (o) => o.stage === "test" && o.evidence.summary.startsWith("Static artifact check passed"),
    );
    expect(artifactObs.length).toBeGreaterThanOrEqual(1);
    expect(artifactObs[0].evidence.summary).toContain("index.html");
    // And the boundary re-finalization the approvals route performs
    // (restore, file preview evidence, re-finalize) can now advance
    // past RUN on real evidence — the stage the segment verdict
    // could never pass from inside the loop.
    expect(result.qualityLoopState).toBeDefined();
    const session = restoreQualityLoopSession(result.qualityLoopState!);
    expect(session).not.toBeNull();
    noteBuildArtifacts(session!, ["index.html"]);
    notePreviewReady(session!, "/api/preview/p-test/");
    const finale = finalizeQualityLoop(session!, { deployRequested: false });
    expect(finale.verdict.missing).not.toContain("run");
  }, 60_000);
});
