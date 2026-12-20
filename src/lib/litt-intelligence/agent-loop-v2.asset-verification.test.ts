// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * P0 R3 (execution integrity) — referenced-asset existence at build
 * completion (audit D3/D4).
 *
 * The defect: the site-enrich audit computed brokenRefs (local assets
 * the built pages reference that do not exist) and the loop dropped
 * them — only placeholderRefs reached the quality gate, and
 * settleRunOutcome had no asset condition. The first existence check
 * a missing file ever met was the deploy validator at publish (the
 * 2026-11-26 acceptance run discovered its missing images exactly
 * there, after the build had "completed").
 *
 * The contract these tests pin:
 *   - a build whose page references a missing local asset CANNOT
 *     settle as success — the settlement carries a missing_assets
 *     contributor naming the file;
 *   - the bounded in-scope repair (the existing enrichment pass)
 *     runs first: when it repairs the reference, the build settles
 *     clean;
 *   - runs the per-mutation enrichment pass never fires for
 *     (deploy-only shape: no HTML-touching mutation) are verified by
 *     the same audit at the loop tail.
 */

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
// No stock image is ever available: enrichment's repair of a missing
// image reference falls back to the honest local placeholder SVG,
// which exists on disk — the reference is repaired, not faked.
vi.mock("@/lib/site-enrich/resolver", () => ({
  resolveSlotImage: vi.fn(async () => null),
  // Run-6: enrich consults the candidate list first; no stock
  // candidates exist in these fixtures, so the list is empty and
  // the single-pick path above carries the run.
  resolveSlotCandidates: vi.fn(async () => []),
}));

import { runAgentLoopV2 } from "./agent-loop-v2";
import { callLLMWithTools } from "./llm-tool-calling";

// A page whose stylesheet references a font file that is never
// written. Enrichment's repair pass deliberately skips non-image CSS
// refs (only image-shaped refs get the image pipeline), so this
// broken reference survives repair deterministically.
const FONT_PAGE = [
  "<!DOCTYPE html>",
  "<html><head><title>Sunny Crust Bakery</title>",
  "<style>@font-face { font-family: 'Crust'; src: url('fonts/main.woff2'); }",
  "body { background: #ffffff; color: #1c1917; font-family: 'Crust', sans-serif; }</style>",
  "</head><body><h1>Sunny Crust Bakery</h1><p>Fresh from the oven.</p></body></html>",
].join("\n");

// A page referencing a hero image that is never written. This one
// enrichment CAN repair (image-shaped ref → placeholder substitution).
const IMG_PAGE = [
  "<!DOCTYPE html>",
  "<html><head><title>Sunny Crust Bakery</title>",
  "<style>body { background: #ffffff; color: #1c1917; }</style>",
  "</head><body><h1>Sunny Crust Bakery</h1>",
  '<img src="assets/images/hero.jpg" alt="Fresh croissants on the bakery counter">',
  "<p>Fresh from the oven.</p></body></html>",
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
  text: "Your bakery site is ready.",
  toolCalls: [],
  finishReason: "stop",
  model: "test-model",
};

/** Directory-aware in-memory transport (static workspace: no git). */
function makeTransport() {
  const files = new Map<string, string>();
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    lastCheckpointError: null as string | null,
    createCheckpointBeforeMutation: vi.fn(async () => null),
    readFile: vi.fn(async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`404 not found: ${p}`);
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (p: string, content: string) => {
      files.set(p, content);
      return { saved: true };
    }),
    listFiles: vi.fn(async (dir: string) => {
      const prefix = dir === "" || dir === "." ? "" : `${dir.replace(/\/$/, "")}/`;
      const entries = new Map<string, string>();
      for (const k of files.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const seg = rest.split("/")[0];
        // The real terminal server labels directories "folder" — the
        // mock must match production or the recursion bug it guards
        // against stays invisible (staging acceptance 2026-11-28).
        entries.set(seg, rest.includes("/") ? "folder" : "file");
      }
      return { entries: [...entries].map(([name, type]) => ({ name, type })) };
    }),
    gitStatus: vi.fn(async () => ({
      branch: "main",
      ahead: 0,
      behind: 0,
      staged: [],
      modified: [],
      untracked: [],
      clean: true,
    })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

const autoConfig = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "auto" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
};

describe("P0 R3 — build-completion asset verification", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a build referencing a missing local asset cannot settle as success", async () => {
    const { transport } = makeTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: FONT_PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      autoConfig,
    );

    const missing = (result.failureContributors ?? []).find((c) => c.kind === "missing_assets");
    expect(missing).toBeDefined();
    expect(missing?.detail).toContain("fonts/main.woff2");
    expect(result.completedWithWarning).toBeUndefined();
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(false);
  });

  it("settles clean when the enrichment repair fixes the reference first", async () => {
    const { transport, files } = makeTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: IMG_PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      autoConfig,
    );

    // The repair actually happened: the placeholder was persisted and
    // the page now references a file that exists.
    expect(files.has("assets/images/placeholder.svg")).toBe(false);
    expect(files.get("index.html")).not.toContain("assets/images/hero.jpg");
    expect(
      (result.failureContributors ?? []).some((c) => c.kind === "missing_assets"),
    ).toBe(false);
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(true);
  });

  it("does not attribute a pre-existing page's broken refs to a run that wrote and shipped nothing", async () => {
    const { transport, files } = makeTransport();
    // The starter page a fresh project ships with already references a
    // font that does not exist. This run only reads it and answers —
    // no write, no deploy — so the dangling reference is not this
    // run's defect and must not enter its settlement (staging J2,
    // 2026-11-28: the starter page's refs were folded into a failed
    // run's quality verdict).
    files.set("index.html", FONT_PAGE);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.list", { projectId: "p-test", path: "." }),
      )
      .mockResolvedValueOnce(
        toolCallReply("tc-2", "files.read", { projectId: "p-test", path: "index.html" }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a coffee shop called Morning Bean Coffee",
      transport,
      autoConfig,
    );

    expect(
      (result.failureContributors ?? []).some((c) => c.kind === "missing_assets"),
    ).toBe(false);
  });

  it("verifies runs the enrichment pass never fires for (no HTML-touching mutation)", async () => {
    const { transport, files } = makeTransport();
    // The broken page already sits in the workspace (written by an
    // earlier run); this run only adds a notes file — enrichment's
    // per-mutation gating never triggers, so only the tail
    // verification can catch the dangling reference before a publish
    // would.
    files.set("index.html", FONT_PAGE);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "notes.txt", content: "Opening hours draft" }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Add a notes file to my bakery project",
      transport,
      autoConfig,
    );

    const missing = (result.failureContributors ?? []).find((c) => c.kind === "missing_assets");
    expect(missing).toBeDefined();
    expect(missing?.detail).toContain("fonts/main.woff2");
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(false);
  });
});

describe("P0 failure truthfulness — model exhaustion is not an unverified build (staging J2, 2026-11-28)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a run that dies on exhausted model routes settles with the model failure, not the build-verification stamp", async () => {
    const { transport, files } = makeTransport();
    files.set("index.html", FONT_PAGE);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.list", { projectId: "p-test", path: "." }),
      )
      .mockResolvedValueOnce(
        toolCallReply("tc-2", "files.read", { projectId: "p-test", path: "index.html" }),
      )
      .mockRejectedValueOnce(
        new Error(
          "All tool-calling models failed. Attempts: openrouter/nvidia/nemotron-3.5-super-vl:free(bad_response, 22870ms); openrouter/google/gemma-4-31b-it:free(rate_limited)",
        ),
      );

    const result = await runAgentLoopV2(
      "Build a one-page website for a coffee shop called Morning Bean Coffee",
      transport,
      { ...autoConfig, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 } },
    );

    expect(result.modelFailed).toContain("LiTT hit a snag reaching its models");
    expect(result.failedHonestly ?? "").not.toContain("could not be verified");
    expect(
      (result.failureContributors ?? []).some((c) =>
        (c.detail ?? "").includes("could not be verified"),
      ),
    ).toBe(false);
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(false);
  });
});

describe("thin image coverage — marketing pages need >=3 distinct photos", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  const marketingPage = (imgs: string[]) =>
    [
      "<!DOCTYPE html>",
      '<html><head><title>Sunny Crust Bakery</title>',
      "<style>body { font-family: sans-serif; }</style></head>",
      '<body><section class="hero"><h1>Sunny Crust Bakery</h1>',
      ...imgs.map((src, i) => `<img src="${src}" alt="Bakery photo ${i + 1}">`),
      "<p>Fresh from the oven.</p></section>",
      '<section class="menu"><h2>Our Menu</h2><ul><li>Croissant</li><li>Sourdough</li></ul>',
      "</section></body></html>",
    ].join("\n");

  const qualityConfig = (runId: string, userRequest: string) => ({
    ...autoConfig,
    qualityLoop: { enabled: true as const, runId, projectId: "p-test", userId: "u-test", userRequest },
  });

  // Run-6 settlement (2026-12-20): thin coverage with SOME real
  // photography rides coverageWarnings — a closing-text flag, never a
  // verdict blocker and never placeholderRefs (blocking TEST
  // passability deadlocked the stage sweep before deploy/verify
  // evidence could file, staging golden runs 2026-11-30). Only a
  // ZERO-photo page from a run that created the page still rides
  // coverageFindings and blocks.
  const thinRefs = (result: Awaited<ReturnType<typeof runAgentLoopV2>>) =>
    (result.qualityLoopState?.state?.visualAudit?.coverageFindings ?? []).filter((r) =>
      /thin image coverage/.test(r),
    );
  const thinWarnings = (result: Awaited<ReturnType<typeof runAgentLoopV2>>) =>
    (result.qualityLoopState?.state?.visualAudit?.coverageWarnings ?? []).filter((r) =>
      /thin image coverage/.test(r),
    );

  it("settles a two-photo build as a flagged completion, not a failure (run-6 settlement)", async () => {
    const { transport, files } = makeTransport();
    files.set("assets/images/hero.jpg", "jpg-a");
    files.set("assets/images/menu.jpg", "jpg-b");
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", {
          projectId: "p-test",
          path: "index.html",
          content: marketingPage(["assets/images/hero.jpg", "assets/images/menu.jpg"]),
        }),
      );

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      qualityConfig("run-thin-2", "Build a bakery site"),
    );

    expect(thinRefs(result)).toHaveLength(0);
    expect(thinWarnings(result)).toHaveLength(1);
    expect(thinWarnings(result)[0]).toContain("2 distinct photo(s)");
    expect(
      (result.qualityLoopState?.state?.visualAudit?.placeholderRefs ?? []).filter((r) =>
        /thin image coverage/.test(r),
      ),
    ).toHaveLength(0);
    // The coverage gap no longer enters the verdict: this fixture's
    // full-scope gate still lacks stage evidence (no project checks
    // run in it), so the verdict reason is asserted for what it must
    // NOT say — coverage is a flag now, not a failure reason. The
    // hard completion proof rides the edit-run test below, whose
    // gate this fixture can satisfy.
    const verdictEvent = result.events.find((e) => e.type === "quality_verdict");
    expect(
      verdictEvent && "reason" in verdictEvent ? verdictEvent.reason : "",
    ).not.toContain("Thin image coverage");
    // And the closing text names the gap.
    expect(result.finalText).toContain("fewer real photographs");
  });

  it("counts the same photo reused across sections once — and completes with the gap flagged (run 6's exact shape)", async () => {
    const { transport, files } = makeTransport();
    files.set("assets/images/only.jpg", "jpg-a");
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", {
          projectId: "p-test",
          path: "index.html",
          content: marketingPage([
            "assets/images/only.jpg",
            "assets/images/only.jpg",
            "assets/images/only.jpg",
          ]),
        }),
      );

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      qualityConfig("run-thin-dup", "Build a bakery site"),
    );

    expect(thinRefs(result)).toHaveLength(0);
    expect(thinWarnings(result)).toHaveLength(1);
    expect(thinWarnings(result)[0]).toContain("1 distinct photo(s)");
    const verdictEvent = result.events.find((e) => e.type === "quality_verdict");
    expect(
      verdictEvent && "reason" in verdictEvent ? verdictEvent.reason : "",
    ).not.toContain("Thin image coverage");
    // Defect 4: the closing text states the verified file reality
    // (and names the coverage gap) instead of leaving a generic
    // failure line — run 6's closing text had neither.
    expect(result.finalText).toContain("File check:");
    expect(result.finalText).toContain("fewer real photographs");
  });

  it("still blocks a build whose page ships zero photographs", async () => {
    const { transport } = makeTransport();
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", {
          projectId: "p-test",
          path: "index.html",
          content: marketingPage([]),
        }),
      );

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      qualityConfig("run-thin-0", "Build a bakery site"),
    );

    expect(thinRefs(result)).toHaveLength(1);
    expect(thinRefs(result)[0]).toContain("0 distinct photo(s)");
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(false);
    // Defect 4: even here, the closing text states what was written.
    expect(result.finalText).toContain("File check:");
  });

  it("does not fail an edit run for the pre-existing page's thin coverage (run 6 follow-up edit)", async () => {
    const { transport, files } = makeTransport();
    // The page and its single photo pre-date this run (an earlier
    // build's state); this run only changes the headline text.
    files.set("assets/images/only.jpg", "jpg-a");
    files.set("index.html", marketingPage(["assets/images/only.jpg"]));
    const edited = marketingPage(["assets/images/only.jpg"]).replace(
      "Sunny Crust Bakery</h1>",
      "Sunny Crust Bakery — Fresh Daily</h1>",
    );
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", {
          projectId: "p-test",
          path: "index.html",
          content: edited,
        }),
      );

    const result = await runAgentLoopV2(
      "Change the headline to add Fresh Daily",
      transport,
      qualityConfig("run-thin-edit", "Change the headline to add Fresh Daily"),
    );

    expect(thinRefs(result)).toHaveLength(0);
    expect(thinWarnings(result)).toHaveLength(1);
    const finished = result.events.find((e) => e.type === "finished");
    expect(finished && "success" in finished ? finished.success : undefined).toBe(true);
    expect(files.get("index.html")).toContain("Fresh Daily");
  });

  it("does not flag a marketing page with three distinct existing photos", async () => {
    const { transport, files } = makeTransport();
    for (const n of ["hero", "gallery", "team"]) files.set(`assets/images/${n}.jpg`, `jpg-${n}`);
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", {
          projectId: "p-test",
          path: "index.html",
          content: marketingPage([
            "assets/images/hero.jpg",
            "assets/images/gallery.jpg",
            "assets/images/team.jpg",
          ]),
        }),
      );

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      qualityConfig("run-thin-ok", "Build a bakery site"),
    );

    expect(thinRefs(result)).toHaveLength(0);
  });

  it("does not flag a text-only page without marketing sections", async () => {
    const { transport } = makeTransport();
    const NOTES_PAGE = [
      "<!DOCTYPE html>",
      "<html><head><title>Meeting Notes</title></head>",
      "<body><h1>Meeting Notes</h1><p>Agenda and action items.</p></body></html>",
    ].join("\n");
    vi.mocked(callLLMWithTools).mockResolvedValue(doneReply);
    vi.mocked(callLLMWithTools).mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: NOTES_PAGE }),
      );

    const result = await runAgentLoopV2(
      "Write up the meeting notes as a simple page",
      transport,
      qualityConfig("run-notes", "Write up the meeting notes as a simple page"),
    );

    expect(thinRefs(result)).toHaveLength(0);
  });
});

