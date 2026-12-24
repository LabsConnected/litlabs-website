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

const runAllProjectChecksMock = vi.fn();
const saveProjectCheckRunMock = vi.fn(async (..._args: unknown[]) => true);
vi.mock("@/lib/projects/project-checks", () => {
  class ProjectChecksUnavailableError extends Error {
    readonly status: number;
    readonly body: Record<string, unknown>;
    constructor(status: number, body: Record<string, unknown>) {
      super(typeof body.error === "string" ? body.error : "Project checks unavailable");
      this.name = "ProjectChecksUnavailableError";
      this.status = status;
      this.body = body;
    }
  }
  const CHECK_DEFS = [
    ["build", "Build"],
    ["typecheck", "TypeScript"],
    ["lint", "Lint"],
    ["test", "Test"],
    ["security", "Security"],
    ["accessibility", "Accessibility"],
    ["performance", "Performance"],
  ] as const;
  const unavailableCheckSet = (reason: string, carried?: unknown) => {
    const carriedById = new Map<string, Record<string, unknown>>();
    if (Array.isArray(carried)) {
      for (const entry of carried) {
        if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
          carriedById.set((entry as { id: string }).id, entry as Record<string, unknown>);
        }
      }
    }
    const checks = CHECK_DEFS.map(([id, label]) => {
      const entry = carriedById.get(id);
      return {
        id,
        label,
        status: "unavailable" as const,
        source: typeof entry?.source === "string" ? entry.source : "Active project workspace",
        timestamp: new Date().toISOString(),
        output: null,
        error: typeof entry?.error === "string" ? entry.error : reason,
      };
    });
    return {
      checks,
      summary: { total: 7, passed: 0, failed: 0, notConfigured: 0, changedFileCount: 0 },
    };
  };
  return {
    ProjectChecksUnavailableError,
    runAllProjectChecks: (...args: unknown[]) => runAllProjectChecksMock(...args),
    saveProjectCheckRun: (...args: unknown[]) => saveProjectCheckRunMock(...args),
    completionChecksFailureMessage: (failed: Array<{ label: string }>) =>
      `The build finished and the files are saved, but the automatic checks did not all pass — ` +
      `${failed.map((c) => c.label).join(", ")} failed. The full results are in the Checks panel. ` +
      `I can't call this build successful until those checks pass.`,
    completionChecksUnavailableNote: (reason: string) =>
      `IMPORTANT — the automatic checks did NOT run for this build: ${reason}. ` +
      `Nothing verified the finished site, so treat this build as unchecked: the Checks panel ` +
      `shows the checks as unavailable rather than passed, and they can be run from there ` +
      `once the workspace is reachable.`,
    completionChecksNotSavedNote: () =>
      `Note: the automatic checks ran for this build, but their results could not be ` +
      `saved — the Checks panel and the Jobs tab will show them as not run. You can ` +
      `run the checks again from the Checks panel.`,
    completionChecksNotConfiguredNote: () =>
      `IMPORTANT — the automatic checks ran for this build, but none of them are ` +
      `configured for this project (it has no build, test, lint or audit scripts, ` +
      `and no configured equivalents for the rest), so nothing actually verified ` +
      `the finished site. Treat this build as unchecked: the Checks panel and the ` +
      `Jobs tab show every check as "Not configured" with the run's time, and the ` +
      `checks will run for real once the project has scripts configured.`,
    completionChecksPartiallyNotConfiguredNote: (notConfigured: Array<{ label: string }>) =>
      `Note: some automatic checks are not configured for this project and did not ` +
      `run: ${notConfigured.map((c) => c.label).join(", ")}. The checks that did run passed — their results are in the ` +
      `Checks panel and the Jobs tab.`,
    completionChecksUnavailableNotSavedNote: (reason: string) =>
      `IMPORTANT — the automatic checks did NOT run for this build: ${reason}. ` +
      `Nothing verified the finished site, so treat this build as unchecked — and ` +
      `this could not be recorded either, so the Checks panel will show the checks ` +
      `as not run. They can be run from the Checks panel once the workspace is reachable.`,
    unavailableCheckSet,
    unavailableCheckSetFromError: (error: InstanceType<typeof ProjectChecksUnavailableError>) =>
      unavailableCheckSet(error.message, error.body?.checks),
  };
});

import { runAgentLoopV2 } from "./agent-loop-v2";
import { callLLMWithTools } from "./llm-tool-calling";
import { ProjectChecksUnavailableError } from "@/lib/projects/project-checks";

/**
 * ACC-07 Item 2 — automatic checks at build completion. Acceptance
 * Run 1 on c15099b4 left all seven Checks at "Not run" after a
 * completed build. Now: a build that lands mutations runs all seven
 * before it may settle; results stream as build_result events (Jobs)
 * and persist (Checks panel); a failed check settles the run
 * honestly failed.
 */

const PAGE = [
  "<!DOCTYPE html>",
  "<html><head><title>Sunny Crust Bakery</title>",
  "<style>body { background: #ffffff; color: #1c1917; }</style>",
  "</head><body><h1>Sunny Crust Bakery</h1><p>Fresh from the oven.</p></body></html>",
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

function memoryTransport() {
  const files = new Map<string, string>();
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
    listFiles: vi.fn(async (dir: string) => ({
      entries: [...files.keys()]
        .filter((k) => (dir === "." ? !k.includes("/") : k.startsWith(`${dir}/`)))
        .map((k) => ({ name: k.split("/").pop() as string, type: "file" })),
    })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

function checksOutcome(failedIds: string[] = []) {
  const defs = [
    ["build", "Build"],
    ["typecheck", "TypeScript"],
    ["lint", "Lint"],
    ["test", "Test"],
    ["security", "Security"],
    ["accessibility", "Accessibility"],
    ["performance", "Performance"],
  ] as const;
  const checks = defs.map(([id, label]) => ({
    id,
    label,
    status: failedIds.includes(id)
      ? ("failed" as const)
      : id === "accessibility" || id === "performance"
        ? ("not_configured" as const)
        : ("passed" as const),
    source: "Workspace",
    timestamp: new Date().toISOString(),
    durationMs: 25,
  }));
  return {
    checks,
    changedFiles: ["index.html"],
    pendingApprovals: [],
    checkpoints: [],
    summary: {
      total: 7,
      passed: checks.filter((c) => c.status === "passed").length,
      failed: failedIds.length,
      notConfigured: 2,
      changedFileCount: 1,
    },
    project: { id: "p-test", name: "Bakery", branch: "main", workspaceStatus: "ready" },
    totalDurationMs: 175,
  };
}

const config = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "auto" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
  userId: "u-test",
  conversationId: "conv-1",
  actionContext: {
    actionRunId: "run-1",
    userId: "u-test",
    projectId: "p-test",
    conversationId: "conv-1",
  },
};

describe("ACC-07 Item 2 — automatic checks at build completion", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    runAllProjectChecksMock.mockReset();
    saveProjectCheckRunMock.mockClear();
  });

  it("runs all seven checks, streams their results, and persists them tied to the conversation", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(runAllProjectChecksMock).toHaveBeenCalledWith({ projectId: "p-test", userId: "u-test" });
    const buildResults = result.events.filter((e) => e.type === "build_result");
    // ACC-08: the tail layout verdict ("Layout") streams first, then
    // the Design Intelligence header/nav verdict, then the FR-074
    // fabrication verdict, then the project checks in order.
    // Run 13 follow-up (2026-12-22): the two not-configured checks
    // (Accessibility, Performance in this fixture) no longer stream
    // as build_result events — streamed with passed:false they
    // persisted as "Check failed" entries for checks that never
    // ran, contradicting the gate verdict and the closing's own
    // not-configured note. They still persist in the saved check
    // set (asserted below via saveProjectCheckRun).
    expect(buildResults.map((e) => (e as { check: string }).check)).toEqual([
      "Layout",
      "Header/nav",
      "Fabricated content",
      "Build",
      "TypeScript",
      "Lint",
      "Test",
      "Security",
    ]);
    // No streamed result claims a failure for a check that ran and
    // passed, and the not-configured pair appears nowhere in the
    // stream — neither as pass nor as fail.
    for (const e of buildResults) {
      expect((e as { passed: boolean }).passed).toBe(true);
    }
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p-test", userId: "u-test", conversationId: "conv-1" }),
    );
  });

  it("streams no 'failed' results when every check is not configured (run 13 follow-up)", async () => {
    // Run 13's edit run: the Activity log listed 8 "Check failed"
    // entries under a "Quality gate passed" verdict while the
    // closing said the checks were "Not configured" — because
    // not_configured checks streamed as build_result passed:false.
    // A script-less static project (every check not configured)
    // must stream NO project-check results at all, must not fail
    // the run, and its closing must carry the loud not-configured
    // note — one coherent story across log, panel, and closing.
    const { transport } = memoryTransport();
    const defs = [
      ["build", "Build"],
      ["typecheck", "TypeScript"],
      ["lint", "Lint"],
      ["test", "Test"],
      ["security", "Security"],
      ["accessibility", "Accessibility"],
      ["performance", "Performance"],
    ] as const;
    runAllProjectChecksMock.mockResolvedValue({
      checks: defs.map(([id, label]) => ({
        id,
        label,
        status: "not_configured" as const,
        source: "Workspace",
        timestamp: new Date().toISOString(),
        durationMs: 0,
      })),
      changedFiles: ["index.html"],
      pendingApprovals: [],
      checkpoints: [],
      summary: { total: 7, passed: 0, failed: 0, notConfigured: 7, changedFileCount: 1 },
      project: { id: "p-test", name: "Bakery", branch: "main", workspaceStatus: "ready" },
      totalDurationMs: 10,
    });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    const buildResults = result.events.filter((e) => e.type === "build_result");
    // Only the three page judges stream; none of the seven project
    // checks appears, and nothing in the stream reports a failure.
    expect(buildResults.map((e) => (e as { check: string }).check)).toEqual([
      "Layout",
      "Header/nav",
      "Fabricated content",
    ]);
    expect(buildResults.every((e) => (e as { passed: boolean }).passed)).toBe(true);
    // The not-configured fact is still persisted and still loud in
    // the closing — it is just no longer dressed as seven failures.
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p-test", userId: "u-test", conversationId: "conv-1" }),
    );
    expect(result.finalText).toContain("none of them are configured for this project");
  });

  it("settles honestly failed when a check fails — never a clean success", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome(["typecheck"]));
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeTruthy();
    expect(result.failedHonestly).toContain("automatic checks did not all pass");
    expect(result.failedHonestly).toContain("TypeScript");
    // Run-6 defect 4: the run failed, but its page verifiably
    // landed — the closing text carries the verified file statement
    // after the honest failure, never the failure alone.
    expect(result.finalText).toContain(result.failedHonestly!);
    expect(result.finalText).toContain("File check:");
    expect(result.finalText).toContain("1 file verified (index.html)");
  });

  it("does not run checks for a run that mutated nothing", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "The bakery opens at 7 AM.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2("When does the bakery open?", transport, config);

    expect(result.failedHonestly).toBeUndefined();
    expect(runAllProjectChecksMock).not.toHaveBeenCalled();
  });

  // ACC-08 Defect 1 — this test REPLACES the ACC-07 expectation that
  // blessed the silent swallow (a rejecting runAllProjectChecks used
  // to produce a clean success with zero trace — the exact shape of
  // Acceptance Run 1 on ba16d435). Larry's ruling: the build still
  // counts, but a throw in the checks path MUST leave a persisted
  // unavailable set and a loud visible note. If either disappears,
  // this test fails.
  it("does not fail the build when the checks cannot run — but persists the unavailable set and says so loudly", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockRejectedValue(new Error("workspace not ready"));
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    // The build's own evidence decides its outcome — no false failure.
    expect(result.failedHonestly).toBeUndefined();
    // …but never silent: the loud note rides the result and the
    // closing text.
    expect(result.checksNote).toBeTruthy();
    expect(result.checksNote).toContain("automatic checks did NOT run");
    expect(result.checksNote).toContain("workspace not ready");
    expect(result.finalText).toContain("automatic checks did NOT run");
    // The unavailable set was persisted (all seven, status
    // unavailable) so the panel and Jobs show the truth.
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p-test",
        userId: "u-test",
        conversationId: "conv-1",
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "build", status: "unavailable" }),
          expect.objectContaining({ id: "performance", status: "unavailable" }),
        ]),
      }),
    );
    const savedChecks = (saveProjectCheckRunMock.mock.calls[0]?.[0] as { checks: unknown[] }).checks;
    expect(savedChecks).toHaveLength(7);
    // No check is dressed up as passed or failed — the only
    // build_results are the Layout verdict, the Design
    // Intelligence header/nav verdict and the FR-074 fabrication
    // verdict, which really did run.
    const buildResults = result.events.filter((e) => e.type === "build_result");
    expect(buildResults.map((e) => (e as { check: string }).check)).toEqual(["Layout", "Header/nav", "Fabricated content"]);
  });

  it("persists the unavailable set CARRIED by a ProjectChecksUnavailableError (workspace-not-ready 422)", async () => {
    const { transport } = memoryTransport();
    const carried = [
      "build",
      "typecheck",
      "lint",
      "test",
      "security",
      "accessibility",
      "performance",
    ].map((id) => ({
      id,
      label: id === "typecheck" ? "TypeScript" : id[0].toUpperCase() + id.slice(1),
      status: "unavailable",
      source: "Active project workspace",
      timestamp: new Date().toISOString(),
      output: null,
      error: "Project workspace is not ready",
    }));
    runAllProjectChecksMock.mockRejectedValue(
      new ProjectChecksUnavailableError(422, { error: "Project workspace is not ready", checks: carried }),
    );
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(result.checksNote).toContain("Project workspace is not ready");
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "build", status: "unavailable", error: "Project workspace is not ready" }),
        ]),
      }),
    );
  });

  it("notes it loudly when the checks ran but their results could not be saved", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    saveProjectCheckRunMock.mockResolvedValueOnce(false);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(result.checksNote).toBeTruthy();
    expect(result.checksNote).toContain("could not be saved");
    expect(result.finalText).toContain("could not be saved");
    // ACC-09 truthfulness: the note must not claim the results live
    // in the Jobs tab — Jobs' durable source is the same persisted
    // set whose save just failed (Acceptance Run 1 on aedb2b05
    // found Jobs empty under the old wording).
    expect(result.checksNote).not.toContain("are in this run's Jobs tab");
    expect(result.checksNote).toContain("will show them as not run");
    expect(result.finalText).toContain("will show them as not run");
  });

  it("when the unavailable set ALSO cannot be saved, the note admits nothing was recorded (ACC-09)", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockRejectedValue(new Error("workspace not ready"));
    saveProjectCheckRunMock.mockResolvedValueOnce(false);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    // The fallback save was attempted…
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "build", status: "unavailable" }),
        ]),
      }),
    );
    // …and because it failed, the note must NOT claim the panel
    // shows the checks as unavailable — it shows them as not run.
    expect(result.checksNote).toContain("automatic checks did NOT run");
    expect(result.checksNote).toContain("could not be recorded");
    expect(result.checksNote).not.toContain("shows the checks as unavailable");
    expect(result.finalText).toContain("could not be recorded");
  });

  it("a run without project context is not a project build: checks skip silently, no note (ACC-09 narrowed)", async () => {
    const { transport } = memoryTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    // Same run, but the action context carries no project: the run
    // is not a project build, so it has no Checks panel and nothing
    // to persist against. The checks skip (logged server-side) and
    // the closing text carries no checks note — the loud-note rule
    // covers project builds whose checks could not run or save.
    const noProjectContextConfig = {
      ...config,
      actionContext: {
        actionRunId: "run-1",
        userId: "u-test",
        conversationId: "conv-1",
      },
    };
    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      noProjectContextConfig,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(runAllProjectChecksMock).not.toHaveBeenCalled();
    expect(saveProjectCheckRunMock).not.toHaveBeenCalled();
    expect(result.checksNote).toBeUndefined();
    expect(result.finalText).not.toContain("automatic checks");
  });

  // ACC-10 Defect 1 — Acceptance Run 1 on 4adcdd4c: the checks ran
  // and persisted, but every one settled "not configured" (a
  // script-less static project), and the closing message said
  // nothing about checks at all — the build read as verified when
  // nothing had verified it. Larry's ACC-08 ruling covers this
  // outcome too: the build counts, the absence of verification is
  // LOUD.
  it("when every check settles not-configured, the build counts but the closing note says loudly that nothing verified it", async () => {
    const { transport } = memoryTransport();
    const allNotConfigured = {
      ...checksOutcome(),
      checks: checksOutcome().checks.map((c) => ({ ...c, status: "not_configured" as const })),
      summary: { total: 7, passed: 0, failed: 0, notConfigured: 7, changedFileCount: 1 },
    };
    runAllProjectChecksMock.mockResolvedValue(allNotConfigured);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(saveProjectCheckRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p-test", conversationId: "conv-1" }),
    );
    expect(result.checksNote).toBeTruthy();
    expect(result.checksNote).toContain("IMPORTANT");
    expect(result.checksNote).toContain("none of them are configured");
    expect(result.checksNote).toContain("nothing actually verified");
    expect(result.finalText).toContain("none of them are configured");
  });

  it("when some checks pass and others are not configured, the note names the ones that did not run", async () => {
    const { transport } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: PAGE }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeUndefined();
    expect(result.checksNote).toBeTruthy();
    expect(result.checksNote).toContain("did not run: Accessibility, Performance");
  });

  // ACC-10 Defect 3 — the quality floor: a full page with no styling
  // at all must not settle as a clean Complete (Acceptance Run 1 on
  // 4adcdd4c shipped exactly that shape and called it done).
  it("settles honestly failed when the written page is a full page with no styling", async () => {
    const { transport } = memoryTransport();
    const barePage = [
      "<!DOCTYPE html>",
      "<html><head><title>Sunny Crust Bakery</title></head><body>",
      "<h1>Sunny Crust Bakery</h1>",
      "<p>Welcome to Sunny Crust Bakery, a neighborhood bakery serving fresh sourdough, croissants, muffins, cakes and pies every morning from seven until three, with coffee, tea and a small lunch menu at midday.</p>",
      "<p>Find us on Main Street, call ahead for large orders, and ask about our weekend baking classes for kids and adults alike.</p>",
      "</body></html>",
    ].join("\n");
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(
        toolCallReply("tc-1", "files.write", { projectId: "p-test", path: "index.html", content: barePage }),
      )
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2(
      "Build a one-page website for a bakery called Sunny Crust Bakery",
      transport,
      config,
    );

    expect(result.failedHonestly).toBeTruthy();
    expect(result.failedHonestly).toContain("no styling at all");
    // Run-6 defect 4: the run failed, but its page verifiably
    // landed — the closing text carries the verified file statement
    // after the honest failure, never the failure alone.
    expect(result.finalText).toContain(result.failedHonestly!);
    expect(result.finalText).toContain("File check:");
    expect(result.finalText).toContain("1 file verified (index.html)");
    // The floor fires before the completion checks — a page this bare
    // never reaches them.
    expect(runAllProjectChecksMock).not.toHaveBeenCalled();
    const qualityEvents = result.events.filter(
      (e) => e.type === "build_result" && (e as { check?: string }).check === "Site quality",
    );
    expect(qualityEvents).toHaveLength(1);
    expect((qualityEvents[0] as { passed?: boolean }).passed).toBe(false);
  });
});
