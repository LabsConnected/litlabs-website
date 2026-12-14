#!/usr/bin/env node
// Run one Vitest shard and surface failed suites/tests as GitHub annotations.
// Suite-level failures (import errors, Docker beforeAll, worker death) do not
// produce github-actions reporter annotations, so parse the JSON report and
// emit ::error:: lines ourselves. Exit code is Vitest's exit code.
//
// Memory: at 8 shards (~97 files each) shards 2/8 and 7/8 died with worker
// exit / JS heap OOM on ebdc50f52 (all reported tests passed, exit 1, no
// failed suite in JSON). The workflow file cannot be edited through the
// GitHub App (no workflows permission), so each 1/8 call here runs as two
// fresh sequential 1/16 processes (~49 files each) with a 6GB heap
// (ubuntu-latest has 16GB, single worker). A fresh process per sub-shard
// resets jsdom/module accumulation, which is the leak being worked around.
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const shard = process.argv[2];
const extra = process.argv.slice(3);

function subShards(s) {
  const m = /^(\d+)\/(\d+)$/.exec(s ?? "");
  if (!m) return [s];
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (total !== 8) return [s];
  return [`${index}/16`, `${index + 8}/16`];
}

const clean = (s) => String(s).replace(/\s+/g, " ")
  .replace(/(PASSWORD|SECRET|TOKEN|KEY)=\S+/gi, "$1=[redacted]").slice(0, 500);

function runShard(one) {
  const report = `vitest-report-${one.replace("/", "-")}.json`;
  const args = ["exec", "vitest", "run", `--shard=${one}`,
    "--reporter=default", "--reporter=github-actions", "--reporter=json",
    `--outputFile.json=${report}`, ...extra];
  const res = spawnSync("pnpm", args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=6144" },
  });
  const code = res.status ?? 1;
  if (code !== 0) {
    if (!existsSync(report)) {
      console.log(`::error title=vitest shard ${one}::no JSON report written; worker likely died (exit ${code})`);
    } else {
      try {
        const data = JSON.parse(readFileSync(report, "utf8"));
        let shown = 0;
        for (const suite of data.testResults ?? []) {
          const failed = (suite.assertionResults ?? []).filter((a) => a.status === "failed");
          if (suite.status === "failed" && failed.length === 0) {
            const msg = clean(suite.message ?? "suite failed");
            console.log(`::error title=vitest suite failed::${suite.name} :: ${msg}`);
            shown++;
          }
          for (const a of failed) {
            const msg = clean((a.failureMessages ?? []).join(" "));
            console.log(`::error title=vitest test failed::${suite.name} > ${a.fullName} :: ${msg}`);
            shown++;
          }
        }
        if (shown === 0) {
          const suites = data.testResults ?? [];
          const last = suites.slice(-3).map((x) => x.name).join(" | ");
          console.log(`::error title=vitest shard ${one}::exit ${code} with no failed suite/test in JSON report (unhandled error or worker exit); suites=${suites.length} passed=${data.numPassedTests ?? "?"} failed=${data.numFailedTests ?? "?"} last=${clean(last)}`);
        }
      } catch (e) {
        console.log(`::error title=vitest shard ${one}::could not parse JSON report: ${e.message}`);
      }
    }
  }
  return code;
}

const plan = subShards(shard);
if (process.env.CI_SHARD_DRY === "1") {
  console.log(`shard ${shard} -> ${plan.join(", ")} heap=6144`);
  process.exit(0);
}
let exitCode = 0;
for (const one of plan) {
  const code = runShard(one);
  if (code !== 0 && exitCode === 0) exitCode = code;
}
process.exit(exitCode);
