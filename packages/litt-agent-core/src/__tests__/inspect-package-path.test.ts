/**
 * Regression tests for project.inspect_package "path" argument.
 *
 * Bug: the tool always read <projectRoot>/package.json, so asking about a
 * sub-package (e.g. "packages/litt-cli") returned the ROOT package's
 * name/version and the model reported it as the sub-package's — wrong
 * evidence, wrong answer. The tool now accepts an optional sandboxed
 * directory path.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { createDefaultRegistry, createShellExecutor } from "../index.js";
import type { ToolContext } from "../types.js";

let WORKSPACE: string;
let ctx: ToolContext;

before(() => {
  WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), "litt-inspect-pkg-"));
  fs.writeFileSync(
    path.join(WORKSPACE, "package.json"),
    JSON.stringify({ name: "root-pkg", version: "9.9.9" }),
  );
  const sub = path.join(WORKSPACE, "packages", "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(
    path.join(sub, "package.json"),
    JSON.stringify({ name: "sub-pkg", version: "0.1.1" }),
  );
  ctx = {
    cwd: WORKSPACE,
    projectId: null,
    userId: null,
    shell: createShellExecutor(WORKSPACE),
  };
});

after(() => {
  fs.rmSync(WORKSPACE, { recursive: true, force: true });
});

describe("project.inspect_package — path argument", () => {
  it("defaults to the root package.json when path is omitted", async () => {
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {});
    assert.equal(res.success, true);
    // The message now carries the analysis counts, not just the id — a bare
    // "name@version" was the whole "incomplete package inspection" answer.
    assert.match(res.message, /^root-pkg@9\.9\.9/);
    assert.match(res.message, /0 scripts/);
  });

  it("inspects a subdirectory package.json via path", async () => {
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {
      path: "packages/sub",
    });
    assert.equal(res.success, true);
    assert.match(res.message, /^sub-pkg@0\.1\.1/);
    assert.equal(res.data.version, "0.1.1");
  });

  it("rejects path traversal outside the workspace", async () => {
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {
      path: "../escape",
    });
    assert.equal(res.success, false);
    assert.match(res.message, /outside the project sandbox/);
  });

  it("rejects absolute paths", async () => {
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {
      path: path.join(WORKSPACE, "packages", "sub"),
    });
    assert.equal(res.success, false);
  });

  it("reports a truthful failure for a directory without package.json", async () => {
    const empty = path.join(WORKSPACE, "empty-dir");
    fs.mkdirSync(empty);
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {
      path: "empty-dir",
    });
    assert.equal(res.success, false);
    assert.match(res.message, /No package\.json found/);
  });
});
