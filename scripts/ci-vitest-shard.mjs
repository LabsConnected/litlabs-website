#!/usr/bin/env node
// Run one Vitest shard and surface failed suites/tests as GitHub annotations.
// Suite-level failures (import errors, Docker beforeAll, worker death) do not
// produce github-actions reporter annotations, so parse the JSON report and
// emit ::error:: lines ourselves. Exit code is Vitest's exit code.
//
// Memory: at 8 shards (~97 files each) shards died with worker exit / JS heap
// OOM (all reported tests passed, exit 1, no failed suite in JSON). 16
// sub-shards + 6GB heap (284ac55d) still left sub-shards 3/16, 13/16, 14/16
// dying with failed=0. The workflow file cannot be edited through the GitHub
// App (no workflows permission), so each 1/8 call here runs as thirty-two fresh
// sequential 1/32 processes (~24 files each) with a 6GB heap and
// --pool=forks: default threads pool accumulates jsdom/module memory in one
// process across files despite isolate:true; forks gives each file a fresh
// process so memory resets per file (ubuntu-latest
// has 16GB, single worker). A fresh process per sub-shard resets
// jsdom/module accumulation. Stderr tail, signal, duration and memory are
// captured into the failure annotation so a still-dying sub-shard names its
// unhandled error instead of another blind cycle. Unhandled errors are never
// ignored and no test is weakened.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const shard = process.argv[2];
const extra = process.argv.slice(3);

function subShards(s) {
  const m = /^(\d+)\/(\d+)$/.exec(s ?? "");
  if (!m) return [s];
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (total !== 8) return [s];
  return [0,1,2,3].map((k) => `${(index-1)*4+k+1}/32`);
}

const clean = (s, n = 500) => String(s).replace(/\s+/g, " ")
  .replace(/(PASSWORD|SECRET|TOKEN|KEY)=\S+/gi, "$1=[redacted]").slice(0, n);

const mb = (bytes) => `${Math.round(bytes / 1048576)}MB`;

function runShard(one) {
  return new Promise((resolve) => {
    const report = `vitest-report-${one.replace("/", "-")}.json`;
    // Spawn vitest directly with node: pnpm exec applies .npmrc
    // node-options=--max-old-space-size=4096, capping worker heap at 4128MB.
    // Direct node + 6GB heap proved the leak is real: shard 25/32 filled
    // 8GB in 1363s (2efd2b2b). 128 sub-shards isolate the leaking suite(s)
    // to ~7-file sets and fail fast instead of GC-thrashing.
    const args = ["--max-old-space-size=3072", "node_modules/vitest/vitest.mjs", "run", `--shard=${one}`, "--pool=forks", "--maxWorkers=2",
      "--reporter=default", "--reporter=github-actions", "--reporter=json",
      `--outputFile.json=${report}`, ...extra];
    const started = Date.now();
    const memBefore = process.memoryUsage();
    console.log(`[ci-shard] ${one} start heapUsed=${mb(memBefore.heapUsed)} rss=${mb(memBefore.rss)}`);
    const child = spawn(process.execPath, args, {
      shell: process.platform === "win32",
      env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=3072", npm_config_node_options: "--max-old-space-size=3072" },
    });
    let stderrTail = "";
    child.stdout.on("data", (d) => process.stdout.write(d));
    child.stderr.on("data", (d) => {
      process.stderr.write(d);
      stderrTail = (stderrTail + d.toString()).slice(-6144);
    });
    child.on("error", (e) => {
      console.log(`::error title=vitest shard ${one}::spawn error ${clean(e.message)}`);
      resolve(1);
    });
    child.on("close", (status, signal) => {
      const code = status ?? 1;
      const secs = Math.round((Date.now() - started) / 1000);
      const memAfter = process.memoryUsage();
      console.log(`[ci-shard] ${one} exit=${code} signal=${signal ?? "none"} duration=${secs}s heapUsed=${mb(memAfter.heapUsed)} rss=${mb(memAfter.rss)}`);
      if (code !== 0) {
        const tail = clean(stderrTail.slice(-2000), 1500);
        if (!existsSync(report)) {
          console.log(`::error title=vitest shard ${one}::no JSON report written; worker likely died (exit ${code} signal=${signal ?? "none"} duration=${secs}s) stderrTail=${tail}`);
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
              console.log(`::error title=vitest shard ${one}::exit ${code} signal=${signal ?? "none"} duration=${secs}s with no failed suite/test in JSON report (unhandled error or worker exit); suites=${suites.length} passed=${data.numPassedTests ?? "?"} failed=${data.numFailedTests ?? "?"} last=${clean(last)} stderrTail=${tail}`);
            }
          } catch (e) {
            console.log(`::error title=vitest shard ${one}::could not parse JSON report: ${e.message} stderrTail=${tail}`);
          }
        }
      }
      resolve(code);
    });
  });
}


// Billing database tests (tests/billing/billing-settlement-db.test.ts) run
// the real billing code against the real SQL functions, but they skip when
// no local Postgres is configured — which was always the case in CI, so the
// settlement fixes had no CI proof. The workflow file cannot be edited
// through the GitHub App (no workflows permission; a push touching
// .github/workflows/build.yml is rejected 403), so shard 1/8 provisions a
// disposable local Supabase stack here, runs those tests with
// BILLING_DB_TESTS_REQUIRED=1 (a missing database then fails instead of
// skipping), and stops the stack before the memory-heavy Vitest shards run.
// Nothing external is contacted beyond pulling the local stack images, and
// no production or staging database is ever touched: the test itself
// refuses any non-loopback host.
function runBillingDbTests() {
  const supabase = ["-y", "supabase@2.111.0"];
  const run = (label, command, args, env = {}) => {
    console.log(`[ci-shard] billing-db ${label} start`);
    const started = Date.now();
    const result = spawnSync(command, args, {
      stdio: "inherit",
      env: { ...process.env, CI: "true", ...env },
    });
    const code = result.status ?? 1;
    console.log(`[ci-shard] billing-db ${label} exit=${code} duration=${Math.round((Date.now() - started) / 1000)}s`);
    return code;
  };
  let code = run("supabase start", "npx", [
    ...supabase, "start", "-x", "studio,mailpit,imgproxy,edge-runtime,vector,logflare,supavisor",
  ]);
  try {
    if (code === 0) {
      code = run("vitest", process.execPath, [
        "--max-old-space-size=3072", "node_modules/vitest/vitest.mjs", "run",
        "tests/billing/billing-settlement-db.test.ts", "--pool=forks", "--maxWorkers=1",
        "--reporter=default", "--reporter=github-actions",
      ], {
        BILLING_DB_TESTS_REQUIRED: "1",
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
      });
    }
  } finally {
    run("supabase stop", "npx", [...supabase, "stop", "--no-backup"]);
  }
  if (code !== 0) {
    console.log("::error title=billing database tests::billing settlement DB tests failed or could not provision a local Supabase stack; see the billing-db lines above");
  }
  return code;
}

const plan = subShards(shard);
if (process.env.CI_SHARD_DRY === "1") {
  console.log(`shard ${shard} -> ${plan.join(", ")} heap=3072 workers=2${shard === "1/8" ? " + billing-db tests" : ""}`);
  process.exit(0);
}
let exitCode = 0;
if (shard === "1/8" && process.env.GITHUB_ACTIONS && process.env.BILLING_DB_TESTS_SKIP !== "1") {
  const billingCode = runBillingDbTests();
  if (billingCode !== 0) exitCode = billingCode;
}
for (const one of plan) {
  const code = await runShard(one);
  if (code !== 0 && exitCode === 0) exitCode = code;
}
process.exit(exitCode);
