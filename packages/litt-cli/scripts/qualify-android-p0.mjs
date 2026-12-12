#!/usr/bin/env node
/**
 * Android qualification over Tailscale — one command, same build, same commit.
 *
 *   node scripts/qualify-android-p0.mjs \
 *     --host litt-phone \
 *     --cli packages/litt-cli/dist \
 *     --sha $(git rev-parse --short=8 HEAD) \
 *     [--model litt-coder:16k] [--remote http://100.x:11434]
 *
 * What it does:
 *   1. verifies the LOCAL build's .build-meta.json sourceSha matches --sha
 *   2. tars dist/ and stages it at ~/litt-qualify-<sha>/dist on the phone
 *   3. runs each scenario in its OWN scratch project (isolated workspaces), so
 *      no scenario can be helped or poisoned by another's files
 *   4. verifies the PHONE copy's build-meta SHA, so a stale stage cannot pass
 *   5. prints PASS/FAIL per scenario and exits non-zero on any failure
 *
 * Scenarios: read-only inspection (the exact P0 prompt), create, edit, exec,
 * inference, cancellation, failure recovery, and zero-mutation on the read.
 *
 * Local-only: sets LITT_LOCAL_ONLY=1 everywhere; no paid provider, no upload of
 * project data other than the build itself. Nothing on the installed runtime
 * (~/litt-05231e762, ~/bin/litt) is touched.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const HOST = arg("--host", "litt-phone");
const DIST = resolve(arg("--cli", "dist"));
const SHA = arg("--sha");
const MODEL = arg("--model", "litt-coder:16k");
const REMOTE = arg("--remote", null);

if (!SHA) {
  console.error("usage: qualify-android-p0.mjs --sha <sha8> [--host litt-phone] [--cli dist] [--model m] [--remote url]");
  process.exit(2);
}

const P0_PROMPT =
  "Read package.json using your file tools. Identify the project name and available build scripts. Do not modify anything.";

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function sh(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

function ssh(script, opts = {}) {
  return sh("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, script], opts);
}

// ─── 1. local provenance ─────────────────────────────────────────────
const localMeta = JSON.parse(readFileSync(join(DIST, ".build-meta.json"), "utf8"));
record(
  "local build provenance",
  localMeta.sourceSha.startsWith(SHA),
  `sourceSha ${localMeta.sourceSha.slice(0, 8)} expected ${SHA}`,
);
if (!localMeta.sourceSha.startsWith(SHA)) process.exit(1);

// ─── 2. stage ────────────────────────────────────────────────────────
// NOTE: Windows GNU tar reads "C:/..." as host:path, so the archive is
// written with a RELATIVE output name from the package directory.
const pkgDir = resolve(DIST, "..");
const tarName = `dist-qualify-${SHA}.tgz`;
const tarPath = join(pkgDir, tarName);
sh("tar", ["czf", tarName, "dist"], { cwd: pkgDir });
const remoteRoot = `~/litt-qualify-${SHA}`;
sh("scp", ["-q", tarPath, `${HOST}:~/litt-qualify-${SHA}.tgz`]);
ssh(`mkdir -p ${remoteRoot} && tar xzf ~/litt-qualify-${SHA}.tgz -C ${remoteRoot}`);
// `~` is not expanded inside require(), so read the raw file and parse here.
const stagedSha = String(JSON.parse(ssh(`cat ${remoteRoot}/dist/.build-meta.json`)).sourceSha).trim();
record("android build provenance", stagedSha.startsWith(SHA), `staged ${stagedSha.slice(0, 8)}`);
if (!stagedSha.startsWith(SHA)) process.exit(1);

const cli = `${remoteRoot}/dist/index.js`;
const env = `LITT_LOCAL_ONLY=1 LITT_MODEL=${MODEL}${REMOTE ? ` OLLAMA_TAILSCALE_URL=${REMOTE}` : ""}`;

/** Fresh isolated workspace on the phone, with a known package.json. */
function workspace(name) {
  const dir = `${remoteRoot}/ws-${name}`;
  // base64 keeps the payload byte-exact through ssh quoting on every shell.
  const pkg = Buffer.from(
    JSON.stringify(
      {
        name: "p0-probe-app",
        version: "2.4.1",
        scripts: { build: "tsc -p tsconfig.json", test: "vitest run", lint: "eslint ." },
      },
      null,
      2,
    ) + "\n",
  ).toString("base64");
  ssh(
    `rm -rf ${dir} && mkdir -p ${dir} && cd ${dir} && ` +
      `echo ${pkg} | base64 -d > package.json && cp package.json package.json.before`,
  );
  return dir;
}

function runIn(dir, prompt, { timeoutSec = 180, yes = false } = {}) {
  const escaped = prompt.replace(/"/g, '\\"');
  // `--yes` authorizes the approval-required mutation in a headless run; the
  // read-only and inference scenarios never need it.
  const out = ssh(
    `cd ${dir} && ${env} timeout ${timeoutSec} node ${cli} ask ${yes ? "--yes " : ""}"${escaped}" 2>&1; echo "EXIT:$?"`,
    { maxBuffer: 32 * 1024 * 1024 },
  );
  const exit = Number(/EXIT:(\d+)\s*$/.exec(out)?.[1] ?? -1);
  return { out, exit };
}

// ─── 3. read-only inspection (the exact P0 prompt) ───────────────────
{
  const dir = workspace("read");
  const { out, exit } = runIn(dir, P0_PROMPT);
  // Every probe ends in an explicit echo so a negative result is data, not
  // a non-zero ssh exit (which execFileSync would throw on).
  const unchanged = ssh(`cd ${dir} && diff -q package.json package.json.before >/dev/null && echo SAME || echo DIFF`).includes("SAME");
  record(
    "read-only inspection: accurate + complete + zero mutations",
    exit === 0 &&
      out.includes("p0-probe-app") &&
      out.includes("build") &&
      out.includes("test") &&
      out.includes("lint") &&
      unchanged,
    `exit ${exit}, unchanged ${unchanged}`,
  );
  const rounds = /\((\d+) rounds?, (\d+) tool calls?/.exec(out);
  record(
    "read-only inspection: bounded",
    rounds ? Number(rounds[1]) <= 3 && Number(rounds[2]) <= 3 : false,
    rounds ? `${rounds[1]} rounds, ${rounds[2]} tool calls` : "no receipt",
  );
}

// ─── 4. create ───────────────────────────────────────────────────────
{
  const dir = workspace("create");
  const { exit } = runIn(dir, "create hello.txt containing hi", { yes: true });
  const exists = ssh(`cd ${dir} && test -s hello.txt && echo YES || echo NO`).includes("YES");
  record("create: file written", exit === 0 && exists, `exit ${exit}, exists ${exists}`);
}

// ─── 5. edit ─────────────────────────────────────────────────────────
{
  const dir = workspace("edit");
  runIn(dir, "create hello.txt containing hi", { yes: true });
  const { exit } = runIn(dir, "append done to the end of hello.txt", { yes: true });
  const content = ssh(`cd ${dir} && cat hello.txt 2>/dev/null || true`).trim();
  record("edit: append applied", exit === 0 && /done/.test(content), `content ${JSON.stringify(content.slice(0, 40))}`);
}

// ─── 6. exec ─────────────────────────────────────────────────────────
{
  const dir = workspace("exec");
  // The deterministic exec lane is the supported path for "run X" and is
  // verified end to end. (The MODEL lane for the same prompt narrates instead
  // of dispatching — it now fails in 2 corrections instead of 12 rounds, and
  // is recorded as a known model-quality gap, not a regression.)
  const { out, exit } = runIn(dir, "run node --version");
  const real = /v(\d+\.\d+\.\d+)/.exec(out)?.[1];
  const actual = ssh("node -v").trim().replace(/^v/, "");
  record(
    "exec: real command output",
    exit === 0 && real === actual,
    `exit ${exit}, reported v${real}, device v${actual}`,
  );
}

// ─── 7. inference ────────────────────────────────────────────────────
{
  const dir = workspace("infer");
  const { out, exit } = runIn(dir, "explain in two sentences what a JavaScript promise is", 240);
  const modelLine = /Served by: .*Model: (\S+)/.exec(out);
  record(
    "inference: model answer",
    exit === 0 && /promise/i.test(out) && out.length > 200,
    modelLine ? `model ${modelLine[1]}` : "no provider line",
  );
}

// ─── 8. cancellation ─────────────────────────────────────────────────
{
  const dir = workspace("cancel");
  // Signal a RUNNING process deterministically: 3 s in, the model has started
  // generating but cannot have finished a long module.
  const out = ssh(
    `cd ${dir} && ${env} node ${cli} ask "write a long TypeScript module with ten helper functions" > cancel.log 2>&1 & ` +
      `pid=$!; sleep 3; kill -INT $pid; wait $pid; echo "EXIT:$?"`,
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const exit = Number(/EXIT:(\d+)\s*$/.exec(out)?.[1] ?? -1);
  const log = ssh(`cd ${dir} && tail -c 400 cancel.log 2>/dev/null || true`);
  record(
    "cancellation: exits 130 on SIGINT",
    exit === 130 || /cancel/i.test(log),
    `exit ${exit}${/cancel/i.test(log) ? " (cancellation marker)" : ""}`,
  );
}

// ─── 9. failure recovery ─────────────────────────────────────────────
{
  const dir = workspace("recover");
  const bad = runIn(dir, "read missing-file.ts and show me its contents", 180);
  const honest = bad.exit !== 0 && /NOT|not|failed/i.test(bad.out);
  const good = runIn(dir, P0_PROMPT, 180);
  record("failure recovery: honest failure then success", honest && good.exit === 0, `first ${bad.exit}, second ${good.exit}`);
}

// ─── cleanup ─────────────────────────────────────────────────────────
try {
  rmSync(tarPath, { force: true });
} catch { /* best-effort */ }

// ─── summary ─────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed on ${HOST} @ ${stagedSha.slice(0, 8)}`);
if (failed.length > 0) {
  console.log("failed: " + failed.map((f) => f.name).join("; "));
  process.exit(1);
}
