import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const sha1 = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,159}$/;
const fixedSurfaces = {
  studio: ["studio-desktop", "studio-mobile"],
  cli: ["cli-windows", "cli-android"],
  "cli-if-supported": [],
  "staging-only": ["staging-publish"],
  "docker-separate": ["docker-isolated"],
};
const runtimeSources = {
  "studio-desktop": "browser-staging",
  "studio-mobile": "browser-staging",
  "cli-windows": "installed-cli",
  "cli-android": "installed-cli",
  "staging-publish": "staging-deployment",
  "docker-isolated": "docker-runtime",
};
const empty = (v) => typeof v !== "string" || !v.trim();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const invalid = (why) => { throw new Error(why); };

async function artifactHash(root, relative) {
  if (typeof relative !== "string" || !relative || relative.includes("\\") ||
      relative.includes(":") ||
      relative.split("/").some((part) => !part || part === "." || part === "..") ||
      path.isAbsolute(relative)) invalid("invalid evidence artifact path");
  const filename = path.resolve(root, relative);
  const fromRoot = path.relative(root, filename);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
    invalid("evidence artifact escapes artifact directory");
  }
  if ((await realpath(filename)) !== filename) invalid("evidence artifact uses an alias or link");
  const stat = await lstat(filename);
  if (!stat.isFile() || stat.size === 0) invalid("evidence artifact is not a nonempty regular file");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(filename)) hash.update(bytes);
  return hash.digest("hex");
}

/**
 * The freeze and collector key are release-controlled inputs, not taken from
 * the manifest or its pull request. The manifest's detached signature attests
 * to collection; it is not a substitute for the collector's runtime checks.
 */
export async function verifyRuntimeEvidence({
  profileBytes, freezeBytes, manifestBytes, signatureBytes, trustedCollectorPublicKey, artifactsDirectory, now = Date.now(),
}) {
  const freeze = JSON.parse(freezeBytes);
  const key = createPublicKey(trustedCollectorPublicKey);
  if (key.asymmetricKeyType !== "ed25519" ||
      freeze.collectorKeySha256 !== digest(key.export({ type: "spki", format: "der" }))) {
    invalid("collector key does not match the release-owned freeze");
  }
  if (signatureBytes.length !== 64 || !verify(null, manifestBytes, key, signatureBytes)) {
    invalid("runtime collector signature is missing or invalid");
  }
  const manifest = JSON.parse(manifestBytes);
  if (freeze.schemaVersion !== 1 || manifest.schemaVersion !== 1 ||
      manifest.freezeSha256 !== digest(freezeBytes)) invalid("runtime evidence belongs to a different freeze");
  for (const component of ["studio", "terminal", "cli"]) {
    const commit = freeze.candidate?.[component];
    if (!sha1.test(commit ?? "") || manifest.candidate?.[component] !== commit) {
      invalid(`candidate SHA mismatch: ${component}`);
    }
  }
  if (!profileBytes || freeze.profileSha256 !== digest(profileBytes)) invalid("reviewed profile digest mismatch");
  const profile = JSON.parse(profileBytes).executionReliability;
  const frozenAt = Date.parse(freeze.frozenAt);
  const deadline = Date.parse(freeze.expiresAt);
  if (!Number.isFinite(frozenAt) || !Number.isFinite(deadline) ||
      frozenAt > now || deadline <= now || deadline <= frozenAt) invalid("freeze is absent, expired or not active");
  const journeyIds = Array.from({ length: 10 }, (_, index) => `EXEC-REL-${String(index + 1).padStart(3, "0")}`);
  if (!Array.isArray(profile?.checks) || profile.checks.length !== journeyIds.length ||
      journeyIds.some((id, index) => profile.checks[index]?.id !== id)) invalid("ten-journey profile missing or altered");
  if (!Array.isArray(manifest.records)) invalid("runtime evidence records missing");
  const expected = new Map();
  const keyFor = (id, surface, route) => JSON.stringify([id, surface, route]);
  for (const row of profile.checks) {
    const surfaces = new Set(row.surfaces.flatMap((surface) => fixedSurfaces[surface] ?? invalid("unknown required surface")));
    const matrix = freeze.routesByJourney?.[row.id];
    if (!matrix || typeof matrix !== "object") invalid(`missing protected route inventory: ${row.id}`);
    for (const surface of Object.keys(matrix)) {
      const optionalCli = row.surfaces.includes("cli-if-supported") && ["cli-windows", "cli-android"].includes(surface);
      if (!surfaces.has(surface) && !optionalCli) invalid(`unexpected surface in route inventory: ${row.id}`);
      if (optionalCli) surfaces.add(surface);
    }
    for (const surface of surfaces) {
      const routes = matrix[surface];
      if (!Array.isArray(routes) || !routes.length || new Set(routes).size !== routes.length ||
          !routes.every((route) => typeof route === "string" && identifier.test(route))) {
        invalid(`missing or malformed protected routes: ${row.id}/${surface}`);
      }
      for (const route of routes) expected.set(keyFor(row.id, surface, route), { row, surface });
    }
  }
  const evidenceRoot = await realpath(artifactsDirectory);
  const seen = new Set();
  const uniqueRuns = new Set();
  const uniqueArtifacts = new Set();
  for (const record of manifest.records) {
    const index = keyFor(record.journey, record.surface, record.route);
    const check = expected.get(index);
    if (!check || seen.has(index)) invalid("unexpected or duplicate runtime verdict");
    const timestamp = Date.parse(record.observedAt);
    if (!Number.isFinite(timestamp) || timestamp < frozenAt || timestamp > now) invalid("stale or future runtime record");
    if (record.source !== runtimeSources[record.surface] || record.verdict !== "PASS" ||
        record.evidenceType !== "runtime" || !identifier.test(record.runId ?? "") ||
        !identifier.test(record.fixtureId ?? "") || empty(record.expected) || empty(record.observed)) {
      invalid(`missing passing product-runtime proof: ${record.journey}/${record.surface}`);
    }
    const deviceBuilds = record.surface.startsWith("cli-") ? ["cli"] :
      record.surface === "docker-isolated" ? ["terminal"] : ["studio", "terminal"];
    if (deviceBuilds.some((component) => record.observedBuilds?.[component] !== freeze.candidate[component])) {
      invalid("runtime record observed the wrong build");
    }
    if (uniqueRuns.has(record.runId)) invalid("runtime run identifier was reused");
    uniqueRuns.add(record.runId);
    const assertions = [
      ...(check.row.requiredObservations ?? []),
      ...(check.row.surfaceRequiredObservations?.[record.surface] ?? []),
    ];
    if (!Array.isArray(assertions) || !assertions.length ||
        assertions.some((claim) => record.assertions?.[claim] !== true)) {
      invalid("required runtime observations are absent or failed");
    }
    if (record.surface === "staging-publish" &&
        (!identifier.test(freeze.stagingPublishApprovalId ?? "") ||
         record.stagingPublishApprovalId !== freeze.stagingPublishApprovalId ||
         record.stagingTarget !== freeze.stagingTarget || empty(freeze.stagingTarget))) {
      invalid("staging publish evidence is missing scoped owner approval");
    }
    if (!Array.isArray(record.artifacts) || !record.artifacts.length) invalid("runtime artifacts missing");
    for (const artifact of record.artifacts) {
      if (uniqueArtifacts.has(artifact.sha256)) invalid("runtime artifact was reused");
      uniqueArtifacts.add(artifact.sha256);
      if (!sha256.test(artifact.sha256 ?? "") || await artifactHash(evidenceRoot, artifact.path) !== artifact.sha256) {
        invalid("runtime artifact hash mismatch");
      }
    }
    seen.add(index);
  }
  if (seen.size !== expected.size) invalid(`runtime evidence coverage incomplete: ${seen.size}/${expected.size}`);
  return { gate: "EXEC-GATE-001", status: "PASS", candidate: freeze.candidate, runtimeRecords: seen.size };
}

/** Reuse the canonical ledger for the other mandatory requirements.
 * The runtime gate is always resolved in the same invocation, never from a
 * registry status, prior command output, or passing CI count.
 */
export async function verifyReleaseReadiness(options, registry) {
  const runtime = await verifyRuntimeEvidence(options);
  const freeze = JSON.parse(options.freezeBytes);
  const beginning = Date.parse(freeze.frozenAt);
  const release = registry.requirements.find(({ id }) => id === "RELEASE-001");
  if (!release?.dependencies.includes(runtime.gate)) invalid("required runtime dependency missing from release registry");
  const outstanding = registry.requirements
    .filter((row) => ![release.id, runtime.gate].includes(row.id) && ["P0", "P1"].includes(row.priority))
    .filter((row) => {
      const component = freeze.releaseRequirementBuilds?.[row.id];
      const onCandidate = ["studio", "terminal", "cli"].includes(component) &&
        row.verifiedCommitSha === freeze.candidate[component];
      const when = Date.parse(row.lastVerifiedTimestamp);
      return row.status !== "PASS" || !onCandidate || !(when >= beginning && when <= (options.now ?? Date.now()));
    })
    .map(({ id }) => id);
  return { gate: release.id, status: outstanding.length ? "BLOCKED" : "PASS", runtime, outstanding };
}
