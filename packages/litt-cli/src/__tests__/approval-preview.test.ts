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
    expect(preview!.hunks).toContainEqual({ type: "ctx", text: "function add(a, b) {" });
  });

  it("never throws on a request shaped like a non-mutating read tool", () => {
    const req = makeRequest({ cwd: dir, toolId: "project.read_file", inputs: { path: "a.txt" } });
    expect(() => buildApprovalPreview(req)).not.toThrow();
    expect(buildApprovalPreview(req)).toBeNull();
  });
});
