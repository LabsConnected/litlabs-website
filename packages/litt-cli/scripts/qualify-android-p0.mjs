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
const tar = join(mkdtempSync(join(tmpdir(), "litt-qual-")), "dist.tgz");
sh("tar", ["czf", tar, "-C", resolve(DIST, ".."), "dist"]);
const remoteRoot = `~/litt-qualify-${SHA}`;
sh("scp", ["-q", tar, `${HOST}:~/litt-qualify-${SHA}.tgz`]);
ssh(
  `mkdir -p ${remoteRoot} && tar xzf ~/litt-qualify-${SHA}.tgz -C ${remoteRoot} && ` +
    `node -e "console.log(require('${remoteRoot}/dist/.build-meta.json').sourceSha)"`,
);
const stagedSha = ssh(`node -e "console.log(require('${remoteRoot}/dist/.build-meta.json').sourceSha)"`).trim();
record("android build provenance", stagedSha.startsWith(SHA), `staged ${stagedSha.slice(0, 8)}`);
if (!stagedSha.startsWith(SHA)) process.exit(1);

const cli = `${remoteRoot}/dist/index.js`;
const env = `LITT_LOCAL_ONLY=1 LITT_MODEL=${MODEL}${REMOTE ? ` OLLAMA_TAILSCALE_URL=${REMOTE}` : ""}`;

/** Fresh isolated workspace on the phone, with a known package.json. */
function workspace(name) {
  const dir = `${remoteRoot}/ws-${name}`;
  ssh(
    `rm -rf ${dir} && mkdir -p ${dir} && cd ${dir} && ` +
      `printf '{\\n  "name": "p0-probe-app",\\n  "version": "2.4.1",\\n  "scripts": {"build": "tsc -p tsconfig.json", "test": "vitest run", "lint": "eslint ."}\\n}\\n' > package.json && ` +
      `cp package.json package.json.before`,
  );
  return dir;
}

function runIn(dir, prompt, timeoutSec = 180) {
  const escaped = prompt.replace(/"/g, '\\"');
  const out = ssh(`cd ${dir} && ${env} timeout ${timeoutSec} node ${cli} ask "${escaped}" 2>&1; echo "EXIT:$?"`, {
    maxBuffer: 32 * 1024 * 1024,
  });
  const exit = Number(/EXIT:(\d+)\s*$/.exec(out)?.[1] ?? -1);
  return { out, exit };
}

// ─── 3. read-only inspection (the exact P0 prompt) ───────────────────
{
  const dir = workspace("read");
  const { out, exit } = runIn(dir, P0_PROMPT);
  const unchanged = ssh(`cd ${dir} && diff -q package.json package.json.before >/dev/null && echo SAME`).includes("SAME");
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
  const { exit } = runIn(dir, "create hello.txt containing hi");
  const exists = ssh(`cd ${dir} && test -s hello.txt && echo YES`).includes("YES");
  record("create: file written", exit === 0 && exists, `exit ${exit}, exists ${exists}`);
}

// ─── 5. edit ─────────────────────────────────────────────────────────
{
  const dir = workspace("edit");
  runIn(dir, "create hello.txt containing hi");
  const { exit } = runIn(dir, "append done to the end of hello.txt");
  const content = ssh(`cd ${dir} && cat hello.txt`).trim();
  record("edit: append applied", exit === 0 && /done/.test(content), `content ${JSON.stringify(content.slice(0, 40))}`);
}

// ─── 6. exec ─────────────────────────────────────────────────────────
{
  const dir = workspace("exec");
  const { out, exit } = runIn(dir, "run node --version and report the output");
  record("exec: real command output", exit === 0 && /v\d+\.\d+\.\d+/.test(out), `exit ${exit}`);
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
  const out = ssh(
    `cd ${dir} && ${env} timeout -s INT 8 node ${cli} ask "write a long TypeScript module with ten helpers" 2>&1; echo "EXIT:$?"`,
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const exit = Number(/EXIT:(\d+)\s*$/.exec(out)?.[1] ?? -1);
  record("cancellation: exits 130 on SIGINT", exit === 130, `exit ${exit}`);
}

// ─── 9. failure recovery ─────────────────────────────────────────────
{
  const dir = workspace("recover");
  const bad = runIn(dir, "read missing-file.ts and show me its contents", 180);
  const honest = bad.exit !== 0 && /NOT|not|failed/i.test(bad.out);
  const good = runIn(dir, P0_PROMPT, 180);
  record("failure recovery: honest failure then success", honest && good.exit === 0, `first ${bad.exit}, second ${good.exit}`);
}

// ─── summary ─────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed on ${HOST} @ ${stagedSha.slice(0, 8)}`);
if (failed.length > 0) {
  console.log("failed: " + failed.map((f) => f.name).join("; "));
  process.exit(1);
}
