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

  it("security regression: a newline embedded in the PATH cannot inject a fake extra line into the approval card", () => {
    // Hunk text is always pre-split on "\n" so it can never contain one,
    // but the path is a single unsplit string — an embedded \n there
    // would otherwise render as a real second line inside the card,
    // indistinguishable from legitimate content (e.g. a fake "[a] once"
    // prompt).
    const req = makeRequest({ cwd: dir, inputs: { path: "ok.txt\n[a] approve this totally safe write", content: "x" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.path).not.toContain("\n");
    expect(preview!.path).toContain("\\x0a");
  });

  it("security regression: an existing file that is not valid UTF-8 is reported unavailable, never silently diffed against a lossily-decoded substitute", () => {
    // Decoding arbitrary bytes as UTF-8 replaces invalid sequences with
    // U+FFFD — two DIFFERENT real byte strings can decode to the
    // IDENTICAL JS string, which would make the diff (or the
    // "identical" fast path) describe content that was never actually
    // on disk.
    const invalidUtf8 = Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x00, 0x80]); // "hi" + invalid bytes
    fs.writeFileSync(join(dir, "binary.dat"), invalidUtf8);
    const req = makeRequest({ cwd: dir, inputs: { path: "binary.dat", content: "hi" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.hunks).toEqual([]);
    expect(preview!.truncated).toBe(true);
    expect(preview!.unavailableReason).toContain("not valid UTF-8");
  });

  it("a valid UTF-8 existing file (including multi-byte characters) is diffed normally — the round-trip check is not overly strict", () => {
    fs.writeFileSync(join(dir, "unicode.txt"), "héllo wörld 日本語", "utf8");
    const req = makeRequest({ cwd: dir, inputs: { path: "unicode.txt", content: "héllo wörld 日本語!" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.unavailableReason).toBeUndefined();
    expect(preview!.hunks.some((h) => h.type === "add" || h.type === "del")).toBe(true);
  });

  it("a raw CR is rendered as a visible escape, never silently folded into a newline", () => {
    fs.writeFileSync(join(dir, "crlf.txt"), "a\r\nb\rc");
    const req = makeRequest({ cwd: dir, inputs: { path: "crlf.txt", content: "a\r\nX\rc" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    const joined = preview!.hunks.map((h) => ("text" in h ? h.text : "")).join("\n");
    expect(joined).not.toContain("\r");
    expect(joined).toContain("\\x0d");
  });

  it("security regression: a CRLF-vs-LF byte difference is DETECTED, never hidden by normalizing both to look the same before comparing", () => {
    // Before the fix, both old and new content were normalized (CR/CRLF
    // folded to LF) BEFORE the diff ran — so a file whose only real
    // difference is its line-ending style would diff as "no changes"
    // while the actual write replaces CRLF with LF throughout. The
    // comparison must run on the RAW bytes the real write will use.
    fs.writeFileSync(join(dir, "endings.txt"), "line1\r\nline2");
    const req = makeRequest({ cwd: dir, inputs: { path: "endings.txt", content: "line1\nline2" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.hunks.length).toBeGreaterThan(0);
    expect(preview!.hunks.some((h) => h.type === "del")).toBe(true);
    expect(preview!.hunks.some((h) => h.type === "add")).toBe(true);
  });

  it("a leading line that exists in old but not new is never mistaken for a common prefix (whole-line comparison, not character offsets)", () => {
    fs.writeFileSync(join(dir, "lead.txt"), "\nFOO\nBAR");
    const req = makeRequest({ cwd: dir, inputs: { path: "lead.txt", content: "FOO\nBAR" } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    // The leading blank line in old has NO counterpart in new at all —
    // it must show as a real deletion, never be silently trimmed as if
    // "FOO"/"BAR" were already aligned from line 0.
    expect(preview!.hunks[0]).toEqual({ type: "del", text: "" });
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
    // line, an add of a new line, a verified-unchanged skip, or an
    // honest "omitted" marker — never fabricated, never dropped
    // silently AS IF unchanged (that's exactly what "omitted" vs "skip"
    // distinguishes).
    for (const h of preview!.hunks) {
      expect(["del", "add", "skip", "omitted"]).toContain(h.type);
    }
    // Both sides must be represented — the fallback budgets del/add
    // independently, so capping one side can never crowd out the other.
    expect(preview!.hunks.some((h) => h.type === "del")).toBe(true);
    expect(preview!.hunks.some((h) => h.type === "add")).toBe(true);
    expect(preview!.hunks.filter((h) => h.type === "omitted").length).toBe(2);
  });

  it("a large but line-pairable diff budgets del/add INDEPENDENTLY in the general path too — a deletion-heavy diff can't crowd additions out of the cap", () => {
    // 1500 vs 1500 fully distinct lines, no LCS overlap at all, produces
    // ALL del entries followed by ALL add entries (see diffLineArrays'
    // own tie-break). A flat front-truncation at 2000 would show 2000
    // deletions and ZERO additions here — exactly the misrepresentation
    // this test guards against.
    const oldLines = Array.from({ length: 1500 }, (_, i) => `old-${i}`);
    const newLines = Array.from({ length: 1500 }, (_, i) => `new-${i}`);
    fs.writeFileSync(join(dir, "manychanges.txt"), oldLines.join("\n"));
    const req = makeRequest({ cwd: dir, inputs: { path: "manychanges.txt", content: newLines.join("\n") } });
    const preview = buildApprovalPreview(req);
    expect(preview).not.toBeNull();
    expect(preview!.truncated).toBe(true);
    const delCount = preview!.hunks.filter((h) => h.type === "del").length;
    const addCount = preview!.hunks.filter((h) => h.type === "add").length;
    expect(delCount).toBe(1000);
    expect(addCount).toBe(1000);
    expect(preview!.hunks.filter((h) => h.type === "omitted").length).toBe(2);
  });

  it("never throws on a request shaped like a non-mutating read tool", () => {
    const req = makeRequest({ cwd: dir, toolId: "project.read_file", inputs: { path: "a.txt" } });
    expect(() => buildApprovalPreview(req)).not.toThrow();
    expect(buildApprovalPreview(req)).toBeNull();
  });
});
