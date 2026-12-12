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

/**
 * Wait for a genuine turn completion, not the composer's idle placeholder
 * alone — it is rendered on EVERY frame once the input is empty, including
 * the single frame immediately after Enter clears the composer and BEFORE
 * the busy state ("LiTT is working…") renders (measured live 2026-12-11:
 * a naive wait on the placeholder matched at wait=1ms). Requires the idle
 * placeholder AND a completed-turn footer ("→ N actions this turn", N>=1,
 * with a real duration) to co-occur in the SAME recent screen — that
 * combination cannot exist before the first action has actually run.
 * Only strips the last `windowChars` of the raw buffer each poll, not the
 * whole (potentially multi-MB) accumulated history, since this is a
 * full-screen-redraw TUI: the current state is always in the tail.
 */
async function waitForTurnComplete(state, timeoutMs, windowChars = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const recent = strip(state.out.slice(-windowChars));
    const idle = /Ask LiTT anything/i.test(recent);
    const busy = /LiTT is working|◆\s*Running/i.test(recent);
    const hasCompletedFooter = /→\s*[1-9]\d*\s+actions?\s+this\s+turn/i.test(recent);
    if (idle && !busy && hasCompletedFooter) return Date.now() - t0;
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
// "Device Lane" is BOTH lanes' tell: machine-lane.ts's matchMachineLane
// AND cross-device-lane.ts's matchDevicePlan render through the same
// activity-feed convention. A genuine short-circuit shows it within
// ~1s alongside a sub-second duration; real agent-loop activity
// ("Thinking"/"Running"/tool activity) ruled it out even if "Device
// Lane" text briefly flashes as part of UI chrome.
const looksLikeFastLane =
  /Device\s+Lane/i.test(earlyText) &&
  !/Thinking|Running|LiTT is working|Reading web page/i.test(earlyText);
record(
  "did NOT short-circuit into a fast device/machine lane (no model contact)",
  !looksLikeFastLane && !s.exited,
  `elapsed=${Date.now() - submitStart}ms earlyBytes=${earlyText.length}`,
);

const busyMs = await waitFor(s, /Thinking|Running|LiTT is working/i, 15000, submitFrom);
// Measured 2026-12-11: a single model round-trip on this local 8k model
// already takes 80-100s; this compound request needs several rounds
// (project evidence, system.resources, possibly web.fetch, final
// synthesis) — budget 20 minutes, but stop as soon as it's genuinely done.
const doneMs = busyMs > 0 ? await waitForTurnComplete(s, 1200000) : 0;
const fullTranscript = strip(s.out.slice(submitFrom));
record("turn starts real work (busy indicator observed)", busyMs > 0, `busyWait=${busyMs}ms`);
record("turn completes within 20 minutes with a genuine completion marker", doneMs > 0,
  `wait=${doneMs}ms exited=${s.exited}`);

// Always persist the COMPLETE raw session (not a slice) regardless of
// outcome — multi-MB with a redrawing TUI, so this goes straight to disk,
// never into a JSON string field or script stdout.
fs.mkdirSync("evidence/nexus-20261211", { recursive: true });
fs.writeFileSync("evidence/nexus-20261211/qualify-compound-research-raw.txt", strip(s.out));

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

// Diagnostic (not pass/fail): did the REAL system.resources tool actually
// run, evidenced by its real CIM field names (NumberOfCores,
// TotalVisibleMemorySize, AdapterRAM — defined in windows-tools.ts), as
// opposed to the model producing plausible-looking but invented JSON with
// different field names and wrong values. Distinguishes "tool never
// called" from "tool called, model fabricated on top of real evidence".
const realToolFieldsSeen = /NumberOfCores|TotalVisibleMemorySize|AdapterRAM/.test(fullTranscript);
record("system.resources' REAL field names appear anywhere in the turn", realToolFieldsSeen,
  realToolFieldsSeen
    ? "real tool evidence was present in the transcript at some point"
    : "the real tool's field names never appeared — if hardware figures are present, they were NOT sourced from the real tool result");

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
  fullTranscriptLength: fullTranscript.length,
  rawTranscriptFile: "evidence/nexus-20261211/qualify-compound-research-raw.txt",
};
fs.writeFileSync(
  "evidence/nexus-20261211/qualify-compound-research-result.json",
  JSON.stringify(payload, null, 2),
);
// Overwrite the raw file once more with the FINAL buffer (post-exit
// sequence), superseding the mid-run snapshot written right after
// waitForTurnComplete returned.
fs.writeFileSync("evidence/nexus-20261211/qualify-compound-research-raw.txt", strip(s.out));
const failed = checks.filter((c) => !c.pass);
console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} passed. Evidence written to evidence/nexus-20261211/qualify-compound-research-result.json`);
process.exit(failed.length ? 1 : 0);
