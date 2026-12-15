/**
 * P0 — read-only package inspection must not be a mutation.
 *
 * Live failure (installed runtime 3438ea3cb, Android, litt-coder:16k over PC
 * Ollama, 2026-12-08) on the exact prompt:
 *
 *   "Read package.json using your file tools. Identify the project name and
 *    available build scripts. Do not modify anything."
 *
 *   → 16 rounds, 10 tool calls, then
 *     "Request NOT satisfied: package.json is unchanged" and exit 1.
 *
 * Three independent defects produced that, all fixed here and pinned by these
 * tests:
 *
 *   1. detectCreationRequest(): the word "build" in "build scripts" was a
 *      creation verb, and any artifact mention anywhere in the prompt made it
 *      count — so a read-only inspection was classified as "create a file".
 *      The completion gate then required package.json to change.
 *   2. decomposeSequentialRequest(): the prompt split into three "steps",
 *      including "Do not modify anything" as step 3, so the run went through
 *      the model step by step (3 redundant inspect_package calls) instead of
 *      the read lane.
 *   3. normalizeToolCallArgs(): project.inspect_package takes a DIRECTORY, but
 *      weak models name the file ({"file":"package.json"}), which was silently
 *      dropped as "no path" (or pointed at an unreadable file).
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  detectCreationRequest,
  detectMutationRequest,
  decomposeSequentialRequest,
  normalizeToolCallArgs,
} from "../agent-loop.js";
import type { ToolDefinition } from "../types.js";

/** The exact prompt from the P0 report — do not reword it. */
const P0_PROMPT =
  "Read package.json using your file tools. Identify the project name and available build scripts. Do not modify anything.";

const INSPECT_DEF = {
  id: "project.inspect_package",
  name: "inspect_package",
  description: "inspect",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  readOnly: true,
} as unknown as ToolDefinition;

test("P0: the exact read-only inspection prompt is NOT a mutation or creation request", () => {
  assert.equal(detectMutationRequest(P0_PROMPT), false);
  assert.equal(detectCreationRequest(P0_PROMPT), false);
});

test("P0: a prohibition clause is never a sequential step", () => {
  const steps = decomposeSequentialRequest(P0_PROMPT);
  // Whatever the decomposition does with the two real clauses, the
  // prohibition must not become a step the model is asked to perform.
  assert.equal(
    steps?.some((s) => /do not modify/i.test(s)) ?? false,
    false,
    `prohibition leaked into steps: ${JSON.stringify(steps)}`,
  );
});

test("P0: genuine creation requests still count", () => {
  for (const prompt of [
    "create hello.mjs that prints hi",
    "write notes.md with 'hello world'",
    "build a website for my bakery",
    "Create hello-iso4.mjs that prints iso-pass-4 with console.log",
  ]) {
    assert.equal(detectMutationRequest(prompt), true, `missed mutation: ${prompt}`);
  }
  assert.equal(detectCreationRequest("create hello.mjs that prints hi"), true);
  assert.equal(detectCreationRequest("build a website for my bakery"), true);
});

test("P0: negated mutations stay false", () => {
  for (const prompt of [
    "Do not modify package.json",
    "Read package.json and modify nothing",
    "Inspect the project without changing any file",
  ]) {
    assert.equal(detectMutationRequest(prompt), false, `false mutation: ${prompt}`);
  }
  assert.equal(detectCreationRequest("Do not create any file"), false);
});

test("P0: an imperative 'build' naming the artifact is still creation", () => {
  // Host regression (agent-loop-ollama-dispatch): this IS a request to produce
  // index.html, and a run that creates nothing must not report complete.
  // Dropping mid-clause "build" must not lose this shape.
  assert.equal(detectCreationRequest("Build me a page with index.html"), true);
  assert.equal(detectMutationRequest("Build me a page with index.html"), true);
});

test("P0: 'build' as a noun is not a creation verb", () => {
  // Every one of these is an inspection/execution request, not a creation.
  for (const prompt of [
    "Identify the available build scripts in package.json",
    "What does the build tool do in package.json?",
    "Show me the build output for app.js",
  ]) {
    assert.equal(detectCreationRequest(prompt), false, `false creation: ${prompt}`);
  }
});

test("P0: inspect_package accepts the file a weak model names", () => {
  const fromFile = normalizeToolCallArgs(
    "project.inspect_package",
    { file: "package.json" },
    [INSPECT_DEF],
  );
  assert.equal(fromFile.inputs.path, ".");

  const nested = normalizeToolCallArgs(
    "project.inspect_package",
    { path: "packages/litt-cli/package.json" },
    [INSPECT_DEF],
  );
  assert.equal(nested.inputs.path, "packages/litt-cli");

  const alias = normalizeToolCallArgs(
    "project.inspect_package",
    { package: "apps/web" },
    [INSPECT_DEF],
  );
  assert.equal(alias.inputs.path, "apps/web");
});

test("P0: ambiguous or empty aliases are left alone (nothing is invented)", () => {
  const ambiguous = normalizeToolCallArgs(
    "project.inspect_package",
    { file: "package.json", dir: "packages/x" },
    [INSPECT_DEF],
  );
  assert.equal(ambiguous.inputs.path, undefined);

  const empty = normalizeToolCallArgs(
    "project.inspect_package",
    { file: "   " },
    [INSPECT_DEF],
  );
  assert.equal(empty.inputs.path, undefined);
});
