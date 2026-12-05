import { readFile } from "node:fs/promises";
import { verifyReleaseReadiness, verifyRuntimeEvidence } from "../lib/runtime-evidence.mjs";
import { loadRegistry } from "../lib/registry.mjs";

const [verb, gate, freeze, collectorKey, manifest, signature, artifacts, ...extra] = process.argv.slice(2);
try {
  if (verb !== "verify" || !["EXEC-GATE-001", "RELEASE-001"].includes(gate) || !artifacts || extra.length) {
    throw new Error("usage: node qualification/runners/qualification.mjs verify <EXEC-GATE-001|RELEASE-001> <trusted-freeze.json> <trusted-collector.pem> <runtime.json> <runtime.sig> <artifact-dir>");
  }
  const [profileBytes, freezeBytes, trustedCollectorPublicKey, manifestBytes, signatureBytes] = await Promise.all([
    readFile(new URL("../fixtures/acceptance-scenarios.json", import.meta.url)),
    readFile(freeze), readFile(collectorKey), readFile(manifest), readFile(signature),
  ]);
  const options = { profileBytes, freezeBytes, trustedCollectorPublicKey, manifestBytes, signatureBytes, artifactsDirectory: artifacts };
  const result = gate === "RELEASE-001"
    ? await verifyReleaseReadiness(options, await loadRegistry(new URL("../requirements.json", import.meta.url)))
    : await verifyRuntimeEvidence(options);
  console.log(JSON.stringify(result));
  if (result.status !== "PASS") process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ gate: gate === "RELEASE-001" ? gate : "EXEC-GATE-001", status: "BLOCKED", reason: error.message }));
  process.exitCode = 1;
}
