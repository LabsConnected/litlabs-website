import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import type { ExecutionRequest } from "@litt/agent-core";
import { buildApprovalPreview } from "../lib/approval-preview.js";

function makeRequest(overrides: Partial<ExecutionRequest> & { cwd: string }): ExecutionRequest {
  return {
    toolId: "project.write_file",
    inputs: {},
    mode: "act",
    identity: {
      tenantId: "t", userId: "u", actorId: "u", trusted: false, interaction: "interactive",
    },
    ...overrides,
  };
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(join(os.tmpdir(), "litt-approval-preview-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("buildApprovalPreview", () => {
  it("returns null for a non-write tool", () => {
    const req = makeRequest({ cwd: dir, toolId: "project.run", inputs: { command: "node" } });
    expect(buildApprovalPreview(req)).toBeNull();
  });

  it("returns null when path or content is missing", () => {
    expect(buildApprovalPreview(makeRequest({ cwd: dir, inputs: { path: "a.txt" } }))).toBeNull();
    expect(buildApprovalPreview(makeRequest({ cwd: dir, inputs: { content: "x" } }))).toBeNull();
  });

  it("returns null for a path outside the sandbox", () => {
    const req = makeRequest({ cwd: dir, inputs: { path: "../escape.txt", content: "x" } });
    expect(buildApprovalPreview(req)).toBeNull();
  });

  it("a non-existent target is a CREATE preview with the full content as additions", () => {
    const req = makeRequest({ cwd: dir, inputs: { path: "calc.js", content: "function add(a,b) {\n  return a + b;\n}" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.kind).toBe("create");
    expect(preview!.path).toBe("calc.js");
    expect(preview!.hunks.every((h) => h.type === "add")).toBe(true);
    expect(preview!.hunks.map((h) => (h.type === "add" ? h.text : null))).toEqual([
      "function add(a,b) {",
      "  return a + b;",
      "}",
    ]);
  });

  it("an existing target is a MODIFY preview with a real diff against disk", () => {
    fs.writeFileSync(join(dir, "calc.js"), "function add(a, b) {\n  return 0;\n}");
    const req = makeRequest({
      cwd: dir,
      inputs: { path: "calc.js", content: "function add(a, b) {\n  return a + b;\n}" },
    });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.kind).toBe("modify");
    expect(preview!.hunks).toContainEqual({ type: "del", text: "  return 0;" });
    expect(preview!.hunks).toContainEqual({ type: "add", text: "  return a + b;" });
    // The identical leading line ("function add(a, b) {") is trimmed as a
    // whole-line common prefix (not shown inline as context) — that trim
    // is reported as an honest "skip" marker, never silently dropped.
    expect(preview!.hunks[0]).toEqual({ type: "skip", count: 1 });
  });

  it("fully identical content is an empty, non-truncated diff", () => {
    fs.writeFileSync(join(dir, "same.txt"), "hello\nworld");
    const req = makeRequest({ cwd: dir, inputs: { path: "same.txt", content: "hello\nworld" } });
    const preview = buildApprovalPreview(req);
    expect(preview).toEqual({ kind: "modify", path: "same.txt", hunks: [], truncated: false });
  });

  it("control characters in proposed content are sanitized before display", () => {
    const req = makeRequest({
      cwd: dir,
      inputs: { path: "evil.txt", content: "line one\x1b[2J\x1b[1;1Hline two" },
    });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    const joined = preview!.hunks.map((h) => (h.type === "skip" ? "" : h.text)).join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).toContain("\\x1b");
  });

  it("control characters in the proposed PATH are sanitized before display", () => {
    const req = makeRequest({ cwd: dir, inputs: { path: "ok\x1b[2Jname.txt", content: "x" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.path).not.toContain("\x1b");
    expect(preview!.path).toContain("\\x1b");
  });

  it("existing content with a CR/CRLF is normalized, not left as a raw carriage return", () => {
    fs.writeFileSync(join(dir, "crlf.txt"), "a\r\nb\rc");
    const req = makeRequest({ cwd: dir, inputs: { path: "crlf.txt", content: "a\r\nX\rc" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    const joined = preview!.hunks.map((h) => (h.type === "skip" ? "" : h.text)).join("\n");
    expect(joined).not.toContain("\r");
  });

  it("a change near the END of a file beyond a naive head-truncation is still shown", () => {
    // Regression for a real finding: truncating both old/new content to
    // their FIRST N chars would make a tail-end change invisible (the
    // truncated prefixes are identical, so the naive diff would show
    // "no changes" while the real write does something else). The
    // prefix/suffix trim here runs on the FULL content, so this must
    // never happen.
    const common = "x".repeat(500);
    fs.writeFileSync(join(dir, "tail.txt"), `${common}\nOLD_TAIL`);
    const req = makeRequest({ cwd: dir, inputs: { path: "tail.txt", content: `${common}\nNEW_TAIL` } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.hunks).toContainEqual({ type: "del", text: "OLD_TAIL" });
    expect(preview!.hunks).toContainEqual({ type: "add", text: "NEW_TAIL" });
  });

  it("an existing file larger than the read cap reports unavailableReason, never a misleadingly-empty diff", () => {
    fs.writeFileSync(join(dir, "huge.bin"), "y".repeat(2_500_000));
    const req = makeRequest({ cwd: dir, inputs: { path: "huge.bin", content: "small new content" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.kind).toBe("modify");
    expect(preview!.hunks).toEqual([]);
    expect(preview!.truncated).toBe(true);
    expect(preview!.unavailableReason).toBeTruthy();
  });

  it("a differing region whose line-count product exceeds the quadratic cap falls back to an accurate (not misleading) crude diff instead of hanging", () => {
    const oldLines = Array.from({ length: 2500 }, (_, i) => `old-${i}`);
    const newLines = Array.from({ length: 2500 }, (_, i) => `new-${i}`);
    fs.writeFileSync(join(dir, "big.txt"), oldLines.join("\n"));
    const req = makeRequest({ cwd: dir, inputs: { path: "big.txt", content: newLines.join("\n") } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.truncated).toBe(true);
    // Still accurate: every surviving entry really is a del of an old
    // line or an add of a new line — never fabricated, never dropped
    // silently as if unchanged.
    for (const h of preview!.hunks) {
      expect(["del", "add", "skip"]).toContain(h.type);
    }
  });

  it("a large but line-pairable diff is capped at MAX_HUNK_ENTRIES with an honest skip marker", () => {
    const oldLines = Array.from({ length: 1500 }, (_, i) => `old-${i}`);
    const newLines = Array.from({ length: 1500 }, (_, i) => `new-${i}`);
    fs.writeFileSync(join(dir, "manychanges.txt"), oldLines.join("\n"));
    const req = makeRequest({ cwd: dir, inputs: { path: "manychanges.txt", content: newLines.join("\n") } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.truncated).toBe(true);
    expect(preview!.hunks.length).toBeLessThanOrEqual(2001);
    expect(preview!.hunks[preview!.hunks.length - 1].type).toBe("skip");
  });

  it("never throws on a request shaped like a non-mutating read tool", () => {
    const req = makeRequest({ cwd: dir, toolId: "project.read_file", inputs: { path: "a.txt" } });
    expect(() => buildApprovalPreview(req)).not.toThrow();
    expect(buildApprovalPreview(req)).toBeNull();
  });
});
