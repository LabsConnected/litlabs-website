import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractFilePaths,
  isEditRequest,
  missingEditTarget,
  snapshotExistingTargets,
  unmodifiedTargets,
} from "../lib/request-verification.js";
import { planDirectOps } from "../lib/direct-ops.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "litt-reqverify-"));
  writeFileSync(join(dir, "app.js"), 'return "Hello";\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("request paths", () => {
  it("extracts explicit file paths and ignores prose", () => {
    expect(extractFilePaths("change the greeting in app.js from Hello to Hi")).toEqual(["app.js"]);
    expect(extractFilePaths("read src/index.ts and package.json")).toEqual(["src/index.ts", "package.json"]);
    expect(extractFilePaths("make it faster")).toEqual([]);
  });

  it("flags an edit of a file that does not exist", () => {
    expect(missingEditTarget("rename greet to sayHello in missing-file.js", dir)).toBe("missing-file.js");
    expect(missingEditTarget("change the greeting in app.js from Hello to Hi", dir)).toBeNull();
    expect(missingEditTarget("what does app.js do?", dir)).toBeNull();
  });

  it("does not block a create chain that legitimately makes the target", () => {
    expect(missingEditTarget("create c.txt containing first then append second to c.txt", dir)).toBeNull();
  });

  it("detects an unchanged requested target after a run", () => {
    const snapshots = snapshotExistingTargets("change the greeting in app.js from Hello to Hi", dir);
    expect(unmodifiedTargets(snapshots, dir)).toEqual(["app.js"]);
    writeFileSync(join(dir, "app.js"), 'return "Hi";\n');
    expect(unmodifiedTargets(snapshots, dir)).toEqual([]);
  });

  it("treats edit verbs as edits but questions as questions", () => {
    expect(isEditRequest("update the greeting in app.js")).toBe(true);
    expect(isEditRequest("rename greet")).toBe(true);
    expect(isEditRequest("explain app.js")).toBe(false);
    expect(readFileSync(join(dir, "app.js"), "utf8")).toContain("Hello");
  });
});

describe("deterministic edit shapes measured live", () => {
  it("plans 'change the greeting in app.js from Hello to Hi' as a replace", () => {
    expect(planDirectOps("change the greeting in app.js from Hello to Hi")?.[0]).toMatchObject({
      kind: "file_replace",
      path: "app.js",
      find: "Hello",
      replace: "Hi",
    });
  });

  it("plans 'add a second line to notes.md that says second' as an append", () => {
    expect(planDirectOps("add a second line to notes.md that says second")?.[0]).toMatchObject({
      kind: "file_append",
      path: "notes.md",
      content: "second",
    });
  });

  it("never invents a file named after the sentence", () => {
    const ops = planDirectOps("add a second line to notes.md that says second");
    expect(JSON.stringify(ops)).not.toContain("second line to notes.md");
  });
});
