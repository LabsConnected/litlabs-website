/**
 * Regression: a live repo-inspection run failed because the model called
 * project.status with `inputs: []`. Normalization only repaired NON-empty
 * positional arrays, so validation rejected the call, and the model
 * repeated the identical invalid call until the run was stopped —
 * "the task was NOT completed" on a request the first two calls had
 * already answered.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { normalizeToolCallArgs, validateToolCallArgs } from "../agent-loop.js";
import { createDefaultRegistry } from "../tools.js";

const defs = createDefaultRegistry().list();

test("`inputs: []` becomes the empty object a zero-arg tool expects", () => {
  const normalized = normalizeToolCallArgs("project.status", [] as unknown as Record<string, unknown>, defs);
  assert.deepEqual(normalized.inputs, {});
  assert.equal(validateToolCallArgs("project.status", normalized.inputs, defs), null);
});

test("`inputs: []` is accepted for a tool whose only argument is optional", () => {
  const normalized = normalizeToolCallArgs("system.services.list", [] as unknown as Record<string, unknown>, defs);
  assert.deepEqual(normalized.inputs, {});
  assert.equal(validateToolCallArgs("system.services.list", normalized.inputs, defs), null);
});

test("a single wrapped argument object is unwrapped", () => {
  const normalized = normalizeToolCallArgs(
    "system.services.list",
    [{ filter: "sshd" }] as unknown as Record<string, unknown>,
    defs,
  );
  assert.deepEqual(normalized.inputs, { filter: "sshd" });
  assert.equal(validateToolCallArgs("system.services.list", normalized.inputs, defs), null);
});

test("a non-empty positional array still maps in schema order", () => {
  const normalized = normalizeToolCallArgs(
    "project.write_file",
    ["note.txt", "hello"] as unknown as Record<string, unknown>,
    defs,
  );
  assert.deepEqual(normalized.inputs, { path: "note.txt", content: "hello" });
});

test("an object call is untouched", () => {
  const input = { filter: "sshd" };
  const normalized = normalizeToolCallArgs("system.services.list", input, defs);
  assert.deepEqual(normalized.inputs, input);
  assert.equal(normalized.changed, false);
});
