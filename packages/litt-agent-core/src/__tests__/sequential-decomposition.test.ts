/**
 * Deterministic sequential decomposition — compound "create X, then run
 * Y, then report Z" prompts split into ordered clauses, each of which
 * still runs through the full gated loop. Conservative: only explicit
 * sequencing with an action verb in every clause.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decomposeSequentialRequest } from "../agent-loop.js";

test("splits a 'then'-joined create/run/report chain", () => {
  assert.deepEqual(
    decomposeSequentialRequest("create a file called hi.txt then run cat hi.txt then tell me what it printed"),
    [
      "create a file called hi.txt",
      "run cat hi.txt",
      "tell me what it printed",
    ],
  );
});

test("splits on semicolons", () => {
  assert.deepEqual(
    decomposeSequentialRequest("write hello.txt with 'hi'; run type hello.txt"),
    ["write hello.txt with 'hi'", "run type hello.txt"],
  );
});

test("splits on sentence boundaries before a capital letter", () => {
  assert.deepEqual(
    decomposeSequentialRequest("Create data dir. Run mkdir data. List the files."),
    ["Create data dir", "Run mkdir data", "List the files"],
  );
});

test("folds verb-less fragments into the previous clause", () => {
  assert.deepEqual(
    decomposeSequentialRequest("Read config.json. It has a port. Then fix the port."),
    ["Read config.json. It has a port", "fix the port"],
  );
});

test("returns null for single-step requests", () => {
  assert.equal(decomposeSequentialRequest("what's the weather in 49456?"), null);
  assert.equal(decomposeSequentialRequest("list the top-level directories"), null);
});

test("returns null when any clause lacks an action verb", () => {
  assert.equal(decomposeSequentialRequest("create a file then the weather in Paris"), null);
});

test("returns null for more than 4 clauses", () => {
  assert.equal(
    decomposeSequentialRequest("create a then create b then create c then create d then create e"),
    null,
  );
});

test("returns null for empty/oversized input", () => {
  assert.equal(decomposeSequentialRequest(""), null);
  assert.equal(decomposeSequentialRequest("   "), null);
  assert.equal(decomposeSequentialRequest("x".repeat(2001)), null);
});

test("does not split 'then' with no second action clause", () => {
  assert.equal(decomposeSequentialRequest("explain what changed back then"), null);
});

test("keeps filename periods from fragmenting clauses", () => {
  assert.deepEqual(
    decomposeSequentialRequest("Create hello.txt. Then run cat hello.txt."),
    ["Create hello.txt", "run cat hello.txt"],
  );
});

test("treats replace/substitute/swap as action verbs", () => {
  // Regression: "replace" was missing from STEP_ACTION_RE, so
  // "create X containing foo, then replace foo with baz in file X"
  // never decomposed — the write clause's greedy content then
  // swallowed the entire replace instruction into the file body.
  assert.deepEqual(
    decomposeSequentialRequest(
      "create a file called f.txt containing foo bar, then replace foo with baz in file f.txt",
    ),
    [
      "create a file called f.txt containing foo bar",
      "replace foo with baz in file f.txt",
    ],
  );
});

test("handles a trailing report step referencing prior output", () => {
  const steps = decomposeSequentialRequest(
    "run echo hello then show me the output then summarize what happened",
  );
  assert.equal(steps?.length, 3);
  assert.equal(steps?.[0], "run echo hello");
  assert.equal(steps?.[2], "summarize what happened");
});

test("splits 'and'-joined creation/editing instructions", () => {
  // Live gap (2026-12-09): "create a.mjs and create b.mjs" reached ONE
  // write clause, so only the first file was created. Each independent
  // create/edit instruction is its own step.
  assert.deepEqual(
    decomposeSequentialRequest("create .litt-live/a.mjs and create .litt-live/b.mjs"),
    ["create .litt-live/a.mjs", "create .litt-live/b.mjs"],
  );
  assert.deepEqual(
    decomposeSequentialRequest("create a.txt containing alpha and write b.txt containing beta"),
    ["create a.txt containing alpha", "write b.txt containing beta"],
  );
  assert.deepEqual(
    decomposeSequentialRequest("edit src/a.ts and edit src/b.ts"),
    ["edit src/a.ts", "edit src/b.ts"],
  );
});

test("does not split an 'and' that is part of a payload or a read follow-up", () => {
  assert.equal(
    decomposeSequentialRequest("create a.txt containing apples and oranges"),
    null,
  );
  assert.equal(
    decomposeSequentialRequest("read README.md and summarize it"),
    null,
  );
});

test("treats append/prepend/insert as action verbs", () => {
  // Regression: "append" was not an action verb, so
  // "create c.txt containing first then append second to c.txt" folded the
  // append clause into the write payload — the file received the literal
  // text "first. append second to c.txt" and the append never ran.
  assert.deepEqual(
    decomposeSequentialRequest("create c.txt containing first then append second to c.txt then read c.txt"),
    ["create c.txt containing first", "append second to c.txt", "read c.txt"],
  );
  assert.deepEqual(
    decomposeSequentialRequest("create d.txt containing seed then insert NOTE before the line seed in d.txt"),
    ["create d.txt containing seed", "insert NOTE before the line seed in d.txt"],
  );
});
