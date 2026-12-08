/**
 * P0-1 — Windows-native read-only inspection tools, executed for real.
 *
 * These are integration tests on purpose: the failure mode they guard
 * against is a tool that exists in the registry but cannot actually query
 * this machine (wrong cmdlet, wrong argv, unparseable output). A mocked
 * shell would prove none of that.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultRegistry } from "../tools.js";
import { NodeShellExecutor } from "../shell.js";
import type { ToolContext } from "../types.js";

const win = process.platform === "win32";

function ctx(): ToolContext {
  const shell = new NodeShellExecutor(process.cwd());
  return {
    cwd: process.cwd(),
    projectId: null,
    userId: "test",
    shell,
  } as ToolContext;
}

test("the four Windows tools are registered and honest about their capability", { skip: !win }, () => {
  const registry = createDefaultRegistry();
  for (const id of [
    "system.services.list",
    "system.tasks.list",
    "system.processes.list",
    "system.network.status",
  ]) {
    const entry = registry.get(id);
    assert.ok(entry, `${id} must be registered on Windows`);
    assert.equal(entry.definition.readOnly, true, `${id} only reads state`);
    assert.equal(entry.metadata.mutating, false, `${id} must not be mutation-tracked`);
  }
});

test("system.services.list returns real service state", { skip: !win }, async () => {
  const result = await createDefaultRegistry().execute("system.services.list", ctx(), {});
  assert.equal(result.success, true, `services query failed: ${result.message}`);
  const items = result.data.items as Array<{ Name?: string; Status?: string }>;
  assert.ok(Array.isArray(items) && items.length > 0, "expected at least one service");
  assert.equal(typeof items[0].Name, "string");
  assert.match(String(items[0].Status), /Running|Stopped|Paused/i);
});

test("system.services.list honours a filter without interpolating it", { skip: !win }, async () => {
  const result = await createDefaultRegistry().execute("system.services.list", ctx(), {
    filter: "sshd",
  });
  assert.equal(result.success, true, result.message);
  const items = result.data.items as Array<{ Name?: string }>;
  assert.ok(items.every((s) => String(s.Name ?? "").toLowerCase().includes("sshd")));
});

test("system.processes.list returns structured process rows", { skip: !win }, async () => {
  const result = await createDefaultRegistry().execute("system.processes.list", ctx(), {});
  assert.equal(result.success, true, result.message);
  const items = result.data.items as Array<{ Id?: number; ProcessName?: string }>;
  assert.ok(items.length > 0);
  assert.equal(typeof items[0].Id, "number");
  assert.equal(typeof items[0].ProcessName, "string");
});

test("system.network.status returns listening endpoints", { skip: !win }, async () => {
  const result = await createDefaultRegistry().execute("system.network.status", ctx(), {});
  assert.equal(result.success, true, result.message);
  const items = result.data.items as Array<{ LocalPort?: number }>;
  assert.ok(items.length > 0);
  assert.ok(items.every((e) => typeof e.LocalPort === "number"));
});

test("system.tasks.list returns scheduled tasks", { skip: !win }, async () => {
  const result = await createDefaultRegistry().execute("system.tasks.list", ctx(), {});
  assert.equal(result.success, true, result.message);
  const items = result.data.items as Array<{ TaskName?: string; State?: string }>;
  assert.ok(items.length > 0);
  assert.equal(typeof items[0].TaskName, "string");
});
