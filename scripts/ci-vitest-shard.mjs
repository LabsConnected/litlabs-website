#!/usr/bin/env node
// Run one Vitest shard and surface failed suites/tests as GitHub annotations.
// Suite-level failures (import errors, Docker beforeAll, worker death) do not
// produce github-actions reporter annotations, so parse the JSON report and
// emit ::error:: lines ourselves. Exit code is Vitest's exit code.
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const shard = process.argv[2];
const extra = process.argv.slice(3);
const report = `vitest-report-${shard.replace("/", "-")}.json`;
const args = ["exec", "vitest", "run", `--shard=${shard}`,
  "--reporter=default", "--reporter=github-actions", "--reporter=json",
  `--outputFile.json=${report}`, ...extra];
const res = spawnSync("pnpm", args, { stdio: "inherit", shell: process.platform === "win32" });
const code = res.status ?? 1;
const clean = (s) => String(s).replace(/\s+/g, " ")
  .replace(/(PASSWORD|SECRET|TOKEN|KEY)=\S+/gi, "$1=[redacted]").slice(0, 500);
if (code !== 0) {
  if (!existsSync(report)) {
    console.log(`::error title=vitest shard ${shard}::no JSON report written; worker likely died (exit ${code})`);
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
        console.log(`::error title=vitest shard ${shard}::exit ${code} with no failed suite/test in JSON report (unhandled error or worker exit); suites=${suites.length} passed=${data.numPassedTests ?? "?"} failed=${data.numFailedTests ?? "?"} last=${clean(last)}`);
      }
    } catch (e) {
      console.log(`::error title=vitest shard ${shard}::could not parse JSON report: ${e.message}`);
    }
  }
}
process.exit(code);
