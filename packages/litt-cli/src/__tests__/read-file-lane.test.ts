/**
 * Named-file read routing — the "cannot read README.md" P0.
 *
 * Live failures this pins:
 *   - "Read and summarize README.md" classified CHAT, the chat branch
 *     stripped every tool (`intent === "chat" || ...` is unconditionally
 *     true there), and the model answered that it could not access the
 *     filesystem.
 *   - "read README.md" classified READ but the READ lane had no
 *     project.read_file mapping, so it fell through to the model.
 *   - "List the actual directory contents" matched no listing pattern
 *     because of the adjective, and went to a tool-less chat turn.
 */

import { describe, it, expect } from "vitest";
import { classifyIntent } from "../lib/intent.js";
import {
  matchReadTools,
  formatDeterministicReadAnswer,
  formatDeterministicReadAnswers,
  type ReadToolResult,
} from "../lib/read-lane.js";
import { needsWorkspaceAccess, isConversationalPrompt } from "../lib/conversational.js";
import type { ToolResult } from "@litt/agent-core";

function readResult(data: Record<string, unknown>, success = true): ReadToolResult {
  const result: ToolResult = {
    status: success ? "success" : "failed",
    success,
    message: success ? "ok" : "File not found: README.md",
    data,
  };
  return { toolId: "project.read_file", label: "Read README.md", result, ms: 1 };
}

describe("named-file reads classify as READ", () => {
  it.each([
    "Read and summarize README.md.",
    "read README.md",
    "show me package.json",
    "what's in AGENTS.md?",
    "summarize README.md",
  ])("%s", (prompt) => {
    expect(classifyIntent(prompt)).toBe("read");
  });

  it("keeps the directory-listing acceptance prompt on the READ lane", () => {
    expect(classifyIntent("List the actual directory contents.")).toBe("read");
    const match = matchReadTools("List the actual directory contents.");
    expect(match?.calls[0]).toMatchObject({ toolId: "project.list_files", args: { path: "." } });
  });
});

describe("matchReadTools — explicit file reads", () => {
  it("maps a plain read to project.read_file", () => {
    const match = matchReadTools("read README.md");
    expect(match?.calls).toHaveLength(1);
    expect(match?.calls[0]).toMatchObject({
      toolId: "project.read_file",
      args: { path: "README.md" },
    });
    // A plain read is answered from the bytes — no model round-trip.
    expect(match?.needsSynthesis).toBe(false);
  });

  it("preserves the path's real case (case-sensitive filesystems)", () => {
    expect(matchReadTools("read README.md")?.calls[0].args.path).toBe("README.md");
    expect(matchReadTools("what's in AGENTS.md?")?.calls[0].args.path).toBe("AGENTS.md");
  });

  it("asks for synthesis when the request wants analysis of the file", () => {
    const match = matchReadTools("Read and summarize README.md.");
    expect(match?.calls[0]).toMatchObject({ toolId: "project.read_file", args: { path: "README.md" } });
    expect(match?.needsSynthesis).toBe(true);
  });

  it("refuses a compound request so the model path sees the whole ask", () => {
    expect(matchReadTools("read README.md and fix the build")).toBeNull();
  });

  it("does not mistake a tool id or URL in a browser request for a file read", () => {
    expect(
      matchReadTools(
        "Open https://example.com, call browser.snapshot, then summarize the visible text.",
      ),
    ).toBeNull();
  });

  it("never dispatches an absolute or traversal path", () => {
    expect(matchReadTools("read /etc/passwd")).toBeNull();
    expect(matchReadTools("read ../secrets.txt")).toBeNull();
  });
});

describe("formatDeterministicReadAnswer — file content", () => {
  it("renders the real bytes, not a character count", () => {
    const answer = formatDeterministicReadAnswer([
      readResult({ content: "# Demo\n\nseed line: cedar-4417\n", size: 27, path: "README.md" }),
    ]);
    expect(answer).toContain("seed line: cedar-4417");
    expect(answer).toContain("README.md");
    expect(answer).toContain("27 bytes");
  });

  it("states \"File not found\" for a failed read instead of an empty result", () => {
    const answer = formatDeterministicReadAnswer([readResult({}, false)]);
    expect(answer).toContain("File not found");
    expect(answer).toContain("README.md");
    expect(answer).not.toMatch(/^`README\.md` \(0 bytes\):$/m);
  });

  it("states plainly that a zero-byte file is empty", () => {
    const answer = formatDeterministicReadAnswer([
      readResult({ content: "", size: 0, path: "empty.txt" }),
    ]);
    expect(answer).toContain("empty.txt");
    expect(answer).toContain("is empty");
  });

  it("renders a compound read without a model round-trip", () => {
    const answer = formatDeterministicReadAnswers([
      readResult({ content: "alpha", size: 5, path: "a.txt" }),
      {
        toolId: "project.branch",
        label: "Get current branch",
        result: { status: "success", success: true, message: "main", data: { branch: "main" } },
        ms: 1,
      },
    ]);
    expect(answer).toContain("alpha");
    expect(answer).toContain("Current branch: `main`");
  });

  it("returns null when any result has no deterministic formatter", () => {
    const answer = formatDeterministicReadAnswers([
      readResult({ content: "alpha", size: 5, path: "a.txt" }),
      {
        toolId: "project.search",
        label: "Search",
        result: { status: "success", success: true, message: "3 matches", data: {} },
        ms: 1,
      },
    ]);
    expect(answer).toBeNull();
  });
});

describe("needsWorkspaceAccess — the chat tool-stripping guard", () => {
  it("keeps tools for requests that name a file or the README", () => {
    expect(needsWorkspaceAccess("Read and summarize README.md")).toBe(true);
    expect(needsWorkspaceAccess("summarize the readme")).toBe(true);
    expect(needsWorkspaceAccess("list the files")).toBe(true);
    expect(needsWorkspaceAccess("what's in package.json?")).toBe(true);
  });

  it("still allows a lean chat turn for pure conversation and coding questions", () => {
    expect(needsWorkspaceAccess("hey")).toBe(false);
    expect(needsWorkspaceAccess("what is a closure?")).toBe(false);
    expect(
      needsWorkspaceAccess(
        "Write a TypeScript function that validates an email address. Include a code block and a short explanation. Do not execute commands or modify files.",
      ),
    ).toBe(false);
  });

  it("keeps the P0 coding-question turn lean (no tools, direct answer)", () => {
    const prompt =
      "Write a TypeScript function that validates an email address. Include a code block and a short explanation. Do not execute commands or modify files.";
    const intent = classifyIntent(prompt);
    const conversationalChat =
      !needsWorkspaceAccess(prompt) && (intent === "chat" || isConversationalPrompt(prompt));
    expect(conversationalChat).toBe(true);
  });
});
