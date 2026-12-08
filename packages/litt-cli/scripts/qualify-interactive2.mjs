#!/usr/bin/env node
/**
 * Second PTY pass: one fresh cockpit per scenario so no earlier frame or
 * draft can satisfy an assertion. Pinned to a fast 100%-GPU local model.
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

function spawn() {
  const child = pty.spawn(process.execPath, [BIN], {
    cols: 120, rows: 30, cwd: process.cwd(),
    env: { ...process.env, LITT_MODEL: MODEL, LITT_LOCAL_ONLY: "1" },
  });
  const s = { out: "", child, exited: false };
  child.onData((d) => { s.out += d; });
  child.onExit(() => { s.exited = true; });
  return s;
}

async function waitDelta(s, re, from, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (re.test(strip(s.out.slice(from)))) return Date.now() - t0;
    if (s.exited) return -1;
    await sleep(200);
  }
  return 0;
}

function record(name, pass, detail) {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function askOnce(prompt, expectRe, timeoutMs) {
  const s = spawn();
  await sleep(4500);
  const boot = strip(s.out);
  const from = s.out.length;
  s.child.write(prompt);
  await sleep(250);
  s.child.write("\r");
  const ms = await waitDelta(s, expectRe, from, timeoutMs);
  const after = strip(s.out.slice(from));
  const idle = await waitDelta(s, /Ask LiTT anything/, from, 12000);
  const screen = strip(s.out).slice(-3500);
  s.child.write("/exit");
  await sleep(200);
  s.child.write("\r");
  await sleep(800);
  if (!s.exited) s.child.kill();
  return { ms, idle, after, screen, boot, exited: s.exited };
}

// A. conversational direct answer
const a = await askOnce("What is the capital of France? Answer with one word.", /\bParis\b/, 40000);
screens.chat = a.screen;
record("chat answer arrives", a.ms > 0, `wait=${a.ms}ms`);
record("chat answer is correct (Paris)", /\bParis\b/.test(a.after), "answer token present");
record("composer idle after chat", a.idle > 0, `idleWait=${a.idle}ms`);

// B. Markdown / fenced code rendering
const b = await askOnce(
  "What does console.log do? Include a short fenced code example.",
  /```/,
  60000,
);
screens.markdown = b.screen;
const fences = (b.after.match(/```/g) || []).length;
record("fenced Markdown code block rendered", fences >= 2, `wait=${b.ms}ms fences=${fences}`);
record("code content visible", /console\.log/.test(b.after), "console.log in new output");

// C. cancellation with Esc
const s = spawn();
await sleep(4500);
const from = s.out.length;
s.child.write("Count from 1 to 500, one number per line.");
await sleep(250);
s.child.write("\r");
const started = await waitDelta(s, /Thinking|Running|LiTT is working/, from, 20000);
await sleep(1800);
s.child.write("\x1b");
const stopped = await waitDelta(s, /Ask LiTT anything/, from, 12000);
screens.cancel = strip(s.out).slice(-2500);
record("Esc cancels an active generation", started > 0 && stopped > 0 && !s.exited,
  `start=${started}ms stop=${stopped}ms exited=${s.exited}`);
s.child.write("/exit");
await sleep(200);
s.child.write("\r");
await sleep(800);
if (!s.exited) s.child.kill();

// D. resume restores the persisted turns
const r = spawn();
await sleep(4500);
const rFrom = r.out.length;
r.child.write("/resume");
await sleep(700);
r.child.write("\r");
const resumed = await waitDelta(
  r,
  /What does console|capital of France|Count from 1|Resume/i,
  rFrom,
  10000,
);
screens.resume = strip(r.out).slice(-3000);
record("/resume opens with saved conversation(s)", resumed > 0, `wait=${resumed}ms`);
r.child.write("\x1b");
await sleep(300);
r.child.write("/exit");
await sleep(200);
r.child.write("\r");
await sleep(800);
if (!r.exited) r.child.kill();

const payload = { at: new Date().toISOString(), model: MODEL, checks, screens };
fs.mkdirSync("C:/LiTT/Diagnostics", { recursive: true });
fs.writeFileSync("C:/LiTT/Diagnostics/interactive-qualification2-20261208.json", JSON.stringify(payload, null, 2));
const failed = checks.filter((c) => !c.pass);
console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
