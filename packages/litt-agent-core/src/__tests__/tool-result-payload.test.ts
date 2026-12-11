/**
 * Tool-result payload regressions — the "the tool ran but the answer was
 * empty" class of failure.
 *
 * Live symptoms this pins:
 *   - a directory listing answered with a COUNT ("42 entr(y/ies)") instead
 *     of the files, because the message carried no names;
 *   - a file read answered with "N chars from README.md" instead of the
 *     bytes, so every message-only surface reported that the file could
 *     not be read;
 *   - package inspection returning only name@version, so "analyze the
 *     package" answers were incomplete;
 *   - the duplicate-call guard missing a repeat that only respelled its
 *     path ("README.md" vs "./README.md"), so successful reads re-ran.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import {
  createDefaultRegistry,
  createShellExecutor,
  canonicalToolCallKey,
} from "../index.js";
import type { ToolContext } from "../types.js";

let WORKSPACE: string;
let ctx: ToolContext;

before(() => {
  WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), "litt-tool-payload-"));
  fs.writeFileSync(path.join(WORKSPACE, "README.md"), "# Demo\n\nseed line: cedar-4417\n");
  fs.mkdirSync(path.join(WORKSPACE, "src"));
  fs.writeFileSync(path.join(WORKSPACE, "src", "app.ts"), "export const x = 1;\n");
  fs.writeFileSync(
    path.join(WORKSPACE, "package.json"),
    JSON.stringify({
      name: "demo-pkg",
      version: "1.2.3",
      description: "A demo package",
      license: "MIT",
      type: "module",
      engines: { node: ">=20" },
      workspaces: ["packages/*"],
      scripts: { build: "tsc", test: "vitest" },
      dependencies: { react: "^19.0.0" },
      devDependencies: { typescript: "^5.0.0" },
    }),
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

describe("project.list_files — the message names the entries", () => {
  it("lists real names instead of a bare count", async () => {
    const res = await createDefaultRegistry().execute("project.list_files", ctx, { path: "." });
    assert.equal(res.success, true);
    assert.match(res.message, /README\.md/);
    assert.match(res.message, /package\.json/);
    assert.match(res.message, /src\//);
    assert.doesNotMatch(res.message, /entr\(y\/ies\)/);
    // The structured payload still carries every entry.
    const files = res.data.files as Array<{ name: string; type: string }>;
    assert.ok(files.some((f) => f.name === "src" && f.type === "dir"));
    assert.equal(res.data.count, files.length);
  });
});

describe("project.read_file — the message carries the bytes", () => {
  it("returns the content, not a character count", async () => {
    const res = await createDefaultRegistry().execute("project.read_file", ctx, { path: "README.md" });
    assert.equal(res.success, true);
    assert.match(res.message, /seed line: cedar-4417/);
    assert.doesNotMatch(res.message, /^\d+ chars from/);
    assert.equal(res.data.content, "# Demo\n\nseed line: cedar-4417\n");
    assert.equal(res.data.path, "README.md");
  });

  it("preserves the requested path case in the payload", async () => {
    const res = await createDefaultRegistry().execute("project.read_file", ctx, { path: "README.md" });
    assert.equal(res.data.path, "README.md");
  });

  it("refuses image bytes instead of decoding them into model context", async () => {
    // A real PNG signature followed by binary bytes — the shape that was
    // sent to the coding model as text when an image request fell through
    // to this lane.
    fs.writeFileSync(
      path.join(WORKSPACE, "shot.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    const res = await createDefaultRegistry().execute("project.read_file", ctx, { path: "shot.png" });
    assert.equal(res.success, false);
    assert.equal(res.data.binary, true);
    assert.equal(res.data.content, undefined);
    assert.match(res.message, /PNG image/);
    assert.match(res.message, /vision lane/);
  });
});

describe("project.inspect_package — complete analysis", () => {
  it("reports metadata, scripts, deps and workspaces", async () => {
    const res = await createDefaultRegistry().execute("project.inspect_package", ctx, {});
    assert.equal(res.success, true);
    assert.match(res.message, /^demo-pkg@1\.2\.3/);
    assert.match(res.message, /2 scripts/);
    assert.match(res.message, /1 dependencies/);
    assert.match(res.message, /A demo package/);
    assert.equal(res.data.description, "A demo package");
    assert.equal(res.data.license, "MIT");
    assert.equal(res.data.type, "module");
    assert.deepEqual(res.data.engines, { node: ">=20" });
    assert.deepEqual(res.data.workspaces, ["packages/*"]);
    assert.deepEqual(Object.keys(res.data.scripts as object), ["build", "test"]);
  });
});

describe("project.run — a failure carries its diagnostic", () => {
  it("includes the failing command's stderr in the message", async () => {
    const res = await createDefaultRegistry().execute("project.run", ctx, {
      command: process.execPath,
      args: ["-e", "process.stderr.write('boom-detail-4417'); process.exit(1)"],
    });
    assert.equal(res.success, false);
    // Every text surface prints only the message — "exit 1" alone is not a
    // diagnosis.
    assert.match(res.message, /exit 1/);
    assert.match(res.message, /boom-detail-4417/);
  });

  it("keeps a successful command's message to one line", async () => {
    const res = await createDefaultRegistry().execute("project.run", ctx, {
      command: process.execPath,
      args: ["-e", "console.log('ok')"],
    });
    assert.equal(res.success, true);
    assert.match(res.message, /exit 0/);
    assert.doesNotMatch(res.message, /\n/);
  });
});

describe("canonicalToolCallKey — one key per effective call", () => {
  it("collapses path spellings that reach the same file", () => {
    const a = canonicalToolCallKey("project.read_file", { path: "README.md" });
    const b = canonicalToolCallKey("project.read_file", { path: "./README.md" });
    const c = canonicalToolCallKey("project.read_file", { path: '"README.md"' });
    const d = canonicalToolCallKey("project.read_file", { path: "README.md/" });
    assert.equal(a, b);
    assert.equal(a, c);
    assert.equal(a, d);
  });

  it("is insensitive to argument order but not to a different target", () => {
    const a = canonicalToolCallKey("project.run", { command: "git", args: ["status"] });
    const b = canonicalToolCallKey("project.run", { args: ["status"], command: "git" });
    assert.equal(a, b);
    assert.notEqual(a, canonicalToolCallKey("project.run", { command: "git", args: ["log"] }));
  });

  it("treats the project root aliases as the same directory", () => {
    const a = canonicalToolCallKey("project.list_files", { path: "." });
    const b = canonicalToolCallKey("project.list_files", { path: "./" });
    assert.equal(a, b);
  });
});
