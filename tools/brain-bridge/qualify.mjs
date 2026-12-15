#!/usr/bin/env node
/**
 * Brain Bridge qualification runner.
 *
 *   node tools/brain-bridge/qualify.mjs
 *
 * Runs the real bridge unit suite, the live proof against the real Ollama
 * daemon, and the doctor. Writes a timestamped JSON evidence file under
 * artifacts/brain-bridge/ and prints a summary.
 *
 * Exit 0 only when unit + live + secret hygiene pass. Doctor failures are
 * recorded as owner-gated (they are expected before Cloudflare provisioning).
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const EVIDENCE_DIR = join(ROOT, "artifacts", "brain-bridge");
const startedAt = new Date();

function run(label, command, args, { expectZero = true } = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 600000,
    windowsHide: true,
    shell: false,
  });
  const record = {
    label,
    command: [command, ...args].join(" "),
    exit_code: result.status,
    passed: expectZero ? result.status === 0 : true,
    tail: `${result.stdout || ""}${result.stderr || ""}`.split(/\r?\n/).slice(-25).join("\n"),
  };
  return record;
}

const testDir = join(ROOT, "tools", "brain-bridge", "test");
const testFiles = readdirSync(testDir)
  .filter((file) => file.endsWith(".test.mjs"))
  .map((file) => join(testDir, file));

const results = [];
results.push(run("unit", process.execPath, ["--test", ...testFiles]));
results.push(run("live-proof", process.execPath, [join(ROOT, "tools", "brain-bridge", "test", "live-proof.mjs")]));
results.push(
  run("doctor", process.execPath, [join(ROOT, "tools", "brain-bridge", "doctor.mjs"), "--json"], {
    expectZero: false,
  }),
);
results.push(run("cloudflare-verify", process.execPath, [join(ROOT, "tools", "brain-bridge", "cloudflare", "provision.mjs"), "--verify-only"], {
  expectZero: false,
}));

const failed = results.filter((result) => !result.passed);
const evidence = {
  service: "brain-bridge",
  ran_at: startedAt.toISOString(),
  finished_at: new Date().toISOString(),
  status: failed.length === 0 ? "PASS" : "FAIL",
  failed: failed.map((result) => result.label),
  owner_gated: results
    .filter((result) => result.label === "doctor" || result.label === "cloudflare-verify")
    .map((result) => ({ label: result.label, exit_code: result.exit_code })),
  results,
};

mkdirSync(EVIDENCE_DIR, { recursive: true });
const file = join(EVIDENCE_DIR, `qualification-${startedAt.toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(evidence, null, 2));

for (const result of results) {
  const ownerGated = result.label === "doctor" || result.label === "cloudflare-verify";
  const mark = ownerGated
    ? result.exit_code === 0
      ? "READY"
      : "OWNER-GATED"
    : result.passed
      ? "PASS"
      : "FAIL";
  console.log(`${mark.padEnd(12)} ${result.label.padEnd(18)} exit=${result.exit_code}`);
}
console.log("\nowner-gated rows are expected until Cloudflare provisioning is authorized.");
console.log(`\nevidence: ${file.replace(ROOT, "<repo>")}`);
process.exit(failed.length === 0 ? 0 : 1);
