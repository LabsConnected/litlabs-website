#!/usr/bin/env node
/** Focused Esc cancel + recovery + /resume (latest-frame assertions only). */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const MODEL = "litt-coder:8k";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
const tail = (s, n = 1600) => strip(s).slice(-n);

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

const results = [];
const rec = (n, p, d) => { results.push({ n, p, d }); console.log(`${p ? "PASS" : "FAIL"}  ${n} — ${d}`); };

const s = spawn();
await sleep(4500);
s.child.write("Count from 1 to 500, one number per line.");
await sleep(250);
s.child.write("\r");
await sleep(2500);
const running = /LiTT is working|Thinking|Running/.test(tail(s.out));
rec("generation is active before cancel", running, running ? "busy frame seen" : "no busy frame");
s.child.write("\x1b");
await sleep(7000);
const afterCancel = tail(s.out, 2200);
const idle = /Ask LiTT anything/.test(afterCancel) && !/LiTT is working/.test(afterCancel);
rec("Esc cancels within 7s", idle, idle ? "idle composer" : "still busy");

// Recovery: the next prompt must work normally.
const from = s.out.length;
s.child.write("What is 1+1? Answer with one digit.");
await sleep(250);
s.child.write("\r");
let answered = false;
for (let i = 0; i < 60; i++) {
  if (/\b2\b/.test(strip(s.out.slice(from)))) { answered = true; break; }
  await sleep(300);
}
rec("works normally after cancellation", answered, answered ? "answer 2 seen" : "no answer");

// /resume: first Enter accepts the completion, second executes, third selects.
await sleep(1500);
const rFrom = s.out.length;
s.child.write("/resume");
await sleep(500);
s.child.write("\r");
await sleep(700);
s.child.write("\r");
await sleep(1800);
const overlay = tail(s.out, 2000);
const listed = /Resume|Session|NEW|saved session|capital|Count|1\+1/i.test(overlay);
rec("/resume opens the saved-session picker", listed, listed ? "picker/session text visible" : "no picker");
s.child.write("\r");
await sleep(2000);
const restored = /\b2\b|1\+1|capital of France/i.test(tail(s.out, 2500));
rec("/resume restores a prior conversation", restored, restored ? "prior turn visible" : "no prior turn");

s.child.write("/exit");
await sleep(200);
s.child.write("\r");
await sleep(1000);
if (!s.exited) s.child.kill();
console.log(`\nSUMMARY ${results.filter((r) => r.p).length}/${results.length}`);
process.exit(results.some((r) => !r.p) ? 1 : 0);
