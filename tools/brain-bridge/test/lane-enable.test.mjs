import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableLane, LANES_PATH } from "../lane-enable.mjs";

function tempLanes() {
  const dir = mkdtempSync(join(tmpdir(), "brain-bridge-lane-"));
  const path = join(dir, "lanes.json");
  writeFileSync(path, readFileSync(LANES_PATH, "utf8"));
  return path;
}

const APPROVAL = { approve: true, approvedBy: "Larry", reason: "approved for dispatch" };

test("lane enablement refuses without explicit approval", () => {
  const path = tempLanes();
  const before = readFileSync(path, "utf8");
  const result = enableLane({ lanesPath: path, lane: "CODE" });
  assert.equal(result.status, "refused");
  assert.ok(result.problems.some((problem) => /--approve/.test(problem)));
  assert.equal(readFileSync(path, "utf8"), before);
});

test("lane enablement requires approver and reason", () => {
  const path = tempLanes();
  const result = enableLane({ lanesPath: path, lane: "CODE", approve: true });
  assert.equal(result.status, "refused");
  assert.ok(result.problems.some((problem) => /approved-by/.test(problem)));
  assert.ok(result.problems.some((problem) => /reason/.test(problem)));
});

test("lane enablement rejects an unknown lane", () => {
  const path = tempLanes();
  const result = enableLane({ lanesPath: path, lane: "NOPE", ...APPROVAL });
  assert.equal(result.status, "unknown_lane");
});

test("dry run records nothing and enables nothing", () => {
  const path = tempLanes();
  const before = readFileSync(path, "utf8");
  const result = enableLane({ lanesPath: path, lane: "CODE", ...APPROVAL, dryRun: true });
  assert.equal(result.status, "planned");
  assert.equal(readFileSync(path, "utf8"), before);
});

test("approved enablement flips exactly one lane and records the approval", () => {
  const path = tempLanes();
  const result = enableLane({ lanesPath: path, lane: "CODE", ...APPROVAL });
  assert.equal(result.status, "enabled");
  const registry = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(registry.lanes.CODE.bridge_enabled, true);
  assert.equal(registry.lanes.CODE.model, "litt-coder:16k");
  assert.equal(registry.lanes.CHAT.bridge_enabled, true);
  assert.equal(registry.lanes.BUILD.bridge_enabled, true);
  assert.equal(registry.lanes.QUICK.bridge_enabled, false);
  assert.equal(registry.lanes.TOOLS.bridge_enabled, false);
  assert.equal(registry.lanes.OPENCODE.bridge_enabled, false);
  assert.equal(registry.approvals.CODE.approved_by, "Larry");
  assert.equal(registry.approvals.CODE.reason, "approved for dispatch");
});

test("enablement is idempotent and does not rewrite an already-enabled lane", () => {
  const path = tempLanes();
  assert.equal(enableLane({ lanesPath: path, lane: "CODE", ...APPROVAL }).status, "enabled");
  const afterFirst = readFileSync(path, "utf8");
  const second = enableLane({ lanesPath: path, lane: "CODE" });
  assert.equal(second.status, "already_enabled");
  assert.equal(readFileSync(path, "utf8"), afterFirst);
});

test("enablement never changes a model mapping", () => {
  const path = tempLanes();
  const before = JSON.parse(readFileSync(path, "utf8"));
  enableLane({ lanesPath: path, lane: "TOOLS", ...APPROVAL });
  const after = JSON.parse(readFileSync(path, "utf8"));
  for (const lane of Object.keys(before.lanes)) {
    assert.equal(after.lanes[lane].model, before.lanes[lane].model, `${lane} model changed`);
  }
});
