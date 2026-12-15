/**
 * Regression: a live run replaced the root package.json (6,329 bytes) with
 * the 4 bytes "beta" while editing an unrelated scratch file. The model
 * picked the wrong path; the tool must not let that destroy the file.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDefaultRegistry } from "../tools.js";
import { NodeShellExecutor } from "../shell.js";
import type { ToolContext } from "../types.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "litt-trunc-"));
}

function ctxFor(dir: string): ToolContext {
  return {
    cwd: dir,
    projectId: null,
    userId: "test",
    shell: new NodeShellExecutor(dir),
  } as ToolContext;
}

test("refuses to replace a manifest with a 4-byte stub", async () => {
  const dir = tmpProject();
  const manifest = JSON.stringify({ name: "x", dependencies: { a: "1.0.0" } }, null, 2).padEnd(600, " ");
  fs.writeFileSync(path.join(dir, "package.json"), manifest, "utf8");

  const result = await createDefaultRegistry().execute("project.write_file", ctxFor(dir), {
    path: "package.json",
    content: "beta",
  });

  assert.equal(result.success, false);
  assert.equal(result.data.code, "TRUNCATION_REFUSED");
  assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), manifest);
});

test("allowTruncate: true performs the replacement", async () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "package.json"), "x".repeat(600), "utf8");

  const result = await createDefaultRegistry().execute("project.write_file", ctxFor(dir), {
    path: "package.json",
    content: "beta",
    allowTruncate: true,
  });

  assert.equal(result.success, true, result.message);
  assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), "beta");
});

test("ordinary small-file overwrites are unaffected", async () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "note.txt"), "alpha", "utf8");

  const result = await createDefaultRegistry().execute("project.write_file", ctxFor(dir), {
    path: "note.txt",
    content: "beta",
  });

  assert.equal(result.success, true, result.message);
  assert.equal(fs.readFileSync(path.join(dir, "note.txt"), "utf8"), "beta");
});

test("creating a new file is unaffected", async () => {
  const dir = tmpProject();
  const result = await createDefaultRegistry().execute("project.write_file", ctxFor(dir), {
    path: ".litt/scratch/new.txt",
    content: "alpha",
  });
  assert.equal(result.success, true, result.message);
  assert.equal(fs.readFileSync(path.join(dir, ".litt/scratch/new.txt"), "utf8"), "alpha");
});

test("a large intended rewrite is unaffected", async () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "index.html"), "y".repeat(600), "utf8");
  const result = await createDefaultRegistry().execute("project.write_file", ctxFor(dir), {
    path: "index.html",
    content: "<html>" + "z".repeat(400) + "</html>",
  });
  assert.equal(result.success, true, result.message);
});
