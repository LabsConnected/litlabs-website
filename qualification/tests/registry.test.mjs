import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { loadRegistry, selectRequirements, validateRegistry } from "../lib/registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const registryPath = path.join(root, "qualification", "requirements.json");
const scenariosPath = path.join(root, "qualification", "fixtures", "acceptance-scenarios.json");

test("canonical registry has complete, unique, supported requirement records", async () => {
  const registry = await loadRegistry(registryPath);
  assert.equal(registry.schemaVersion, 1);
  assert.ok(registry.requirements.length >= 70, "expected a broad ecosystem registry");
  const ids = registry.requirements.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "requirement IDs must be unique");
  for (const prefix of ["CLI-", "STUDIO-", "INFRA-", "PUBLISH-", "RELEASE-"]) {
    assert.ok(ids.some((id) => id.startsWith(prefix)), `missing ${prefix} requirements`);
  }
  const requiredFields = ["id", "description", "priority", "platform", "componentOwner", "dependencies", "acceptanceCriteria", "verificationCommand", "expectedResult", "evidenceRequirements", "status", "lastVerifiedTimestamp", "verifiedCommitSha", "knownLimitations", "repairClassification", "requiredApprovalLevel", "profiles", "relevantPaths"];
  for (const item of registry.requirements) {
    for (const field of requiredFields) assert.ok(Object.hasOwn(item, field), `${item.id} missing ${field}`);
  }
});

test("validator rejects duplicate IDs and unsupported status or repair classes", () => {
  const base = {
    id: "CLI-TEST-001", description: "test", priority: "P1", platform: ["windows"], componentOwner: "CLI", dependencies: [], acceptanceCriteria: ["observable behavior"],
    verificationCommand: { checkId: "registry.validate", display: "node qualification/runners/qualification.mjs verify --quick" }, expectedResult: "PASS", evidenceRequirements: ["exit code"], status: "UNVERIFIED", lastVerifiedTimestamp: null, verifiedCommitSha: null, knownLimitations: [], repairClassification: "SAFE", requiredApprovalLevel: "NONE", profiles: ["quick"], relevantPaths: ["qualification/**"],
  };
  assert.throws(() => validateRegistry({ schemaVersion: 1, requirements: [base, { ...base }] }), /duplicate requirement ID/i);
  assert.throws(() => validateRegistry({ schemaVersion: 1, requirements: [{ ...base, status: "MAYBE" }] }), /status/i);
  assert.throws(() => validateRegistry({ schemaVersion: 1, requirements: [{ ...base, repairClassification: "AUTO" }] }), /repairClassification/i);
});

test("profile and component selection is deterministic", async () => {
  const registry = await loadRegistry(registryPath);
  const selected = selectRequirements(registry, { profiles: ["quick"], components: ["cli"] });
  assert.ok(selected.length > 0);
  assert.ok(selected.every((item) => item.profiles.includes("quick")));
  assert.ok(selected.every((item) => item.id.startsWith("CLI-")));
  assert.deepEqual(selected.map((item) => item.id), [...selected.map((item) => item.id)].sort());
});

test("acceptance fixture enumerates all 30 requested journeys and isolates mutations", async () => {
  const { readFile } = await import("node:fs/promises");
  const scenarios = JSON.parse(await readFile(scenariosPath, "utf8"));
  assert.equal(scenarios.schemaVersion, 1);
  assert.equal(scenarios.scenarios.length, 30);
  assert.deepEqual(scenarios.scenarios.map((item) => item.number), Array.from({ length: 30 }, (_, i) => i + 1));
  const mutationScenarios = scenarios.scenarios.filter((item) => item.mutatesState);
  assert.ok(mutationScenarios.length > 0);
  assert.ok(mutationScenarios.every((item) => item.fixtureIsolation === "disposable"));
  assert.ok(scenarios.scenarios.some((item) => item.platforms.includes("termux")));
  assert.ok(scenarios.scenarios.some((item) => item.requiresRealOllama));
  assert.ok(scenarios.scenarios.some((item) => item.requiresInstalledCli));
});


test("execution reliability is a release dependency with ten evidence-backed journeys", async () => {
  const { readFile } = await import("node:fs/promises");
  const registry = await loadRegistry(registryPath);
  const gate = registry.requirements.find((item) => item.id === "EXEC-GATE-001");
  const release = registry.requirements.find((item) => item.id === "RELEASE-001");
  assert.equal(gate.priority, "P0");
  assert.equal(gate.verificationCommand.checkId, "execution.runtime");
  assert.ok(release.dependencies.includes(gate.id));
  const fixture = JSON.parse(await readFile(scenariosPath, "utf8"));
  const profile = fixture.executionReliability;
  assert.deepEqual(gate.evidenceRequirements, profile.evidenceFields);
  assert.equal(profile.checks.length, 10);
  assert.equal(new Set(profile.checks.map(({ id }) => id)).size, 10);
  const ids = new Set(fixture.scenarios.map(({ id }) => id));
  for (const check of profile.checks) {
    assert.ok(check.reuses.length > 0 && check.reuses.every((id) => ids.has(id)));
    assert.ok(check.passCriteria.length > 0 && check.surfaces.length > 0);
  }
  const publish = profile.checks.find(({ id }) => id === "EXEC-REL-010");
  assert.deepEqual(publish.surfaces, ["staging-only"]);
  assert.match(publish.passCriteria, /scoped owner approval/);
});
