// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

// site.compose is registered enabled only on the local small lane
// (tool-registry reads the env at registration time), so the env
// must be set before any module in the import graph loads.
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
      `${failed.map((c) => c.label).join(", ")} failed.`,
    completionChecksUnavailableNote: (reason: string) =>
      `IMPORTANT — the automatic checks did NOT run for this build: ${reason}.`,
    completionChecksNotSavedNote: () => "Note: the automatic checks ran but could not be saved.",
    completionChecksNotConfiguredNote: () => "IMPORTANT — no automatic checks are configured.",
    completionChecksPartiallyNotConfiguredNote: (notConfigured: Array<{ label: string }>) =>
      `Note: some automatic checks are not configured: ${notConfigured.map((c) => c.label).join(", ")}.`,
    completionChecksUnavailableNotSavedNote: (reason: string) =>
      `IMPORTANT — the automatic checks did NOT run for this build: ${reason}.`,
    unavailableCheckSet,
    unavailableCheckSetFromError: (error: InstanceType<typeof ProjectChecksUnavailableError>) =>
      unavailableCheckSet(error.message, error.body?.checks),
  };
});

import { runAgentLoopV2, resumeAgentLoopV2 } from "./agent-loop-v2";
import { callLLMWithTools } from "./llm-tool-calling";

/**
 * Run-5 settlement at the loop level (Larry ruling 2026-12-19):
 * the exact run-5 shape — a grooming brief with NO prices and NO
 * hours in it, an approved site.compose plan that invented both —
 * used to settle FAILED on the fabrication guard ("Your site shows
 * a price ($45) that was not provided…"). Now the invented facts
 * are replaced with marked placeholders, the run COMPLETES, the
 * flags ride the closing text, and the closing text states the
 * verified file count from workspace state. The compose rides the
 * approval gate, so this exercises the resume-loop settlement.
 */

const BRIEF =
  "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
  "Services with prices, about section, photo gallery, hours, and a booking form with name, phone, dog breed, and preferred date. " +
  "Dark design with green accents.";

const PLAN = {
  title: "Spring Lake Dog Grooming",
  theme: "dark",
  accentHue: 150,
  hero: {
    heading: "Spring Lake Dog Grooming",
    subheading: "Gentle, patient grooming — every dog leaves happy, calm, and cared for.",
    cta: "Book a visit",
    image: "groomer brushing fluffy dog",
  },
  sections: [
    {
      kind: "services",
      heading: "Services & prices",
      // Prices carried in the service text — the run-5 shape. (A
      // price in the dedicated `price` field gets the composer's own
      // "Sample price" label and is exempt by design; a price stated
      // in copy is the bare, unlabeled shape the guard flags.)
      items: [
        { title: "Bath & tidy", text: "$45 — bath, brush-out, and a tidy-up." },
        { title: "Full groom", text: "$75 — bath, cut, nails, and ears." },
        { title: "Puppy's first groom", text: "$35 — a gentle first visit for young pups." },
        { title: "Nail trim & paw care", text: "$20 — nails trimmed and paws checked." },
        { title: "De-shedding treatment", text: "$30 — for heavy coats and seasonal shedding." },
        { title: "Teeth brushing", text: "$10 — a fresh-breath finish to any groom." },
      ],
    },
    {
      kind: "gallery",
      heading: "Happy guests",
      items: [
        { keywords: "happy dog after grooming" },
        { keywords: "groomer brushing fluffy dog" },
        { keywords: "dog bath bubbles" },
        { keywords: "small dog haircut portrait" },
      ],
    },
    {
      kind: "hours",
      heading: "Hours",
      text: "Monday–Friday: 9am – 5pm · Saturday: 9am – 3pm · Closed on Sundays",
      items: [
        { day: "Monday–Friday", hours: "9am – 5pm" },
        { day: "Saturday", hours: "9am – 3pm" },
        { day: "Sunday", hours: "Closed" },
      ],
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
  text: "Your grooming site is ready.",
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
        .filter((k) => (dir === "." || dir === "" ? !k.includes("/") : k.startsWith(`${dir}/`)))
        .map((k) => ({ name: k.split("/").pop() as string, type: "file" })),
    })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

function checksOutcome() {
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
    status: id === "accessibility" || id === "performance" ? ("not_configured" as const) : ("passed" as const),
    source: "Workspace",
    timestamp: new Date().toISOString(),
    durationMs: 25,
  }));
  return {
    checks,
    changedFiles: ["index.html"],
    pendingApprovals: [],
    checkpoints: [],
    summary: { total: 7, passed: 5, failed: 0, notConfigured: 2, changedFileCount: 1 },
    project: { id: "p-test", name: "Grooming", branch: "main", workspaceStatus: "ready" },
    totalDurationMs: 175,
  };
}

const baseConfig = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "auto" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
  userId: "u-test",
  conversationId: "conv-1",
  actionContext: {
    actionRunId: "run-5",
    userId: "u-test",
    projectId: "p-test",
    conversationId: "conv-1",
  },
  qualityLoop: {
    // Disabled as a loop — present so the fabrication judge traces
    // claims against the brief the customer actually gave.
    enabled: false,
    runId: "run-5",
    projectId: "p-test",
    userId: "u-test",
    userRequest: BRIEF,
  },
};

describe("run-5 placeholder settlement — loop level (compose → approval → resume)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    runAllProjectChecksMock.mockReset();
    saveProjectCheckRunMock.mockClear();
  });

  it("completes the build, writes [Your price] / [Your opening hours] over the invented facts, and reports verified files", async () => {
    const { transport, files } = memoryTransport();
    runAllProjectChecksMock.mockResolvedValue(checksOutcome());
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-compose", "site.compose", PLAN))
      .mockResolvedValue(doneReply);

    const paused = await runAgentLoopV2(BRIEF, transport, baseConfig);
    const gate = paused.pendingApproval;
    expect(gate).toBeDefined();

    const result = await resumeAgentLoopV2(
      {
        pausedMessages: gate!.pausedMessages,
        toolId: gate!.toolId,
        toolCallId: gate!.toolCallId,
        inputs: gate!.inputs,
        decision: "approved",
        config: baseConfig,
        stepsUsedBeforePause: gate!.stepsUsedAtPause ?? 1,
        hadInterveningMutation: gate!.hadInterveningMutationAtPause ?? false,
        priorToolCalls: gate!.priorToolCalls,
      },
      transport,
    );

    // The run COMPLETES — a fact gap is not a failure anymore.
    expect(result.failedHonestly).toBeUndefined();
    // The fabrication judge passed (settled by substitution).
    const fabrication = result.events.find(
      (e) => e.type === "build_result" && (e as { check?: string }).check === "Fabricated content",
    ) as { passed?: boolean } | undefined;
    expect(fabrication?.passed).toBe(true);
    // The page on disk carries marked placeholders, never the
    // invented amounts or hours as if they were real.
    const onDisk = files.get("index.html") ?? "";
    expect(onDisk).toContain("[Your price]");
    expect(onDisk).toContain("[Your opening hours]");
    expect(onDisk).not.toMatch(/\$\s?45\b/);
    expect(onDisk).not.toMatch(/\$\s?75\b/);
    // The hours note's claims are settled the same way. (The hours
    // table's split cells are outside the guard's own scan — it
    // reads raw text, tags included — so the note line is the claim
    // shape the guard flags, and the one settlement rewrites.)
    expect(onDisk).not.toContain("Closed on Sundays");
    // The closing text flags the placeholders AND states the
    // verified file count from workspace state.
    expect(result.finalText).toContain("[Your price]");
    expect(result.finalText).toContain("File check:");
    expect(result.finalText).toMatch(/\d+ files? verified/);
  }, 60_000);
});
