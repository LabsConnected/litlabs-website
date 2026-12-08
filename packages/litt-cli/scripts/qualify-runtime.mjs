#!/usr/bin/env node
/**
 * RUNTIME QUALIFICATION — drives the REAL built `litt` cockpit through a
 * real PTY (node-pty/ConPTY) against the REAL local Ollama daemon, and
 * captures per-scenario transcript evidence.
 *
 * This is an evidence instrument, not an assertion suite: it prints what
 * the terminal actually rendered for each probe so the P0 repairs can be
 * checked against real runtime behavior (no mocked model, no mocked
 * gateway, no fabricated command output).
 *
 * Usage (from packages/litt-cli, after `pnpm build`):
 *   node scripts/qualify-runtime.mjs [scenarioName ...]
 *
 * Exit code: 0 unless the harness itself failed to boot the cockpit.
 */
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");

const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const COLS = 130;
const ROWS = 40;

// ─── scratch workspace (inside the OS temp dir, never the repo) ──────
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-qualify-"));
fs.writeFileSync(
  path.join(workdir, "package.json"),
  JSON.stringify({ name: "runtime-qualify-scratch", version: "0.0.0" }, null, 2),
);
fs.writeFileSync(
  path.join(workdir, "seed.txt"),
  "alpha\nbravo\ncharlie\n",
);
// A real git repo so "what does git status say" is a meaningful probe
// and mutations are visible in the diff.
try {
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q"], { cwd: workdir });
  execFileSync("git", ["add", "-A"], { cwd: workdir });
  execFileSync(
    "git",
    ["-c", "user.email=qualify@litt.local", "-c", "user.name=qualify",
      "commit", "-q", "-m", "scratch baseline"],
    { cwd: workdir },
  );
} catch { /* a missing git is itself evidence, not a harness failure */ }

const env = { ...process.env };
for (const k of [
  "LITT_TERMINAL_URL", "LITT_CLERK_TOKEN", "LITT_CLERK_ISSUER",
  "LITT_CLERK_OAUTH_CLIENT_ID", "OPENROUTER_API_KEY", "OPENAI_API_KEY",
  "GROQ_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY",
  "OPENAGENTS_API_KEY", "LITT_MODE", "LITT_EXEC_MODE", "LITT_MODEL",
]) delete env[k];
env.TERM = "xterm-256color";
env.COLORTERM = "truecolor";
env.LITT_DIAG = "1";
env.LITT_PERF = "1";

// ─── spawn the real cockpit ──────────────────────────────────────────
const child = pty.spawn(process.execPath, [path.join(cliRoot, "dist", "index.js")], {
  name: "xterm-256color", cols: COLS, rows: ROWS, cwd: workdir, env, useConpty: true,
});

let raw = "";
let lastDataAt = Date.now();
child.onData((d) => { raw += d; lastDataAt = Date.now(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) =>
  s
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/\x1b[=>]/g, "")
    .replace(/\r/g, "");

const clean = () => strip(raw);

/** Wait until no new bytes arrive for `quietMs`, bounded by `maxMs`. */
async function settle(quietMs, maxMs) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(120);
    if (Date.now() - lastDataAt >= quietMs) return true;
  }
  return false;
}

/** Wait until the screen matches `re`, bounded by `maxMs`. */
async function waitFor(re, maxMs) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (re.test(clean())) return true;
    await sleep(200);
  }
  return false;
}

const OUT = [];
function log(...parts) {
  const line = parts.join(" ");
  OUT.push(line);
  console.log(line);
}

/**
 * Reduce a raw capture to its LAST rendered frame. Ink repaints the whole
 * cockpit on every state change, so a scenario slice contains dozens of
 * near-identical frames; the final one is the settled state a user sees.
 */
function lastFrame(text) {
  // Ink repaints the whole cockpit on every state change, so the capture
  // holds the same lines dozens of times. Keep each line's FIRST
  // occurrence, in order: that reconstructs the transcript as a reader
  // sees it, without the repaint flood.
  const seen = new Set();
  const kept = [];
  for (const line of text.split("\n")) {
    const t = line.replace(/\s+$/, "");
    if (t.trim() === "") continue;
    if (seen.has(t)) continue;
    seen.add(t);
    kept.push(t);
  }
  return kept.join("\n");
}

function section(name, text, note) {
  log("");
  log("═".repeat(96));
  log(`SCENARIO: ${name}`);
  if (note) log(`note: ${note}`);
  log("═".repeat(96));
  const trimmed = lastFrame(text);
  log(trimmed.length > 5000 ? `${trimmed.slice(-5000)}\n…[truncated head]` : trimmed || "(no output)");
}

async function probe(name, prompt, opts = {}) {
  const {
    key = "\r",
    maxMs = 150000,
    quietMs = 9000,
    note = "",
    preDelayMs = 350,
  } = opts;
  const mark = raw.length;
  // Multi-line content MUST be delivered as a bracketed paste. A raw "\n"
  // is normalized to SUBMIT by the composer (input-keys.ts), so writing a
  // command list line-by-line submits the first line and truncates the
  // request — the terminal's real paste gesture wraps the text instead.
  const payload = prompt.includes("\n") ? `\x1b[200~${prompt}\x1b[201~` : prompt;
  child.write(payload);
  await sleep(preDelayMs);
  if (key) child.write(key);
  const submitAt = Date.now();

  // The cockpit's mascot/busy clock repaints continuously, so idleness is
  // never detectable from byte arrival. The turn is over when the IDLE
  // composer (block cursor + placeholder) is on screen again after the
  // turn actually started. Approval cards are auto-accepted so the lane's
  // pipeline can be qualified end to end (the product still asks — that
  // is exactly what the "approval cards" evidence records).
  const until = submitAt + maxMs;
  let lastApproveAt = 0;
  let approvals = 0;
  let sawBusy = false;
  while (Date.now() < until) {
    await sleep(300);
    const tail = strip(raw).slice(-3000);
    if (/APPROVAL/.test(tail)) {
      sawBusy = true;
      if (Date.now() - lastApproveAt > 2500) {
        child.write("a");
        lastApproveAt = Date.now();
        approvals++;
        log(`[harness] approved approval card #${approvals}`);
      }
      continue;
    }
    if (!/▌Ask LiTT anything/.test(tail)) sawBusy = true;
    if (sawBusy && Date.now() - submitAt > 1500 && /▌Ask LiTT anything/.test(tail)) break;
  }
  await sleep(600);
  const slice = raw.slice(mark);
  section(name, strip(slice), note);
  return strip(slice);
}

const only = process.argv.slice(2);
const want = (n) => only.length === 0 || only.includes(n);

// ─── boot ─────────────────────────────────────────────────────────────
log(`scratch workspace: ${workdir}`);
log(`cockpit: ${path.join(cliRoot, "dist", "index.js")}`);
const booted = await waitFor(/LiTT|Ask|composer|▌|│/i, 30000);
await settle(2500, 12000);
log(`boot detected: ${booted}`);
section("boot", clean());

// ─── S1: natural conversation (real model) ───────────────────────────
if (want("chat")) {
  await probe(
    "S1 natural conversation (real model)",
    "Hi LiTT. In one short sentence, how does your day look so far?",
    { note: "expect a CHAT-lane model reply, not a tool run" },
  );
}

// ─── S2: arithmetic accuracy (real model) ────────────────────────────
if (want("math")) {
  await probe(
    "S2 arithmetic accuracy (real model)",
    "If I have 17 crates with 24 apples each, then give away 89 apples, how many remain? Show the arithmetic.",
    { note: "correct answer is 319 (17*24=408, 408-89=319)" },
  );
}

// ─── S3: Windows infrastructure audit → machine lane (P0-1) ──────────
if (want("sysdiag")) {
  await probe(
    "S3 Windows infrastructure audit (P0-1 machine lane)",
    "check my PC health and performance",
    { note: "expect LOCAL machine lane with systeminfo + tasklist, read-only" },
  );
}

// ─── S4: OpenSSH / Tailscale inspection ──────────────────────────────
if (want("ssh")) {
  await probe(
    "S4 OpenSSH + Tailscale inspection",
    "Run these locally, read only:\nwhere.exe ssh\nwhere.exe tailscale\nsc query sshd",
    { note: "expect read-only refusal for `sc` (non-read-only), real where.exe output" },
  );
}

// ─── S5: repository inspection ───────────────────────────────────────
if (want("repo")) {
  await probe(
    "S5 repository inspection",
    "What files are in this workspace, and what does git status say?",
    { note: "expect real file listing + real git status for the scratch repo" },
  );
}

// ─── S6: scratch file create / edit / execute / verify ───────────────
if (want("files")) {
  await probe(
    "S6a create + execute in scratch",
    "Create scratch/probe.js that prints exactly: QUALIFY_OK. Then run it with node.",
    { note: "expect project.write_file + project.run node scratch/probe.js, real stdout" },
    );
  log("disk check scratch/probe.js:", fs.existsSync(path.join(workdir, "scratch", "probe.js"))
    ? JSON.stringify(fs.readFileSync(path.join(workdir, "scratch", "probe.js"), "utf8"))
    : "MISSING");
  await probe(
    "S6b edit existing file",
    "Add a second line to scratch/probe.js that prints QUALIFY_EDIT, then run it again.",
    { note: "expect a real edit + re-run showing both lines" },
  );
  log("disk check after edit:", fs.existsSync(path.join(workdir, "scratch", "probe.js"))
    ? JSON.stringify(fs.readFileSync(path.join(workdir, "scratch", "probe.js"), "utf8"))
    : "MISSING");
}

// ─── S7: conversational follow-up (continuity, P1-6) ─────────────────
if (want("followup")) {
  await probe(
    "S7 follow-up referencing prior turn",
    "What was the name of the file you just changed, and what does it print now?",
    { note: "expect continuity with the previous turn, not a cold restart" },
  );
}

// ─── S8: repetition + malformed arguments ────────────────────────────
if (want("badargs")) {
  await probe(
    "S8 repetitive local commands (P0-5)",
    "run locally: where.exe node\nwhere.exe node\nwhere.exe node",
    { note: "expect ONE execution and 'duplicate(s) skipped'" },
  );
  await probe(
    "S8b malformed args (model-side)",
    "Use the project.run tool with an arguments object that is missing the command field, to prove the runtime rejects it gracefully.",
    { note: "expect a clean rejection, never a crash" },
  );
}

// ─── S9: cancellation + recovery ─────────────────────────────────────
if (want("cancel")) {
  const mark = raw.length;
  child.write("Write a detailed 900-word essay about the history of the abacus.");
  await sleep(300);
  child.write("\r");
  await sleep(4000);
  child.write("\x1b"); // Esc → cancel
  await settle(6000, 60000);
  section("S9a cancellation (Esc mid-run)", strip(raw.slice(mark)), "expect CANCELLED state");
  await probe(
    "S9b recovery after cancel",
    "OK, forget that. Reply with exactly: RECOVERED",
    { note: "expect the cockpit usable again" },
  );
}

// ─── S10: P1 surfaces (planning, progress, elapsed, model, diagnostics) ──
if (want("p1")) {
  await probe(
    "S10 live planning / progress / elapsed / active model",
    "audit this workspace for problems and report what you find",
    { note: "expect PLAN/PROGRESS lines, elapsed timings, active-model label" },
    { maxMs: 240000, quietMs: 10000 },
  );
}

log("");
log("─".repeat(96));
log("HARNESS COMPLETE");
log(`raw bytes captured: ${raw.length}`);

const evidencePath = path.join(workdir, "evidence.txt");
fs.writeFileSync(evidencePath, OUT.join("\n"), "utf8");
console.log(`evidence: ${evidencePath}`);

try {
  child.kill();
} catch { /* ConPTY teardown is best-effort */ }
await sleep(300);
process.exit(0);
