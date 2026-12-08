#!/usr/bin/env node
/**
 * Interactive probe: input availability during inference (2026-12-08).
 *
 * Before: while a run streamed, the composer was locked and painted
 * "LiTT is working…" over the input line. Typed text never appeared, Esc
 * cleared it, and Enter was dropped by submit()'s re-entrancy guard.
 *
 * After: the composer accepts typing during a run, Enter QUEUES (the hint
 * shows "N queued · Esc to stop"), Esc stops the run and hands the queued
 * text back to the composer, and a queued message is released once the
 * active run settles naturally.
 *
 * Assertions read the post-keystroke delta (Ink repaints the changed line)
 * for keystroke-level claims, and the LAST rendered frame for settled
 * claims, so stale frames cannot fake a PASS.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
const lastFrame = (s, n = 700) => strip(s).slice(-n);

const SCENARIO = process.env.LITT_PROBE_SCENARIO ?? "AB";

function spawn(model) {
  const child = pty.spawn(process.execPath, [BIN], {
    cols: 120, rows: 34, cwd: process.cwd(),
    env: { ...process.env, LITT_MODEL: model, LITT_LOCAL_ONLY: "1" },
  });
  const s = { out: "", child, exited: false };
  child.onData((d) => { s.out += d; });
  child.onExit(() => { s.exited = true; });
  return s;
}

const results = [];
const rec = (n, p, d) => {
  results.push({ n, p, d });
  console.log(`${p ? "PASS" : "FAIL"}  ${n} — ${d}`);
};

async function typeSlowly(child, text, perChar = 40) {
  for (const ch of text) {
    child.write(ch);
    await sleep(perChar);
  }
}

async function waitBusy(s) {
  for (let i = 0; i < 50; i++) {
    if (/LiTT is working|Running|Thinking/.test(strip(s.out))) return true;
    await sleep(200);
  }
  return false;
}

// ─── Scenario A: type during inference, Enter queues, Esc preserves ───
if (SCENARIO === "AB" || SCENARIO === "A") {
  const s = spawn("litt-builder:8k");
  await sleep(4500);
  s.child.write("Count from 1 to 500, one number per line.");
  await sleep(200);
  s.child.write("\r");

  rec("A1 inference is active", await waitBusy(s), "busy frame seen");

  const typedAt = s.out.length;
  await typeSlowly(s.child, "draft-xyz");
  await sleep(1200);
  const typedDelta = strip(s.out.slice(typedAt));
  const visible = typedDelta.includes("draft-xyz");
  rec("A2 typing during inference is rendered", visible,
    visible ? "draft visible in the live frame" : `draft absent from delta (${typedDelta.slice(-160).replace(/\s+/g, " ").trim()})`);

  const queuedAt = s.out.length;
  s.child.write("\r");
  await sleep(1500);
  const queuedDelta = strip(s.out.slice(queuedAt));
  const queued = /\d+ queued · Esc to stop/.test(queuedDelta);
  rec("A3 Enter during inference queues the message", queued,
    queued ? "composer hint shows the queue depth" : `no queue hint (${queuedDelta.slice(-160).replace(/\s+/g, " ").trim()})`);

  s.child.write("\x1b");
  await sleep(7000);
  const frame = lastFrame(s.out);
  const stopped = /Cancelled/.test(frame) && !/LiTT is working/.test(frame);
  rec("A4 Esc stops the run", stopped, stopped ? "idle, status CANCELLED" : `frame: ${frame.replace(/\s+/g, " ").trim().slice(-160)}`);
  const held = /›\s*draft-xyz/.test(frame);
  rec("A5 queued draft survives interruption", held,
    held ? "draft restored to the composer, nothing auto-sent" : `frame: ${frame.replace(/\s+/g, " ").trim().slice(-160)}`);

  s.child.write("/exit");
  await sleep(200);
  s.child.write("\r");
  await sleep(1200);
  if (!s.exited) s.child.kill();
}

// ─── Scenario B: queued message drains after the run settles ──────────
if (SCENARIO === "AB" || SCENARIO === "B") {
  const s = spawn("litt-coder:8k");
  await sleep(4500);
  s.child.write("What is 2+3? Answer with one digit.");
  await sleep(180);
  s.child.write("\r");

  rec("B1 first run is active", await waitBusy(s), "busy frame seen");

  const queueAt = s.out.length;
  await typeSlowly(s.child, "What is 4+4? Answer with one digit.");
  s.child.write("\r");
  await sleep(900);
  const queueDelta = strip(s.out.slice(queueAt));
  const queuedNotice = /\d+ queued · Esc to stop/.test(queueDelta);
  rec("B2 second message queued mid-run", queuedNotice,
    queuedNotice ? "composer hint shows the queue depth" : `no queue hint (${queueDelta.slice(-160).replace(/\s+/g, " ").trim()})`);

  // The queued turn must be released automatically once turn 1 settles:
  // its user line and its own answer must both appear afterwards.
  let drained = false;
  for (let i = 0; i < 120; i++) {
    const text = strip(s.out.slice(queueAt));
    if (/What is 4\+4\?/.test(text) && /\b8\b/.test(text)) { drained = true; break; }
    await sleep(400);
  }
  const tail = strip(s.out.slice(queueAt));
  rec("B3 queued turn runs after the first settles", drained,
    drained ? "queued prompt sent and answered (8)" : `tail: ${tail.replace(/\s+/g, " ").trim().slice(-200)}`);

  s.child.write("/exit");
  await sleep(200);
  s.child.write("\r");
  await sleep(1200);
  if (!s.exited) s.child.kill();
}

const passed = results.filter((r) => r.p).length;
console.log(`\nSUMMARY ${passed}/${results.length}`);
process.exit(passed === results.length ? 0 : 1);
