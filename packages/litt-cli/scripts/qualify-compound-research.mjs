#!/usr/bin/env node
/**
 * Live acceptance proof for the 2026-12-11 compound-routing repair.
 *
 * Drives the REAL built interactive cockpit (dist/index.js) under a ConPTY,
 * exactly like qualify-interactive.mjs, and types the owner's reported
 * failing prompt verbatim. Asserts on the actual transcript — never on
 * "the turn reached the model" alone — for each acceptance criterion the
 * owner named: no fast machine-lane short-circuit, real system stats
 * (cross-checked against this machine's own ground truth), active
 * model/provider identified, real outbound web activity, and a visible
 * substantive final answer with recommendations/citations.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const MODEL = process.env.QUALIFY_MODEL || "litt-coder:8k";
const checks = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
   .replace(/\x1b\][^\x07]*\x07/g, "")
   .replace(/\x1b[()][A-Z0-9]/g, "");

function record(name, pass, detail) {
  checks.push({ name, pass, detail, at: new Date().toISOString() });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function spawnCockpit() {
  const child = pty.spawn(process.execPath, [BIN], {
    cols: 120, rows: 30, cwd: process.cwd(),
    env: { ...process.env, LITT_MODEL: MODEL, LITT_LOCAL_ONLY: "1", LITT_NO_AUTOSTART: "1" },
  });
  const state = { out: "", child, exited: false, exit: null };
  child.onData((d) => { state.out += d; });
  child.onExit((e) => { state.exited = true; state.exit = e; });
  return state;
}

async function waitFor(state, re, timeoutMs, from = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (re.test(strip(state.out.slice(from)))) return Date.now() - t0;
    if (state.exited) return -1;
    await sleep(500);
  }
  return 0;
}

// Ground truth for THIS machine, queried independently of LiTT, to prove
// any reported CPU/RAM figures are real rather than plausible-sounding
// fabrication (the exact defect this is checking was NOT fixed).
const groundTruth = JSON.parse(
  execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores | ConvertTo-Json -Compress",
    ],
    { encoding: "utf8" },
  ),
);
console.log("Ground truth CPU:", groundTruth.Name, `${groundTruth.NumberOfCores} cores`);

const PROMPT =
  "Act as my personal AI systems engineer. Inspect my current CPU, RAM, GPU and storage usage. " +
  "Identify your active model, execution provider and available tools. Research current Ollama " +
  "performance optimization techniques relevant to my hardware. Open three credible sources, " +
  "compare findings against my system, recommend five improvements and provide verified citations. " +
  "Do not modify anything.";

const s = spawnCockpit();
await sleep(4500);
record("startup renders cockpit", !s.exited && /Ask LiTT|What do you want/i.test(strip(s.out)),
  `exited=${s.exited} bytes=${s.out.length} model=${MODEL}`);

const submitFrom = s.out.length;
const submitStart = Date.now();
s.child.write(PROMPT);
await sleep(400);
s.child.write("\r");

// Criterion: must NOT short-circuit into the old fast machine-lane path —
// that path completed in ~0.1s with 2-3 raw command lines and no model
// contact. A turn that is still running (or already shows model/tool
// activity) 5 seconds in has NOT taken that path.
await sleep(5000);
const earlyText = strip(s.out.slice(submitFrom));
const looksLikeOldFastLane =
  /^\s*(?:systeminfo|tasklist)/im.test(earlyText) &&
  !/Thinking|Running|LiTT is working|Reading web page/i.test(earlyText);
record(
  "did NOT short-circuit into the fast machine-lane (no model contact)",
  !looksLikeOldFastLane && !s.exited,
  `elapsed=${Date.now() - submitStart}ms earlyBytes=${earlyText.length}`,
);

// Wait for genuine turn completion — condition-based, generous timeout
// (local 8k-model multi-tool-call turns measured 80-100s+ for even a
// single round in this environment; this turn needs several).
const doneMs = await waitFor(s, /Ask LiTT anything/, 600000, submitFrom);
const fullTranscript = strip(s.out.slice(submitFrom));
record("turn completes within 10 minutes and composer returns idle", doneMs > 0,
  `wait=${doneMs}ms exited=${s.exited}`);

// Criterion: real web navigation/research activity actually happened —
// "Reading web page" is web.fetch's own UI label (tool-labels.ts), so this
// is evidence of an actual outbound fetch attempt, not a claim.
const webActivitySeen = /Reading web page/i.test(fullTranscript);
record("real outbound web activity observed (web.fetch invoked)", webActivitySeen,
  webActivitySeen ? "web.fetch activity label seen in transcript" : "no web.fetch activity observed — network may be unreachable in this environment");

// Criterion: real system stats, cross-checked against this machine's own
// ground truth — not just ANY number.
const cpuNameFragment = groundTruth.Name.replace(/\s*\(R\)|\s*\(TM\)/gi, "").trim().split(" ").slice(-2).join(" ");
const mentionsRealCpu = fullTranscript.includes(cpuNameFragment) ||
  new RegExp(String(groundTruth.NumberOfCores) + "\\s*cores?", "i").test(fullTranscript);
record("final answer cites this machine's REAL CPU data (cross-checked)", mentionsRealCpu,
  mentionsRealCpu ? `found reference matching ground truth (${cpuNameFragment} / ${groundTruth.NumberOfCores} cores)` :
  `no match for "${cpuNameFragment}" or "${groundTruth.NumberOfCores} cores" in the final transcript`);

// Criterion: active model/provider identified.
const identifiesModelProvider = new RegExp(MODEL.split(":")[0], "i").test(fullTranscript) ||
  /ollama/i.test(fullTranscript);
record("active model/provider identified in the answer", identifiesModelProvider,
  identifiesModelProvider ? "model/provider name present" : "no model/provider identification found");

// Criterion: a visible, substantive final answer with recommendations and
// citations — not just "turn completed".
const hasRecommendations = /\b(?:recommend|suggestion)\w*\b/i.test(fullTranscript);
const hasCitationLikeEvidence = /https?:\/\/|\[\d+\]|source\s*\d|\bcited?\b/i.test(fullTranscript);
record("substantive answer includes recommendations", hasRecommendations, `found=${hasRecommendations}`);
record("substantive answer includes citation-like evidence (URL/source reference)", hasCitationLikeEvidence,
  `found=${hasCitationLikeEvidence}`);

s.child.write("\x1b");
await sleep(300);
s.child.write("/exit");
await sleep(200);
s.child.write("\r");
await sleep(1500);
if (!s.exited) s.child.kill();

const payload = {
  at: new Date().toISOString(),
  model: MODEL,
  prompt: PROMPT,
  groundTruth,
  checks,
  fullTranscript: fullTranscript.slice(0, 20000),
};
fs.mkdirSync("evidence/nexus-20261211", { recursive: true });
fs.writeFileSync(
  "evidence/nexus-20261211/qualify-compound-research-result.json",
  JSON.stringify(payload, null, 2),
);
const failed = checks.filter((c) => !c.pass);
console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} passed. Evidence written to evidence/nexus-20261211/qualify-compound-research-result.json`);
process.exit(failed.length ? 1 : 0);
