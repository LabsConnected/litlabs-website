#!/usr/bin/env node
/**
 * Performance probe: idle CPU, render frequency, keyboard latency
 * (2026-12-08). Three numbers the qualification matrix was missing.
 *
 *  - idle CPU: the cockpit's own CPU seconds over a quiet window, as a
 *    percentage of one core. Sampled from the OS, not from the app.
 *  - render frequency: ANSI writes per second observed on the PTY. Idle
 *    (blink + status clock) and streaming (token repaints) are reported
 *    separately, because the second is the one that used to fight Android
 *    text selection.
 *  - keyboard latency: wall-clock ms from writing a keystroke to the first
 *    PTY byte that contains it. This is the round trip through Ink's
 *    reconciler and the terminal, i.e. what the operator feels.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { execFileSync } from "node:child_process";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = pty.spawn(process.execPath, [BIN], {
  cols: 120, rows: 34, cwd: process.cwd(),
  env: { ...process.env, LITT_MODEL: "litt-coder:8k", LITT_LOCAL_ONLY: "1" },
});
let out = "";
let chunks = 0;
child.onData((d) => { out += d; chunks += 1; });
let exited = false;
child.onExit(() => { exited = true; });

function cpuSeconds(pid) {
  try {
    const raw = execFileSync("powershell", [
      "-NoProfile", "-Command",
      `(Get-Process -Id ${pid}).CPU`,
    ], { encoding: "utf8", timeout: 20000 }).trim();
    return Number(raw.replace(",", "."));
  } catch {
    return null;
  }
}

await sleep(5000);

// ─── Idle window ──────────────────────────────────────────────────────
const idleMs = 15000;
const chunksBefore = chunks;
const cpuBefore = cpuSeconds(child.pid);
await sleep(idleMs);
const cpuAfter = cpuSeconds(child.pid);
const idleChunks = chunks - chunksBefore;
const idleCpu = cpuBefore != null && cpuAfter != null
  ? ((cpuAfter - cpuBefore) / (idleMs / 1000)) * 100
  : null;
console.log(`IDLE_CPU_PCT ${idleCpu == null ? "unavailable" : idleCpu.toFixed(2)} (over ${idleMs / 1000}s, pid ${child.pid})`);
console.log(`IDLE_RENDER_HZ ${(idleChunks / (idleMs / 1000)).toFixed(2)}`);

// ─── Keyboard latency ─────────────────────────────────────────────────
const samples = [];
for (const ch of "latencyprobe") {
  const t0 = Date.now();
  const from = out.length;
  child.write(ch);
  let found = null;
  for (let i = 0; i < 60; i++) {
    const delta = out.slice(from);
    if (delta.includes(ch)) { found = Date.now() - t0; break; }
    await sleep(5);
  }
  samples.push(found);
  await sleep(40);
}
const ok = samples.filter((s) => s != null);
const avg = ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null;
const max = ok.length ? Math.max(...ok) : null;
console.log(`KEYBOARD_LATENCY_MS avg=${avg == null ? "n/a" : avg.toFixed(1)} max=${max ?? "n/a"} samples=${ok.length}/${samples.length}`);

// Clear the probe text so it is not mistaken for a prompt.
for (let i = 0; i < 20; i++) child.write("\x7f");
await sleep(300);

// ─── Streaming render window ──────────────────────────────────────────
child.write("Count from 1 to 120, one number per line.");
child.write("\r");
// Measure only while the run is genuinely streaming — a window that opens
// before the model starts would just re-measure the idle clock.
let streaming = false;
for (let i = 0; i < 100; i++) {
  if (/LiTT is working|Running/.test(out)) { streaming = true; break; }
  await sleep(150);
}
console.log(`STREAM_ACTIVE ${streaming}`);
chunks = 0;
out = "";
const streamMs = 10000;
await sleep(streamMs);
console.log(`STREAM_RENDER_HZ ${(chunks / (streamMs / 1000)).toFixed(2)} (over ${streamMs / 1000}s)`);
console.log(`STREAM_CHARS ${out.length}`);

child.write("\x1b");
await sleep(4000);
child.write("/exit");
await sleep(200);
child.write("\r");
await sleep(1500);
if (!exited) child.kill();
// Windows conhost keeps the pty handles open after kill; the measurements
// are already printed, so exit explicitly instead of hanging the probe.
process.exit(0);
