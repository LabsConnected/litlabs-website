// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * Regression: dog grooming rerun #4 (2026-12-18, live d50e4ae0,
 * run25aa7e76). In an existing conversation with a built site, the
 * plain edit "Make the heading bigger" was approved, then the run
 * replied "I stopped before finishing: Max output exceeded (50000
 * chars). Nothing further was changed." and the heading never changed.
 *
 * Root cause: maxOutputChars was accounted as the summed content of
 * EVERY message in the run — system-seeded history and tool results
 * included — so in any conversation with a build in its history the
 * 50,000-char budget was already spent before the edit turn produced
 * a single character. The check fires after a tool result lands, so
 * the run cancelled mid-edit no matter how small the edit was.
 *
 * The budget now counts only model output produced in the current run
 * segment (assistant text + tool-call arguments after the segment
 * baseline — see modelOutputCharsSince). These tests pin both halves:
 * a targeted edit inside a heavy history completes and lands, while a
 * run whose MODEL genuinely emits more than the budget still stops.
 */

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));

import { runAgentLoopV2, resumeAgentLoopV2, type ResumeInput } from "./agent-loop-v2";
import { buildAssistantToolCallMessage, buildToolResultMessage, callLLMWithTools } from "./llm-tool-calling";
import { applyPatchesToContent } from "./apply-patch-content";
import type { LLMMessage } from "./llm-tool-calling";

const HEADING_BEFORE = '<h1 class="hero-heading" style="font-size: 2.75rem">Spring Lake Dog Grooming</h1>';
const HEADING_AFTER = '<h1 class="hero-heading" style="font-size: 3.5rem">Spring Lake Dog Grooming</h1>';

/** A one-page site larger than the 50,000-char output budget. */
function bigPage(): string {
  const section =
    '<section class="svc"><h2>Baths, cuts and spa care</h2><p>' +
    "Gentle grooming for Spring Lake dogs of every size and coat. ".repeat(6) +
    "</p></section>";
  let body = "";
  while (body.length < 56_000) body += section;
  return [
    "<!DOCTYPE html>",
    "<html><head><title>Spring Lake Dog Grooming</title>",
    "<style>body { background: #0b0f0c; color: #e7f5e9; }</style>",
    "</head><body>",
    '<header class="topbar"><a class="logo" href="#">Spring Lake Dog Grooming</a><nav><a href="#services">Services</a><a href="#gallery">Gallery</a><a href="#hours">Hours</a></nav><a class="btn" href="#book">Book a visit</a></header>',
    HEADING_BEFORE,
    body,
    "</body></html>",
  ].join("\n");
}

/**
 * The history of the conversation the edit arrived in: the original
 * build turn's messages. Content sums to ~48k chars — under the old
 * accounting this alone nearly exhausts the 50,000 budget, and the
 * edit turn's first file read (a 10k tool result) crosses it.
 */
function buildHistory(): LLMMessage[] {
  const filler = (n: number) => "x".repeat(n);
  return [
    { role: "user", content: "Build a one-page website for a dog grooming business in Spring Lake, Michigan. Services with prices, about section, photo gallery, hours, and a booking form. Dark design with green accents." },
    buildAssistantToolCallMessage(
      [{ toolId: "site.compose", toolCallId: "tc-build", inputs: { title: "Spring Lake Dog Grooming" } }],
      "Building your page now.",
      undefined,
    ),
    buildToolResultMessage({ toolCallId: "tc-build", toolId: "site.compose", success: true, result: { written: "index.html", preview: filler(9_300) } }),
    buildToolResultMessage({ toolCallId: "tc-readback", toolId: "files.read", success: true, result: { content: filler(9_300) } }),
    buildToolResultMessage({ toolCallId: "tc-img-1", toolId: "image.stock", success: true, result: { note: filler(9_300) } }),
    buildToolResultMessage({ toolCallId: "tc-img-2", toolId: "image.stock", success: true, result: { note: filler(9_300) } }),
    buildToolResultMessage({ toolCallId: "tc-check", toolId: "preview.inspect", success: true, result: { note: filler(9_300) } }),
    { role: "assistant", content: "Your site is built — services, gallery, hours and the booking form are all on the page." },
  ];
}

function diskTransport(initial: Record<string, string> = {}) {
  const disk = new Map<string, string>(Object.entries(initial));
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    readFile: vi.fn(async (path: string) => {
      const content = disk.get(path);
      if (content === undefined) throw new Error(`readFile failed (404): ${path}`);
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      disk.set(path, content);
    }),
    applyPatch: vi.fn(async (path: string, patches: Array<{ search: string; replace: string }>) => {
      const content = disk.get(path);
      if (content === undefined) return { applied: false };
      // Same splice semantics as the real transports: the full updated
      // content is computed before anything is written, so a patch set
      // lands completely or not at all.
      const { updated } = applyPatchesToContent(path, content, patches);
      disk.set(path, updated);
      return { applied: true };
    }),
    mkdir: vi.fn(async () => ({ created: true })),
    createCheckpointBeforeMutation: vi.fn(async (label: string) => ({ checkpointId: "cp-1", label, gitSha: "a".repeat(40) })),
    gitStatus: vi.fn(async () => ({
      branch: "main",
      ahead: 0,
      behind: 0,
      staged: [] as string[],
      untracked: [] as string[],
      modified: [] as string[],
      clean: true,
    })),
    gitDiff: vi.fn(async () => ({ diff: "" })),
    gitLog: vi.fn(async () => ({ commits: [] })),
    listFiles: vi.fn(async () => ({ entries: [] })),
    deleteFile: vi.fn(async () => ({ deleted: true })),
    rename: vi.fn(async () => ({ renamed: true })),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 })),
    gitCommit: vi.fn(async () => ({ committed: true, sha: "abc123" })),
    discoverPackageInfo: vi.fn(async () => ({ packageManager: "pnpm", scripts: {}, hasPackageJson: false, hasTypecheck: false, hasLint: false, hasBuild: false, hasTest: false })),
    runCheck: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 })),
    searchCode: vi.fn(async () => ({ results: [] })),
  } as unknown as WorkspaceTransport;
  return { transport, disk };
}

function toolReply(toolId: string, inputs: Record<string, unknown>, id: string) {
  return {
    text: "",
    toolCalls: [{ toolCallId: id, toolId, inputs }],
    finishReason: "tool_calls",
    model: "test-model",
  };
}

function textReply(text: string) {
  return { text, toolCalls: [], finishReason: "stop", model: "test-model" };
}

const BASE_CFG = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "auto",
  enableBuildFix: false,
  isStaticWorkspace: true,
  // maxOutputChars deliberately omitted: the production Studio
  // conversation path never sets it either, so these tests run under
  // the DEFAULT_LOOP_CONFIG budget of 50,000 — the value in the live
  // failure message.
} as const;

describe("edit output cap (rerun #4 regression)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a heading-size edit lands on a >50,000-char page inside a build-heavy history", async () => {
    const page = bigPage();
    expect(page.length).toBeGreaterThan(50_000);
    const { transport, disk } = diskTransport({ "index.html": page });

    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolReply("files.read", { projectId: "p-test", path: "index.html" }, "tc-read"))
      .mockResolvedValueOnce(toolReply("apply_patch", {
        path: "index.html",
        patches: [{ search: HEADING_BEFORE, replace: HEADING_AFTER }],
      }, "tc-patch"))
      .mockResolvedValueOnce(textReply("Done — the heading is bigger now."));

    const result = await runAgentLoopV2("Make the heading bigger", transport, {
      ...BASE_CFG,
      initialMessages: buildHistory(),
    });

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    expect(result.cancelled).toBe(false);
    // The edit landed, and ONLY the heading changed — the patch spliced
    // into the existing file instead of regenerating it.
    expect(disk.get("index.html")).toBe(page.replace(HEADING_BEFORE, HEADING_AFTER));
    expect(disk.get("index.html")).toContain("font-size: 3.5rem");
    expect(result.finalText).toContain("heading is bigger");
  });

  it("an approved edit survives its resume segment and the verification read that follows it", async () => {
    const page = bigPage();
    const { transport, disk } = diskTransport({ "index.html": page });

    // The paused run: the same build-heavy history, ending with the
    // model's apply_patch call frozen at the approval gate — the exact
    // shape of run25aa7e76 after Larry tapped Approve.
    const pausedMessages: LLMMessage[] = [
      ...buildHistory(),
      { role: "user", content: "Make the heading bigger" },
      buildAssistantToolCallMessage(
        [{
          toolId: "apply_patch",
          toolCallId: "tc-approved-patch",
          inputs: { path: "index.html", patches: [{ search: HEADING_BEFORE, replace: HEADING_AFTER }] },
        }],
        "",
        undefined,
      ),
    ];
    const resume: ResumeInput = {
      pausedMessages,
      toolId: "apply_patch",
      toolCallId: "tc-approved-patch",
      inputs: { path: "index.html", patches: [{ search: HEADING_BEFORE, replace: HEADING_AFTER }] },
      decision: "approved",
      stepsUsedBeforePause: 3,
      hadInterveningMutation: false,
      config: { ...BASE_CFG },
    };

    vi.mocked(callLLMWithTools)
      // Post-approval the model verifies with a fresh read of the page…
      .mockResolvedValueOnce(toolReply("files.read", { projectId: "p-test", path: "index.html" }, "tc-verify-read"))
      // …then closes out in prose.
      .mockResolvedValueOnce(textReply("Done — the heading is bigger now."));

    const result = await resumeAgentLoopV2(resume, transport);

    expect(result.cancelled).toBe(false);
    expect(disk.get("index.html")).toBe(page.replace(HEADING_BEFORE, HEADING_AFTER));
    expect(result.finalText).toContain("heading is bigger");
  });

  it("a run whose model genuinely emits more than the budget still stops on the cap", async () => {
    const { transport } = diskTransport({});
    const chunk = "x".repeat(12_000);
    const writes = [1, 2, 3, 4, 5].map((n) =>
      toolReply("files.write", { projectId: "p-test", path: `part-${n}.txt`, content: chunk }, `tc-w${n}`),
    );
    const mock = vi.mocked(callLLMWithTools);
    for (const w of writes) mock.mockResolvedValueOnce(w);
    // A 6th reply exists only to prove the cap stops the run first.
    mock.mockResolvedValueOnce(textReply("All five parts written."));

    const result = await runAgentLoopV2("Write the long document in five parts", transport, { ...BASE_CFG });

    expect(result.cancelled).toBe(true);
    expect(result.finalText).toContain("Max output exceeded (50000 chars)");
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(5);
  });
});
