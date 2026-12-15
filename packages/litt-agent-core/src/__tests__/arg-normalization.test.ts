/**
 * Bounded argument normalization — local models emit the right value
 * under the wrong key ("file" for "path"). Recovery renames declared
 * donor aliases ONLY when the target is missing and the donor is
 * unambiguous. It never invents a value and never bypasses validation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeToolCallArgs,
  validateToolCallArgs,
  describeToolArgSchema,
} from "../agent-loop.js";
import type { ToolDefinition } from "../types.js";

const WRITE_FILE: ToolDefinition = {
  id: "project.write_file",
  name: "write_file",
  description: "write",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  readOnly: false,
};
const DEFS = [WRITE_FILE];

test("donor alias renames to required path", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { file: "a.txt", content: "x" }, DEFS);
  assert.deepEqual(r.renames, [["file", "path"]]);
  assert.equal(r.inputs.path, "a.txt");
  assert.equal(validateToolCallArgs("project.write_file", r.inputs, DEFS), null);
});

test("donor alias renames to required content", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { path: "a.txt", text: "hello" }, DEFS);
  assert.deepEqual(r.renames, [["text", "content"]]);
  assert.equal(r.inputs.content, "hello");
});

test("multiple donors -> ambiguous -> untouched (still fails)", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { file: "a.txt", filename: "b.txt", content: "x" }, DEFS);
  assert.equal(r.renames.length, 0);
  assert.equal(r.inputs.path, undefined);
  assert.match(validateToolCallArgs("project.write_file", r.inputs, DEFS)!, /Missing required/);
});

test("no donor -> untouched (still fails, nothing invented)", () => {
  const r = normalizeToolCallArgs("project.write_file", { content: "x" }, DEFS);
  assert.equal(r.renames.length, 0);
  assert.match(validateToolCallArgs("project.write_file", r.inputs, DEFS)!, /Missing required argument: path/);
});

test("existing correct arg is never overwritten by a donor", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { path: "real.txt", file: "decoy.txt", content: "x" }, DEFS);
  assert.equal(r.renames.length, 0);
  assert.equal(r.inputs.path, "real.txt");
});

test("non-string donor is ignored", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { file: { nested: "a.txt" }, content: "x" }, DEFS);
  assert.equal(r.renames.length, 0);
});

test("unknown tool passes through", () => {
  const r = normalizeToolCallArgs("nope.tool", { file: "a" }, DEFS);
  assert.equal(r.renames.length, 0);
  assert.equal(r.inputs.file, "a");
});

test("valid call is unchanged", () => {
  const input = { path: "a.txt", content: "x" };
  const r = normalizeToolCallArgs("project.write_file", input, DEFS);
  assert.equal(r.renames.length, 0);
  assert.deepEqual(r.inputs, input);
});

test("placeholder tokens still rejected (FILE_PATH)", () => {
  const err = validateToolCallArgs("project.write_file",
    { path: "FILE_PATH", content: "x" }, DEFS);
  assert.match(err!, /unresolved placeholder/);
});

test("uppercase user content is NOT a placeholder (MADE_BY_LITT)", () => {
  const err = validateToolCallArgs("project.write_file",
    { path: "a.txt", content: "MADE_BY_LITT" }, DEFS);
  assert.equal(err, null);
});

test("compound placeholder head-word still rejected (PATH_TO_FILE)", () => {
  const err = validateToolCallArgs("project.write_file",
    { path: "PATH_TO_FILE", content: "x" }, DEFS);
  assert.match(err!, /unresolved placeholder/);
});

test("double-wrapped envelope unwraps to real args (captured 1.7b shape)", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { tool: "project_write_file", inputs: { content: "MADE_BY_LITT", path: "litt-created-marker.txt" } }, DEFS);
  assert.equal(r.inputs.path, "litt-created-marker.txt");
  assert.equal(r.inputs.content, "MADE_BY_LITT");
  assert.equal(validateToolCallArgs("project.write_file", r.inputs, DEFS), null);
});

test("non-pure envelope is NOT unwrapped", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { tool: "x", inputs: { path: "a" }, extra: "keep" }, DEFS);
  assert.equal(r.inputs.path, undefined); // not descended — extra key present
});

// ─── Positional array arguments (observed live: litt-coder:16k emitted
// "arguments": ["greeting.txt","hello litt"] for project.write_file) ──

test("positional array maps onto schema order", () => {
  const r = normalizeToolCallArgs("project.write_file",
    ["greeting.txt", "hello litt"] as unknown as Record<string, unknown>, DEFS);
  assert.equal(r.inputs.path, "greeting.txt");
  assert.equal(r.inputs.content, "hello litt");
  assert.equal(r.changed, true);
  assert.equal(validateToolCallArgs("project.write_file", r.inputs, DEFS), null);
});

test("positional array shorter than schema fills leading props only", () => {
  const r = normalizeToolCallArgs("project.write_file",
    ["only-path.txt"] as unknown as Record<string, unknown>, DEFS);
  assert.equal(r.inputs.path, "only-path.txt");
  // content still missing — validation fails honestly, nothing invented.
  assert.match(validateToolCallArgs("project.write_file", r.inputs, DEFS)!, /Missing required argument: content/);
});

test("positional array longer than schema is left untouched", () => {
  const r = normalizeToolCallArgs("project.write_file",
    ["a", "b", "c"] as unknown as Record<string, unknown>, DEFS);
  assert.equal(r.inputs.path, undefined);
  assert.equal(r.changed, false);
});

test("positional array with object element is left untouched", () => {
  const r = normalizeToolCallArgs("project.write_file",
    ["a.txt", { nested: true }] as unknown as Record<string, unknown>, DEFS);
  assert.equal(r.inputs.path, undefined);
});

test("empty positional array is left untouched", () => {
  const r = normalizeToolCallArgs("project.write_file",
    [] as unknown as Record<string, unknown>, DEFS);
  assert.equal(r.inputs.path, undefined);
});

// ─── Schema hint on validation failure (bounded self-correction) ──

test("describeToolArgSchema lists required fields with types", () => {
  const hint = describeToolArgSchema("project.write_file", DEFS);
  assert.match(hint, /path\*: string/);
  assert.match(hint, /content\*: string/);
});

test("describeToolArgSchema marks optional fields without *", () => {
  const def: ToolDefinition = {
    id: "project.read_file",
    name: "read_file",
    description: "read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, maxLines: { type: "number" } },
      required: ["path"],
    },
    readOnly: true,
  };
  const hint = describeToolArgSchema("project.read_file", [def]);
  assert.match(hint, /path\*: string/);
  assert.match(hint, /maxLines: number/);
  assert.doesNotMatch(hint, /maxLines\*/);
});

test("describeToolArgSchema caps wide schemas", () => {
  const props: Record<string, { type: string }> = {};
  for (let i = 0; i < 12; i++) props[`f${i}`] = { type: "string" };
  const def: ToolDefinition = {
    id: "wide.tool", name: "wide", description: "w",
    inputSchema: { type: "object", properties: props, required: [] },
    readOnly: true,
  };
  const hint = describeToolArgSchema("wide.tool", [def]);
  assert.match(hint, /\+4 more/);
  assert.doesNotMatch(hint, /f11/);
});

test("describeToolArgSchema returns empty for unknown tool or no schema", () => {
  assert.equal(describeToolArgSchema("nope.tool", DEFS), "");
  const noSchema: ToolDefinition = {
    id: "bare.tool", name: "bare", description: "b",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
  };
  assert.equal(describeToolArgSchema("bare.tool", [noSchema]), "");
});

// ─── project.run argv recovery (live multi-step gap) ───────────────
// project.run has NO shell: command must be a bare executable and the
// rest belongs in args[]. Weak models emit the shell shape.

const RUN_DEF: ToolDefinition = {
  id: "project.run",
  name: "run",
  description: "run",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      args: { type: "array", items: { type: "string" } },
    },
    required: ["command"],
  },
  readOnly: true,
};
const RUN_DEFS = [RUN_DEF];

test("space-joined command string splits into argv", () => {
  const r = normalizeToolCallArgs("project.run",
    { command: "cat hello.txt" }, RUN_DEFS);
  assert.equal(r.inputs.command, "cat");
  assert.deepEqual(r.inputs.args, ["hello.txt"]);
  assert.equal(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("split command prepends to existing args array", () => {
  const r = normalizeToolCallArgs("project.run",
    { command: "git status", args: ["--short"] }, RUN_DEFS);
  assert.equal(r.inputs.command, "git");
  assert.deepEqual(r.inputs.args, ["status", "--short"]);
});

test("string args wraps into one-element array", () => {
  const r = normalizeToolCallArgs("project.run",
    { command: "cat", args: "hello.txt" }, RUN_DEFS);
  assert.equal(r.inputs.command, "cat");
  assert.deepEqual(r.inputs.args, ["hello.txt"]);
});

test("bare command without spaces is untouched", () => {
  const r = normalizeToolCallArgs("project.run",
    { command: "pnpm", args: ["test"] }, RUN_DEFS);
  assert.equal(r.inputs.command, "pnpm");
  assert.deepEqual(r.inputs.args, ["test"]);
  assert.equal(r.renames.filter(([f]) => f.startsWith("command")).length, 0);
});

test("shell donor alias renames to command then splits", () => {
  const r = normalizeToolCallArgs("project.run",
    { shell: "echo hi" }, RUN_DEFS);
  assert.equal(r.inputs.command, "echo");
  assert.deepEqual(r.inputs.args, ["hi"]);
  assert.equal(r.inputs.shell, undefined);
  assert.equal(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("args-only shape promotes argv[0] to command (live Termux gap)", () => {
  // litt-coder:16k emitted {"args": ["cat", "data/hi.txt"]} with NO
  // command key — every round failed validation until maxRounds.
  const r = normalizeToolCallArgs("project.run",
    { args: ["cat", "data/hi.txt"] }, RUN_DEFS);
  assert.equal(r.inputs.command, "cat");
  assert.deepEqual(r.inputs.args, ["data/hi.txt"]);
  assert.equal(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("args-only string wraps then promotes and splits", () => {
  const r = normalizeToolCallArgs("project.run",
    { args: "cat hello.txt" }, RUN_DEFS);
  assert.equal(r.inputs.command, "cat");
  assert.deepEqual(r.inputs.args, ["hello.txt"]);
  assert.equal(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("args-only with non-string first element is untouched", () => {
  const r = normalizeToolCallArgs("project.run",
    { args: [42, "cat"] }, RUN_DEFS);
  assert.equal(r.inputs.command, undefined);
  assert.notEqual(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("lone string arg containing spaces is NOT split", () => {
  const r = normalizeToolCallArgs("project.run",
    { command: "cat", args: ["my file.txt"] }, RUN_DEFS);
  assert.equal(r.inputs.command, "cat");
  assert.deepEqual(r.inputs.args, ["my file.txt"]);
});

test("run argv recovery does not apply to other tools", () => {
  const r = normalizeToolCallArgs("project.write_file",
    { path: "a.txt", content: "x y" }, DEFS);
  assert.equal(r.inputs.content, "x y");
});

// ─── Positional arrays for tools with no args, and nested argv ─────────
// Captured live (Windows, litt-coder:16k): `project.build` arrived with a
// positional array and `project.run` with a nested argv array
// (["node", ["scratch/probe.js"]]). Both were rejected as "received an
// array" and the model retried until the round budget was gone.

const NO_ARG_DEF: ToolDefinition = {
  id: "project.build",
  name: "build",
  description: "build",
  inputSchema: { type: "object", properties: {} },
  readOnly: false,
};

test("any positional array maps to {} for a tool that declares no arguments", () => {
  const r = normalizeToolCallArgs("project.build",
    ["whatever"] as unknown as Record<string, unknown>, [NO_ARG_DEF]);
  assert.deepEqual(r.inputs, {});
  assert.equal(r.changed, true);
  assert.equal(validateToolCallArgs("project.build", r.inputs, [NO_ARG_DEF]), null);
});

test("nested argv array maps onto a declared array slot", () => {
  const r = normalizeToolCallArgs("project.run",
    ["node", ["scratch/probe.js"]] as unknown as Record<string, unknown>, RUN_DEFS);
  assert.equal(r.inputs.command, "node");
  assert.deepEqual(r.inputs.args, ["scratch/probe.js"]);
  assert.equal(validateToolCallArgs("project.run", r.inputs, RUN_DEFS), null);
});

test("nested array in a string slot is still refused (nothing invented)", () => {
  const r = normalizeToolCallArgs("project.write_file",
    [["not", "a", "path"], "body"] as unknown as Record<string, unknown>, DEFS);
  assert.notEqual(validateToolCallArgs("project.write_file", r.inputs, DEFS), null);
  assert.equal(r.changed, false);
});
