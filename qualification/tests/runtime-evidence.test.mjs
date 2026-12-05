import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyReleaseReadiness, verifyRuntimeEvidence } from "../lib/runtime-evidence.mjs";
import { loadRegistry, validateRegistry } from "../lib/registry.mjs";

const profileBytes = await readFile(new URL("../fixtures/acceptance-scenarios.json", import.meta.url));
const fixture = JSON.parse(profileBytes);
const profile = fixture.executionReliability;
const candidate = { studio: "1".repeat(40), terminal: "2".repeat(40), cli: "3".repeat(40) };
const digest = (x) => createHash("sha256").update(x).digest("hex");
const now = Date.parse("2026-12-05T18:00:00Z");
const sourceBySurface = {
  "studio-desktop": "browser-staging",
  "studio-mobile": "browser-staging",
  "cli-windows": "installed-cli",
  "cli-android": "installed-cli",
  "staging-publish": "staging-deployment",
  "docker-isolated": "docker-runtime",
};
const surfaces = {
  studio: ["studio-desktop", "studio-mobile"], cli: ["cli-windows", "cli-android"],
  "cli-if-supported": [], "staging-only": ["staging-publish"], "docker-separate": ["docker-isolated"],
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

async function collect(t, verifiedAt = now) {
  const artifactsDirectory = await mkdtemp(path.join(os.tmpdir(), "litt-evidence-test-"));
  t.after(() => rm(artifactsDirectory, { recursive: true, force: true }));
  const routesByJourney = {};
  const records = [];
  for (const row of profile.checks) {
    const matrix = routesByJourney[row.id] = {};
    for (const surface of row.surfaces.flatMap((key) => surfaces[key])) {
      matrix[surface] = ["fixture:route-a"];
      if (row.id === "EXEC-REL-003") matrix[surface].push("fixture:route-b");
      for (const route of matrix[surface]) {
        const name = `artifact-${records.length}.json`;
        const data = JSON.stringify({ syntheticTest: true, number: records.length });
        await writeFile(path.join(artifactsDirectory, name), data);
        records.push({
          journey: row.id, surface, route, source: sourceBySurface[surface], verdict: "PASS",
          evidenceType: "runtime", runId: `sample-${records.length}`, fixtureId: "scratch",
          observedAt: new Date(verifiedAt - 1_000).toISOString(), expected: "test expectation", observed: "test observation",
          artifacts: [{ path: name, sha256: digest(data) }], observedBuilds: candidate,
          assertions: Object.fromEntries([...row.requiredObservations, ...(row.surfaceRequiredObservations?.[surface] ?? [])].map((key) => [key, true])),
          ...(surface === "staging-publish" ? { stagingPublishApprovalId: "test-approval", stagingTarget: "test/staging/scratch" } : {}),
        });
      }
    }
  }
  const freezeBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, frozenAt: new Date(verifiedAt - 3_600_000).toISOString(), expiresAt: new Date(verifiedAt + 3_600_000).toISOString(), candidate,
    collectorKeySha256: digest(publicKey.export({ type: "spki", format: "der" })), routesByJourney, profileSha256: digest(profileBytes),
    stagingTarget: "test/staging/scratch", stagingPublishApprovalId: "test-approval",
  }));
  const input = (changes = {}) => {
    const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, freezeSha256: digest(freezeBytes), candidate, records, ...changes }));
    return {
      profileBytes, freezeBytes, manifestBytes, signatureBytes: sign(null, manifestBytes, privateKey),
      trustedCollectorPublicKey: publicKey.export({ type: "spki", format: "pem" }), artifactsDirectory, now: verifiedAt,
    };
  };
  return { input, records, artifactsDirectory };
}

test("signed complete exact-candidate synthetic manifest exercises the verifier's positive path, not a product PASS", async (t) => {
  const { input, records } = await collect(t);
  assert.deepEqual(await verifyRuntimeEvidence(input()), { gate: "EXEC-GATE-001", status: "PASS", candidate, runtimeRecords: records.length });
});

test("rejects CI-only, missing, duplicate, stale, wrong-SHA and wrong-approval records even when signed", async (t) => {
  const { input, records } = await collect(t);
  const changeFirst = (change) => [{ ...records[0], ...change }, ...records.slice(1)];
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ source: "ci" }) })), /runtime proof/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ observedBuilds: {} }) })), /wrong build/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ assertions: {} }) })), /observations/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ artifacts: [{ path: "C:foreign", sha256: records[0].artifacts[0].sha256 }] }) })), /artifact path/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ runId: records[1].runId }) })), /identifier was reused/);
  await assert.rejects(verifyRuntimeEvidence({ ...input(), profileBytes: Buffer.from("{}") }), /profile digest/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: records.slice(1) })), /incomplete/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: records.filter(({ surface }) => surface !== "docker-isolated") })), /incomplete/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: records.map((row) => row.journey === "EXEC-REL-009" && row.surface === "studio-desktop" ? { ...row, assertions: { ...row.assertions, foreign_account_cannot_read_or_write: false } } : row) })), /observations/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: [...records, records[0]] })), /duplicate/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: changeFirst({ observedAt: "2026-12-04T17:30:00Z" }) })), /stale/);
  await assert.rejects(verifyRuntimeEvidence(input({ candidate: { ...candidate, cli: "f".repeat(40) } })), /SHA mismatch/);
  await assert.rejects(verifyRuntimeEvidence(input({ records: records.map((row) => ({ ...row, stagingTarget: "production" })) })), /scoped owner approval/);
});

test("rejects an altered manifest, untrusted key, altered artifact, and expired freeze", async (t) => {
  const { input, artifactsDirectory } = await collect(t);
  const good = input();
  await assert.rejects(verifyRuntimeEvidence({ ...good, manifestBytes: Buffer.from("{}") }), /signature/);
  const wrong = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  await assert.rejects(verifyRuntimeEvidence({ ...good, trustedCollectorPublicKey: wrong }), /collector key/);
  await assert.rejects(verifyRuntimeEvidence({ ...good, now: Date.parse("2026-12-05T20:00:00Z") }), /expired/);
  await writeFile(path.join(artifactsDirectory, "artifact-0.json"), "altered");
  await assert.rejects(verifyRuntimeEvidence(good), /artifact hash/);
});

test("cannot turn release or runtime qualification green editing the static registry", async () => {
  for (const id of ["EXEC-GATE-001", "RELEASE-001"]) {
    const raw = JSON.parse(await readFile(new URL("../requirements.json", import.meta.url)));
    raw.requirements.find((row) => row.id === id).status = "PASS";
    assert.throws(() => validateRegistry(raw), /cannot declare a static PASS/);
  }
});

test("RELEASE-001 directly consumes runtime evidence and cannot turn green with only the runtime matrix", async (t) => {
  const { input } = await collect(t);
  const registry = await loadRegistry(new URL("../requirements.json", import.meta.url));
  const result = await verifyReleaseReadiness(input(), registry);
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.runtime.status, "PASS");
  assert.ok(result.outstanding.includes("RELEASE-004"));
  await assert.rejects(verifyReleaseReadiness(input({ records: [] }), registry), /incomplete/);
});

test("CLI RELEASE-001 cannot exit green when runtime evidence passes but the mandatory ledger is blocked", async (t) => {
  const { input, artifactsDirectory } = await collect(t, Date.now());
  const good = input();
  const entries = [
    ["freeze.json", good.freezeBytes], ["collector.pem", good.trustedCollectorPublicKey],
    ["runtime.json", good.manifestBytes], ["runtime.sig", good.signatureBytes],
  ];
  const args = [];
  for (const [name, bytes] of entries) {
    const filename = path.join(artifactsDirectory, name);
    await writeFile(filename, bytes);
    args.push(filename);
  }
  const runner = fileURLToPath(new URL("../runners/qualification.mjs", import.meta.url));
  const run = (gate) => spawnSync(process.execPath, [runner, "verify", gate, ...args, artifactsDirectory], { encoding: "utf8" });
  const execution = run("EXEC-GATE-001");
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(JSON.parse(execution.stdout).status, "PASS");
  const release = run("RELEASE-001");
  assert.equal(release.status, 1, release.stderr);
  const result = JSON.parse(release.stdout);
  assert.equal(result.gate, "RELEASE-001");
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.runtime.status, "PASS");
  assert.ok(result.outstanding.includes("RELEASE-004"));
});
