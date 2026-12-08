/**
 * Tool metadata coherence.
 *
 * `ToolDefinition.readOnly` means "this tool cannot execute an external
 * program", and the agent loop uses it to decide whether several calls in
 * one turn may run in PARALLEL. `project.run` was declared readOnly:true,
 * so two `project.run` calls — which can each mutate the machine — were
 * eligible to run concurrently. check/test/build spawn a process too.
 *
 * `project.edit_file` was also referenced by the mission planner and the
 * cockpit as a mutation tool while no such tool exists in the registry,
 * so mutation accounting had a permanently dead branch.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultRegistry } from "../tools.js";

const registry = createDefaultRegistry();

test("executing tools are never declared read-only", () => {
  for (const id of ["project.run", "project.check", "project.test", "project.build"]) {
    const entry = registry.get(id);
    assert.ok(entry, `${id} must be registered`);
    assert.equal(
      entry.definition.readOnly,
      false,
      `${id} spawns a process and must not be parallel-dispatched as read-only`,
    );
  }
});

test("genuine read-only inspection tools stay read-only", () => {
  for (const id of [
    "project.status", "project.diff", "project.log", "project.branch",
    "project.list_files", "project.read_file", "project.search", "project.profile",
  ]) {
    const entry = registry.get(id);
    assert.ok(entry, `${id} must be registered`);
    assert.equal(entry.definition.readOnly, true, `${id} must stay read-only`);
  }
});

test("no registry tool pretends to be the removed edit tool", () => {
  assert.equal(registry.get("project.edit_file"), null);
});
