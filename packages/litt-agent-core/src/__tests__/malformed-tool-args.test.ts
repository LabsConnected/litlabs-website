/**
 * P0 — MALFORMED TOOL ARGUMENT handling.
 *
 * The pre-dispatch gate already rejected placeholders, missing required
 * fields, invalid JSON, and positional arrays. It did not reject a
 * declared argument carrying the wrong JSON TYPE, nor arguments that were
 * not an object at all — both fail deep inside execution (or silently run
 * a different command than the model asked for, e.g. mixed-type argv).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { validateToolCallArgs } from "../agent-loop.js";
import type { ToolDefinition } from "../types.js";

const toolDefs = [
  {
    id: "project.read_file",
    name: "Read file",
    description: "Read a file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "number" } },
      required: ["path"],
    },
  },
  {
    id: "project.run",
    name: "Run",
    description: "Run a program",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array" } },
      required: ["command"],
    },
  },
] as unknown as ToolDefinition[];

test("accepts well-formed arguments", () => {
  assert.equal(
    validateToolCallArgs("project.read_file", { path: "src/app.ts", limit: 20 }, toolDefs),
    null,
  );
  assert.equal(
    validateToolCallArgs("project.run", { command: "git", args: ["status", "--short"] }, toolDefs),
    null,
  );
});

test("rejects arguments that are not an object", () => {
  const fromScalar = validateToolCallArgs(
    "project.read_file",
    "not-an-object" as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(fromScalar ?? "", /expected a JSON object/i);
  assert.match(fromScalar ?? "", /received string/);

  const fromArray = validateToolCallArgs(
    "project.read_file",
    ["src/app.ts"] as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(fromArray ?? "", /received an array/i);
});

test("rejects wrong JSON types with the expected type named", () => {
  const path = validateToolCallArgs(
    "project.read_file",
    { path: 123 } as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(path ?? "", /"path" must be string \(received number\)/);

  const limit = validateToolCallArgs(
    "project.read_file",
    { path: "src/app.ts", limit: "10" } as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(limit ?? "", /"limit" must be number \(received string\)/);

  const args = validateToolCallArgs(
    "project.run",
    { command: "git", args: "status" } as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(args ?? "", /"args" must be array/i);
});

test("rejects mixed-type argv instead of running a different command", () => {
  const err = validateToolCallArgs(
    "project.run",
    { command: "git", args: ["status", 5] } as unknown as Record<string, unknown>,
    toolDefs,
  );
  assert.match(err ?? "", /array of strings/i);
  assert.match(err ?? "", /element 1 is number/);
});

test("keeps invalid-JSON marker and required-field behavior intact", () => {
  assert.match(
    validateToolCallArgs("project.read_file", { __litt_invalid_arguments__: "{path:" }, toolDefs) ?? "",
    /invalid JSON/i,
  );
  assert.match(
    validateToolCallArgs("project.read_file", {}, toolDefs) ?? "",
    /Missing required argument: path/,
  );
  assert.match(
    validateToolCallArgs("project.read_file", { path: "   " }, toolDefs) ?? "",
    /is empty/,
  );
});

test("placeholder rejection is unchanged", () => {
  assert.match(
    validateToolCallArgs("project.read_file", { path: "PATH_TO_FILE" }, toolDefs) ?? "",
    /placeholder/i,
  );
});
