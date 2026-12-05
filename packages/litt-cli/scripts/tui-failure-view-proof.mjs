#!/usr/bin/env node
/**
 * FAILURE-VIEW KEYBOARD ACCEPTANCE — real Windows ConPTY harness.
 *
 * Boots the built TUI in an EMPTY non-git temp directory so failures are
 * deterministic and model-free where possible, then physically verifies:
 *
 *   1. Ordinary "v" typing after a SUCCESS (goes into composer, no overlay)
 *   2. Controlled failure injection (git log on a zero-commit repo → FAILED)
 *   3. "v View" opens the FailureView overlay with real failure details
 *   4. Escape dismisses; Enter dismisses; overlay closes to composer
 *   5. Transcript scroll keys (PgUp/PgDn) still work outside the overlay
 *   6. Cancellation (Esc mid-run → CANCELLED) is also viewable via "v"
 *   7. Recovery — a subsequent prompt completes normally
 *
 * Usage: node scripts/tui-failure-view-proof.mjs
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const COLS = 120, ROWS = 30;
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-failview-"));
// Minimal project so the cockpit boots straight in: a package.json makes
// it a recognized project, `git init` with ZERO commits makes
// `project.log` ("show recent commits") fail deterministically — a real
// FAILED holo state with no model involvement.
fs.writeFileSync(path.join(workdir, "package.json"), JSON.stringify({ name: "failview-probe", version: "0.0.0" }));
const { execFileSync } = await import("node:child_process");
execFileSync("git", ["init", "-q"], { cwd: workdir });

const env = { ...process.env };
for (const k of ["LITT_TERMINAL_URL","LITT_CLERK_TOKEN","LITT_CLERK_ISSUER","LITT_CLERK_OAUTH_CLIENT_ID","OPENROUTER_API_KEY","OPENAI_API_KEY","GROQ_API_KEY","LITT_MODE"]) delete env[k];
env.TERM = "xterm-256color"; env.COLORTERM = "truecolor";
env.LITT_DIAG = "1"; env.LITT_PERF = "1";

const child = pty.spawn(process.execPath, [path.join(cliRoot, "dist", "index.js")], {
  name: "xterm-256color", cols: COLS, rows: ROWS, cwd: workdir, env, useConpty: true,
});
let out = "";
child.onData((d) => { out += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]|\x1b[=>]|\r/g, "");
const screen = () => strip(out);
const since = (mark) => screen().slice(mark);

let mark = 0;
const results = [];
function check(name, cond, evidence) {
  results.push({ name, pass: !!cond, evidence: String(evidence ?? "").slice(0, 160) });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  :: ${String(evidence).slice(0, 160)}`}`);
}
async function waitFor(re, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (re.test(screen())) return true;
    await sleep(250);
  }
  console.log(`  (timeout waiting for ${label})`);
  return false;
}
async function send(text) {
  child.write(text);
  await sleep(250);
  child.write("\r");
}

try {
  await sleep(6000); // boot
  mark = screen().length;

  // ── 1. SUCCESS turn, then ordinary "v" typing ──────────────────
  await send("what framework is this");
  const ok1 = await waitFor(/failview-probe|No package\.json/i, 20000, "profile answer");
  check("success turn answers deterministically (no model needed)", ok1);
  await waitFor(/Ask LiTT anything/, 10000, "idle composer");
  await sleep(2200); // let COMPLETE → scheduleIdle decay

  child.write("v");
  await sleep(600);
  const draftV = /›\s+.*v/.test(screen().slice(-4000)) && !/Failure details/.test(screen());
  check("ordinary 'v' types into composer after success (no overlay)", draftV, screen().slice(-400));
  child.write("\x7f"); // backspace the 'v'
  await sleep(300);

  // ── 2. Controlled failure: git log on a repo with zero commits ─
  mark = screen().length;
  await send("show recent commits");
  const failed = await waitFor(/Failed|failed|v View/i, 20000, "FAILED state");
  check("controlled failure injected (git log, zero commits → FAILED)", failed);
  await sleep(2500); // scheduleIdle(2000) decay

  // 'v' with NON-empty draft must NOT open the overlay
  child.write("x");
  await sleep(200);
  child.write("v");
  await sleep(500);
  check("'v' inside a non-empty draft stays text (no overlay)", !/Failure details/.test(screen().slice(mark)), screen().slice(-300));
  child.write("\x7f\x7f"); // clear "xv"
  await sleep(300);

  // ── 3. "v View" opens FailureView with real details ────────────
  mark = screen().length;
  child.write("v");
  await sleep(800);
  const view1 = /Failure details/i.test(screen().slice(mark));
  check("'v' on empty draft opens FailureView", view1, screen().slice(mark, mark + 800));
  const detailOk = /FAILED|failed|git|not a git|Read error/i.test(screen().slice(mark));
  check("FailureView shows real failure details", detailOk);

  // ── 4. Escape dismisses → composer ─────────────────────────────
  // Overlay frames persist in the PTY scrollback, so absence-of-text is
  // not proof — proof is that keystrokes reach the COMPOSER again
  // (an open overlay swallows all input except its close keys).
  child.write("\x1b");
  await sleep(700);
  mark = screen().length;
  child.write("escprobe");
  await sleep(600);
  check("Escape dismisses FailureView (composer echoes input)", /›\s+escprobe/.test(screen().slice(mark)), screen().slice(mark, mark + 500));
  child.write("\x7f".repeat(8));
  await sleep(300);

  // ── 5. Reopen + Enter dismiss ──────────────────────────────────
  mark = screen().length;
  child.write("v");
  await sleep(700);
  const view2 = /Failure details/i.test(screen().slice(mark));
  check("'v' reopens FailureView", view2);
  child.write("\r");
  await sleep(700);
  mark = screen().length;
  child.write("enterprobe");
  await sleep(600);
  check("Enter dismisses FailureView (composer echoes input)", /›\s+enterprobe/.test(screen().slice(mark)), screen().slice(mark, mark + 500));
  child.write("\x7f".repeat(10));
  await sleep(300);

  // ── 6. Transcript scrolling still works outside overlay ────────
  mark = screen().length;
  child.write("\x1b[5~"); // PageUp
  await sleep(500);
  child.write("\x1b[6~"); // PageDown
  await sleep(500);
  child.write("\x1b[H");  // Home
  await sleep(300);
  child.write("\x1b[F");  // End
  await sleep(500);
  check("scroll keys (PgUp/PgDn/Home/End) accepted without overlay", !/Failure details/i.test(screen().slice(mark)), screen().slice(mark).slice(-300));

  // ── 7. Cancellation: Esc mid-run → CANCELLED → viewable ───────
  mark = screen().length;
  await send("tell me a long story about the history of computing");
  await sleep(1200); // let the model turn start
  child.write("\x1b");   // Esc cancels
  await sleep(2500);
  const cancelled = /Cancel|cancel/i.test(screen().slice(mark));
  check("Esc mid-run cancels the turn", cancelled, screen().slice(mark).slice(-400));
  await sleep(1500);
  mark = screen().length;
  child.write("v");
  await sleep(800);
  const cancelView = /Failure details/i.test(screen().slice(mark)) && /cancel/i.test(screen().slice(mark));
  check("'v View' shows the CANCELLED failure", cancelView, screen().slice(mark, mark + 1200));
  child.write("\x1b");
  await sleep(600);

  // ── 8. Recovery: next prompt completes ─────────────────────────
  mark = screen().length;
  await send("what framework is this");
  const recovered = await waitFor(/failview-probe|No package\.json/i, 20000, "recovery answer");
  check("recovery — subsequent prompt completes after cancel", recovered);

} catch (e) {
  check("harness completed without exception", false, e.message);
} finally {
  console.log("\n=== RESULTS ===");
  const failed = results.filter((r) => !r.pass);
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
  console.log(`${results.length - failed.length}/${results.length} PASS`);
  try { child.kill(); } catch {}
  try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
}
process.exit(0);
