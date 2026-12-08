import test from "node:test";
import assert from "node:assert/strict";
import { auditWorkflows, selfCheck } from "../ci/audit-workflows.mjs";
import { validateWorkflowFiles } from "../ci/validate-workflows.mjs";

test("Brain Bridge CI is read-only and cannot provision or deploy", () => {
  const result = selfCheck();
  assert.equal(result.ok, true, result.problems.join("\n"));
});

test("Brain Bridge CI has no secrets and only the two review triggers", () => {
  const workflow = auditWorkflows().find((candidate) => candidate.file === "brain-bridge.yml");
  assert.ok(workflow, "brain-bridge.yml must exist");
  assert.deepEqual([...workflow.triggers].sort(), ["pull_request", "workflow_dispatch"]);
  assert.equal(workflow.referencesSecrets, false);
  assert.deepEqual(workflow.writePermissions, []);
  assert.deepEqual(workflow.permissions, { contents: "read" });
});

test("no auto-triggered workflow can provision the bridge", () => {
  const unsafe = auditWorkflows().filter(
    (workflow) => workflow.autoTriggered && workflow.bridgeMutations.length > 0,
  );
  assert.deepEqual(unsafe, []);
});

test("both n8n bridge workflows are inactive and graph-consistent", () => {
  const result = validateWorkflowFiles();
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.deepEqual(result.checked.sort(), [
    "09-brain-connection-proof.json",
    "10-agent-dispatch.json",
  ]);
});
