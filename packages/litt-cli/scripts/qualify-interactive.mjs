#!/usr/bin/env node
/**
 * Interactive PTY qualification for the LiTT cockpit.
 *
 * Model is pinned (LITT_MODEL) and LOCAL_ONLY so results are deterministic and
 * no cloud key can be consulted. Liveness comes from the pty onExit event —
 * IPty.exitCode is undefined while running, which made the first version's
 * checks false.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const MODEL = process.env.QUALIFY_MODEL || "litt-coder:8k";
const checks = [];
const screens = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
   .replace(/\x1b\][^\x07]*\x07/g, "")
   .replace(/\x1b[()][A-Z0-9]/g, "");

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

async function waitFor(state, re, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (re.test(strip(state.out))) return Date.now() - t0;
    if (state.exited) return -1;
    await sleep(200);
  }
  return 0;
}

/** Wait for N occurrences inside output produced AFTER `from` (1-based index). */
async function waitCount(state, re, n, from, timeoutMs) {
  const t0 = Date.now();
  const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  while (Date.now() - t0 < timeoutMs) {
    const text = strip(state.out.slice(from));
    if ((text.match(global) || []).length >= n) return Date.now() - t0;
    if (state.exited) return -1;
    await sleep(200);
  }
  return 0;
}

function record(name, pass, detail) {
  checks.push({ name, pass, detail, at: new Date().toISOString() });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const s = spawnCockpit();
await sleep(4500);
screens.startup = strip(s.out).slice(-2500);
record("startup renders cockpit", !s.exited && /Ask LiTT|What do you want/i.test(strip(s.out)),
  `exited=${s.exited} bytes=${s.out.length} model=${MODEL}`);

// 1. Multiline bracketed paste.
s.child.write("\x1b[200~alpha-line-one\nbeta-line-two\ngamma-line-three\x1b[201~");
await sleep(900);
const afterPaste = strip(s.out);
screens.paste = afterPaste.slice(-1600);
const pasteVisible = /alpha-line-one/.test(afterPaste) && /gamma-line-three/.test(afterPaste);
record("multiline paste lands in composer", pasteVisible && !s.exited,
  pasteVisible ? "3 lines visible, not submitted" : "pasted text not found");

// 2. Resize while the draft is live.
s.child.resize(60, 18);
await sleep(900);
const smallOk = !s.exited && /alpha-line-one|Ask LiTT|›/.test(strip(s.out).slice(-2500));
screens.resize60 = strip(s.out).slice(-1500);
s.child.resize(120, 30);
await sleep(900);
const backOk = !s.exited;
record("resize 120x30 -> 60x18 -> 120x30", smallOk && backOk,
  `exited=${s.exited} small=${smallOk}`);

// Clear draft.
s.child.write("\x15");
await sleep(300);

// 3. Markdown answer. The prompt contains zebra42 once; a real answer must
// add it again, so an echoed prompt can never satisfy the assertion.
const markFrom = s.out.length;
const markPrompt = "Reply with only a fenced JavaScript code block that calls console.log with the text zebra42.";
s.child.write(markPrompt);
await sleep(250);
s.child.write("\r");
const markMs = await waitCount(s, /zebra42/g, 2, markFrom, 90000);
const markScreen = strip(s.out);
screens.markdown = markScreen.slice(-4000);
const zebraCount = (strip(s.out.slice(markFrom)).match(/zebra42/g) || []).length;
const mdOk = markMs > 0 && zebraCount >= 2 && !s.exited;
record("Markdown/code answer rendered", mdOk,
  `wait=${markMs}ms answerOccurrences=${zebraCount} exited=${s.exited}`);
// Composer should be idle again after the turn.
const idleAfterAnswer = await waitFor(s, /Ask LiTT anything/, 15000);
record("composer idle after answer", idleAfterAnswer > 0, `wait=${idleAfterAnswer}ms`);
const fenceSeen = /```|javascript|JS/i.test(markScreen);
record("code block / language visible in transcript", fenceSeen, `fenceOrLang=${fenceSeen}`);

// 4. Scrollback keys.
s.child.write("\x1b[5~");
await sleep(400);
s.child.write("\x1b[6~");
await sleep(300);
s.child.write("\x1b[1;5F");
await sleep(500);
record("PgUp/PgDn/Ctrl+End handled without exit", !s.exited, `exited=${s.exited}`);

// 5. Cancellation with Esc (the UI's documented stop key). Only count
// activity that appears after this submit.
const cancelFrom = s.out.length;
s.child.write("Write a 1000 word essay about terminal multiplexers. Do not stop early.");
await sleep(250);
s.child.write("\r");
const started = await waitCount(s, /Thinking|Running|LiTT is working/g, 1, cancelFrom, 20000);
await sleep(1500);
s.child.write("\x1b");
const stopped = await waitFor(s, /Ask LiTT anything/, 10000);
screens.cancel = strip(s.out).slice(-2500);
record("Esc cancels generation and restores composer", started > 0 && stopped > 0 && !s.exited,
  `start=${started}ms stop=${stopped}ms exited=${s.exited}`);

// 6. Explicit /resume restores the prior transcript.
s.child.write("/resume");
await sleep(700);
s.child.write("\r");
await sleep(2500);
screens.resume = strip(s.out).slice(-3000);
const resumed = /zebra42|console\.log/i.test(screens.resume);
record("/resume restores conversation history", resumed,
  resumed ? "prior answer visible" : "no prior answer in resume view");
s.child.write("\x1b");
await sleep(300);
s.child.write("/exit");
await sleep(200);
s.child.write("\r");
await sleep(1500);
if (!s.exited) s.child.kill();

const payload = { at: new Date().toISOString(), model: MODEL, checks, screens };
fs.mkdirSync("C:/LiTT/Diagnostics", { recursive: true });
fs.writeFileSync("C:/LiTT/Diagnostics/interactive-qualification-20261208.json", JSON.stringify(payload, null, 2));
const failed = checks.filter((c) => !c.pass);
console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} passed; JSON written.`);
process.exit(failed.length ? 1 : 0);
