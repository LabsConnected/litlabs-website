#!/usr/bin/env node
/**
 * measure-cockpit.mjs — operator-latency evidence for one built cockpit.
 *
 * Measures, separately and on the same run:
 *   startup     cold (first launch in the batch) + warm (median of the rest)
 *   keystroke   wall ms from a byte written to the pty until the composer
 *               paints that character
 *   paint       per-repaint duration and size, segmented by quiet gaps
 *   resources   idle + active CPU (% of one core) and RSS
 *   stream      time-to-first-token and answer completion wall time
 *   scroll      PgUp repaint latency and one-finger drag rows
 *   focus       tap after a focus-out report must restore typing
 *   modes       mouse reporting off must not leak sequences or block typing
 *
 * The default provider is scripts/fixture-provider.mjs — a deterministic
 * 12k-character stream — so two builds can be compared without a model in
 * the loop. `--url` points the same probe at a real Ollama endpoint instead.
 *
 * Windows uses node-pty (ConPTY). Termux has no node-pty build, so
 * `--backend script` runs the CLI under util-linux `script`, which allocates
 * the pty the cockpit requires; stdin arrives on the real pty either way.
 *
 * Usage:
 *   node scripts/measure-cockpit.mjs --bin dist/index.js --label r2 \
 *        --out .litt/perf/windows-r2.json
 *   node ~/measure-cockpit.mjs --bin ~/bin/litt --backend script --node \
 *        --label r2 --out ~/tmp/perf/android-r2.json
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const BIN = path.resolve(arg("bin", path.join(__dirname, "..", "dist", "index.js")));
const COLS = Number(arg("cols", 120));
const ROWS = Number(arg("rows", 34));
const LABEL = arg("label", path.basename(path.dirname(BIN)));
const OUT = arg("out", "");
const BACKEND = arg("backend", process.platform === "win32" ? "pty" : "script");
const NODE_RUN = has("node");
const PORT = Number(arg("port", 11999));
const EXTERNAL_URL = arg("url", "");
const LAUNCHES = Number(arg("launches", 4));
const CWD = path.resolve(arg("cwd", path.join(__dirname, "..")));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const p95 = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] : null;
};
const r1 = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 10) / 10);
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Strip ANSI so assertions read the painted text, not escape bytes. */
const strip = (s) =>
  s
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Z0-9]/g, "")
    .replace(/\r/g, "");

// ─── provider ───────────────────────────────────────────────────────
let fixture = null;
let providerUrl = EXTERNAL_URL;
/** Fixture log lines with local timestamps — lets TTFT be split into
 *  "time until the app sent the request" vs "time until the first byte
 *  was painted", which are different fixes. */
const providerEvents = [];
const PROVIDER = EXTERNAL_URL ? "external" : "fixture";

function health(base) {
  return new Promise((resolve) => {
    const req = http.get(`${base}/api/tags`, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on("error", () => resolve(false));
    req.setTimeout(1200, () => { req.destroy(); resolve(false); });
  });
}

async function startFixture() {
  if (EXTERNAL_URL) return;
  const script = path.join(__dirname, "fixture-provider.mjs");
  fixture = spawn(process.execPath, [script, "--port", String(PORT), "--first", "300", "--chunk", "40", "--gap", "20"], {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let carry = "";
  fixture.stderr.on("data", (d) => {
    const text = carry + d.toString("utf8");
    const lines = text.split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) providerEvents.push({ t: now(), line });
  });
  providerUrl = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) {
    if (await health(providerUrl)) return;
    await sleep(100);
  }
  throw new Error("fixture provider never became healthy");
}

// ─── process sampling ───────────────────────────────────────────────
function psWindows(pid) {
  const out = spawnSync("powershell", [
    "-NoProfile", "-Command",
    `$p=Get-Process -Id ${pid} -ErrorAction Stop; "$($p.CPU) $($p.WorkingSet64)"`,
  ], { encoding: "utf8", timeout: 15000, windowsHide: true }).stdout?.trim();
  if (!out) return null;
  const [cpu, ws] = out.split(/\s+/).map(Number);
  return { cpu, rssKb: Math.round(ws / 1024) };
}

/** Linux: the pty child may be `script`, so walk to the node descendant. */
function linuxPidTree(rootPid) {
  const pids = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      pids.push({ pid, comm });
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const s = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
          const parent = Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]);
          if (parent === pid) stack.push(Number(entry));
        } catch { /* raced */ }
      }
      void ppid;
    } catch { /* gone */ }
  }
  return pids;
}

function psLinux(pid) {
  const tree = linuxPidTree(pid).filter((p) => p.comm === "node");
  const targets = tree.length ? tree : linuxPidTree(pid);
  let cpu = 0;
  let rssKb = 0;
  let found = false;
  for (const { pid: p } of targets) {
    try {
      const stat = fs.readFileSync(`/proc/${p}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      cpu += (Number(fields[11]) + Number(fields[12])) / 100;
      const status = fs.readFileSync(`/proc/${p}/status`, "utf8");
      const m = /VmRSS:\s+(\d+) kB/.exec(status);
      if (m) rssKb += Number(m[1]);
      found = true;
    } catch { /* gone */ }
  }
  return found ? { cpu, rssKb } : null;
}

const sample = (pid) => (process.platform === "win32" ? psWindows(pid) : psLinux(pid));

// ─── pty launch ─────────────────────────────────────────────────────
let pty = null;
if (BACKEND === "pty") {
  const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
  pty = req("node-pty");
}

function baseEnv(extra = {}) {
  return {
    ...process.env,
    TERM: "xterm-256color",
    COLUMNS: String(COLS),
    LINES: String(ROWS),
    LITT_OLLAMA_URL: providerUrl,
    LITT_MODEL: "litt-builder:8k",
    LITT_LOCAL_ONLY: "1",
    LITT_AMP: "0",
    LITT_SESSION: `perf-${Date.now()}`,
    ...extra,
  };
}

function launchSession(extraEnv = {}) {
  const env = baseEnv(extraEnv);
  let child;
  if (BACKEND === "pty") {
    const shell = pty.spawn(process.execPath, [BIN], { cols: COLS, rows: ROWS, cwd: CWD, env, useConpty: true });
    child = {
      pid: shell.pid,
      write: (d) => shell.write(d),
      kill: () => { try { shell.kill(); } catch { /* gone */ } },
      onData: (fn) => shell.onData(fn),
      onExit: (fn) => shell.onExit(fn),
    };
  } else {
    const cmd = `stty rows ${ROWS} cols ${COLS}; exec ${NODE_RUN ? `${shq(process.execPath)} ` : ""}${shq(BIN)}`;
    const proc = spawn("script", ["-q", "-c", cmd, "/dev/null"], { cwd: CWD, env, stdio: ["pipe", "pipe", "pipe"] });
    child = {
      pid: proc.pid,
      write: (d) => proc.stdin.write(d),
      kill: () => { try { proc.kill("SIGKILL"); } catch { /* gone */ } },
      onData: (fn) => proc.stdout.on("data", (b) => fn(b.toString("utf8"))),
      onExit: (fn) => proc.on("exit", (code) => fn({ exitCode: code })),
    };
  }
  const state = { raw: "", events: [], exited: false, exitCode: null, stdoutModes: "", total: 0 };
  child.onData((d) => {
    state.raw += d;
    state.total += d.length;
    // Byte offsets stay cumulative even after the raw buffer is trimmed.
    state.events.push({ t: now(), len: state.total });
    if (state.stdoutModes.length < 100_000) state.stdoutModes += d;
    if (state.raw.length > 6_000_000) state.raw = state.raw.slice(-4_000_000);
  });
  child.onExit(({ exitCode }) => { state.exited = true; state.exitCode = exitCode ?? 0; });
  return {
    ...child,
    ...state,
    get raw() { return state.raw; },
    get stdoutModes() { return state.stdoutModes; },
    get exited() { return state.exited; },
    get exitCode() { return state.exitCode; },
  };
}

async function until(session, pred, timeoutMs, step = 4) {
  const end = now() + timeoutMs;
  while (now() < end) {
    if (session.exited) return false;
    if (pred(strip(session.raw))) return true;
    await sleep(step);
  }
  return false;
}

/**
 * Segment repaints by quiet gaps; a paint is a burst of output bytes.
 * `from`/`to` index into the full event list so the bytes of a paint can be
 * computed against the previous cumulative offset — a single chunk is still
 * one paint with a real size, not zero.
 */
function paintsIn(events, from, to, gapMs = 8) {
  const out = [];
  let startIdx = null;
  let lastIdx = null;
  for (let i = from; i < to; i++) {
    const e = events[i];
    if (startIdx == null) { startIdx = i; lastIdx = i; continue; }
    if (e.t - events[lastIdx].t > gapMs) {
      out.push(makePaint(events, startIdx, lastIdx));
      startIdx = i;
    }
    lastIdx = i;
  }
  if (startIdx != null) out.push(makePaint(events, startIdx, lastIdx));
  return out;
}

function makePaint(events, startIdx, endIdx) {
  const start = events[startIdx];
  const end = events[endIdx];
  const before = startIdx > 0 ? events[startIdx - 1].len : start.len;
  return { ms: end.t - start.t, bytes: end.len - before };
}

const PROMPT = /What do you want to build|Ask LiTT anytime|›/;

/** Ink delivers one stdin chunk as one keypress, so a submit is its own write. */
async function submit(session, text) {
  session.write(text);
  await sleep(150);
  session.write("\r");
}

async function bootLatency(extraEnv = {}) {
  const t0 = now();
  const s = launchSession(extraEnv);
  const ok = await until(s, (t) => PROMPT.test(t), 25_000);
  const ms = now() - t0;
  s.kill();
  await sleep(250);
  return { ms, ok };
}

// ─── one interactive session ────────────────────────────────────────
async function interactive() {
  const result = { ok: true, notes: [] };
  const s = launchSession();
  const booted = await until(s, (t) => PROMPT.test(t), 25_000);
  result.booted = booted;
  if (!booted) {
    result.ok = false;
    result.tail = strip(s.raw).slice(-800);
    s.kill();
    return result;
  }
  await sleep(1200);

  // idle window
  const idleStartEvent = s.events.length;
  const cpu0 = sample(s.pid);
  const t0 = now();
  await sleep(8000);
  const cpu1 = sample(s.pid);
  const idleEvents = s.events.slice(idleStartEvent).filter((e) => e.t >= t0);
  result.resources = {
    idleCpuPct: cpu0 && cpu1 ? r1(((cpu1.cpu - cpu0.cpu) / 8) * 100) : null,
    idleRssMb: cpu1 ? r1(cpu1.rssKb / 1024) : null,
    idlePaintHz: r1(idleEvents.length / 8),
  };

  // ── keystrokes ──
  const probe = "qwertyuiop";
  const keySamples = [];
  const paintMarks = [];
  for (let i = 0; i < probe.length; i++) {
    const mark = s.raw.length;
    const eventsBefore = s.events.length;
    const want = probe.slice(0, i + 1);
    const t = now();
    s.write(probe[i]);
    let seen = null;
    for (let n = 0; n < 400; n++) {
      if (strip(s.raw.slice(mark)).includes(want)) { seen = now() - t; break; }
      await sleep(2);
    }
    keySamples.push(seen);
    const burst = s.events.slice(eventsBefore);
    if (burst.length) paintMarks.push({ ms: burst[burst.length - 1].t - burst[0].t, bytes: burst[burst.length - 1].len - burst[0].len });
    await sleep(60);
  }
  result.keystroke = {
    samplesMs: keySamples.map(r1),
    medianMs: r1(median(keySamples.filter((x) => x != null))),
    p95Ms: r1(p95(keySamples.filter((x) => x != null))),
    maxMs: r1(Math.max(...keySamples.filter((x) => x != null))),
    painted: keySamples.filter((x) => x != null).length,
    typingPaintMsMedian: r1(median(paintMarks.map((p) => p.ms))),
    typingPaintBytesMedian: median(paintMarks.map((p) => p.bytes)),
  };

  // clear the probe
  for (let i = 0; i < probe.length + 2; i++) s.write("\x7f");
  await sleep(150);

  // ── focus recovery: focus-out report, tap, then type ──
  const focusMark = s.raw.length;
  s.write("\x1b[O");              // xterm focus-out report
  await sleep(180);
  s.write("\x1b[<0;20;12M\x1b[<0;20;12m"); // one-finger tap
  await sleep(120);
  const tf = now();
  s.write("zzq");
  let focusMs = null;
  for (let i = 0; i < 500; i++) {
    if (strip(s.raw.slice(focusMark)).includes("zzq")) { focusMs = now() - tf; break; }
    await sleep(2);
  }
  result.focus = {
    recoveredMs: r1(focusMs),
    typedAfterTap: focusMs != null,
    leakedFocusReport: /\[I|\[O/.test(strip(s.raw.slice(focusMark)).replace(/zzq/g, "")),
  };
  for (let i = 0; i < 6; i++) s.write("\x7f");
  await sleep(120);

  // ── stream: TTFT and completion ──
  const submitMark = s.raw.length;
  const cpuA = sample(s.pid);
  const submitAt = now();
  // Educational wording keeps this on the conversational lane: an
  // imperative ("render/build/fix") would route to an engineering mission
  // and the answer would never come from the streaming provider.
  await submit(s, "Explain how the transcript keeps its scroll anchor while a long answer streams.");
  const expect = PROVIDER === "fixture" ? "Cockpit rendering acceptance" : null;
  let ttft = null;
  if (expect) {
    if (await until(s, (t) => t.includes(expect), 30_000, 5)) ttft = now() - submitAt;
  } else {
    // external model: first new painted text after submit
    const baseLen = strip(s.raw).length;
    for (let i = 0; i < 6000; i++) {
      if (strip(s.raw).length > baseLen + 8) { ttft = now() - submitAt; break; }
      await sleep(5);
    }
  }
  const streamStart = now();
  const requestEvent = providerEvents.find(
    (e) => e.t >= submitAt && /POST .*(v1\/chat\/completions|api\/chat)/.test(e.line),
  );
  const requestMs = requestEvent ? requestEvent.t - submitAt : null;
  const streamEventStart = s.events.length;
  let finished = false;
  if (PROVIDER === "fixture") {
    finished = await until(s, (t) => t.includes("END-OF-FIXTURE-ANSWER"), 60_000, 10);
  } else {
    let lastLen = s.raw.length;
    let quietSince = now();
    for (let i = 0; i < 2400; i++) {
      await sleep(50);
      if (s.raw.length !== lastLen) { lastLen = s.raw.length; quietSince = now(); continue; }
      if (now() - quietSince > 2500) { finished = true; break; }
    }
  }
  const streamWall = now() - streamStart;
  const streamEvents = s.events.slice(streamEventStart);
  const cpuB = sample(s.pid);
  const streamPaints = paintsIn(s.events, streamEventStart, s.events.length, 8).filter((p) => p.bytes > 50);
  void streamEvents;
  result.stream = {
    provider: PROVIDER,
    ttftMs: r1(ttft),
    ttftMinusFixtureDelayMs: PROVIDER === "fixture" && ttft != null ? r1(ttft - 300) : null,
    requestSentMs: r1(requestMs),
    firstPaintAfterRequestMs: r1(ttft != null && requestMs != null ? ttft - requestMs : null),
    completed: finished,
    wallMs: r1(streamWall),
    bytes: s.raw.length - submitMark,
    paintMsMedian: r1(median(streamPaints.filter((p) => p.ms > 0).map((p) => p.ms))),
    paintMsP95: r1(p95(streamPaints.filter((p) => p.ms > 0).map((p) => p.ms))),
    paintCount: streamPaints.length,
    paintBytesMedian: median(streamPaints.map((p) => p.bytes)),
    fixtureCharsPerSec: PROVIDER === "fixture" ? r1(11_999 / (streamWall / 1000)) : null,
    tail: finished ? null : strip(s.raw).replace(/\s+/g, " ").slice(-400),
  };
  result.resources.activeCpuPct = cpuA && cpuB ? r1(((cpuB.cpu - cpuA.cpu) / (streamWall / 1000)) * 100) : null;
  result.resources.peakRssMb = cpuB ? r1(cpuB.rssKb / 1024) : null;

  // ── scroll: PgUp latency, then a one-finger drag ──
  const pg = [];
  for (let i = 0; i < 6; i++) {
    const before = s.events.length;
    const t = now();
    s.write("\x1b[5~");
    let seen = null;
    for (let n = 0; n < 300; n++) {
      if (s.events.length > before) { seen = now() - t; break; }
      await sleep(2);
    }
    pg.push(seen);
    await sleep(70);
  }
  const topVisible = strip(s.raw).includes("Cockpit rendering acceptance");
  // drag toward newer content: press then five 2-row motions
  const dragBefore = s.events.length;
  const dragStart = now();
  s.write("\x1b[<0;20;18M");
  for (let y = 16; y >= 8; y -= 2) s.write(`\x1b[<32;20;${y}M`);
  s.write("\x1b[<0;20;8m");
  let dragPaint = null;
  for (let n = 0; n < 300; n++) {
    if (s.events.length > dragBefore) { dragPaint = now() - dragStart; break; }
    await sleep(2);
  }
  result.scroll = {
    pgupMsMedian: r1(median(pg.filter((x) => x != null))),
    pgupPaints: pg.filter((x) => x != null).length,
    topHeadingReached: topVisible,
    dragRepaintMs: r1(dragPaint),
    dragScrolled: dragPaint != null,
  };

  // ── feature surface: the help overlay must list every command ──
  // Wait for the run to settle first: input during an active run is queued,
  // so "/help" would wait behind the answer instead of opening the overlay.
  let lastLen = -1;
  for (let i = 0; i < 100; i++) {
    if (s.raw.length === lastLen) break;
    lastLen = s.raw.length;
    await sleep(150);
  }
  await submit(s, "/help");
  // `/help` answers in the transcript with the full command list; the `?`
  // key opens the overlay. Either is an accessible answer — assert the
  // command list is actually reachable without a physical keyboard.
  const helpOk = await until(
    s,
    (t) => t.includes("Commands:") || t.includes("LiTT — Help") || t.includes("Slash Commands"),
    8000,
    20,
  );
  const helpText = helpOk ? strip(s.raw) : "";
  const listed = ["/menu", "/status", "/model", "/diff", "/help", "/exit", "/local"].filter((c) => helpText.includes(c));

  // /menu must open the palette — the touch-friendly command surface.
  const beforeMenu = s.raw.length;
  await submit(s, "/menu");
  const menuOk = await until(s, () => strip(s.raw.slice(beforeMenu)).length > 200, 5000, 20);
  result.features = {
    helpCommand: helpOk,
    commandsListed: listed,
    commandPalette: menuOk,
    tail: helpOk ? null : strip(s.raw).replace(/\s+/g, " ").slice(-300),
  };
  s.write("\x1b");
  await sleep(300);

  // ── exit path ──
  await submit(s, "/exit");
  for (let i = 0; i < 60 && !s.exited; i++) await sleep(100);
  result.exit = { exited: s.exited, code: s.exitCode };
  if (!s.exited) s.kill();
  return result;
}

// ─── mouse-off (phone default) session ──────────────────────────────
async function mouseOffSession() {
  const s = launchSession({ LITT_TOUCH_SCROLL: "0" });
  const booted = await until(s, (t) => PROMPT.test(t), 25_000);
  const out = { booted, enableSequenceSent: false, disableSequenceSent: false, leaked: false, typingOk: false, pgupPaints: 0 };
  if (!booted) { out.ok = false; s.kill(); return out; }
  await sleep(600);
  const early = strip(s.stdoutModes);
  out.enableSequenceSent = /\?1000h|\?1002h|\?1006h/.test(s.stdoutModes);
  out.disableSequenceSent = /\?1000l|\?1002l|\?1006l/.test(s.stdoutModes);
  void early;
  const mark = s.raw.length;
  s.write("\x1b[<0;20;12M\x1b[<32;20;10M\x1b[<32;20;8M\x1b[<0;20;8m");
  await sleep(200);
  const delta = strip(s.raw.slice(mark));
  const leakMatch = /(<0;20|32;20|0;20;12)[^\n]{0,40}/.exec(delta);
  out.leaked = leakMatch != null;
  out.leakContext = leakMatch ? leakMatch[0] : null;
  const tm = s.raw.length;
  s.write("ok");
  for (let i = 0; i < 300; i++) {
    if (strip(s.raw.slice(tm)).includes("ok")) { out.typingOk = true; break; }
    await sleep(2);
  }
  const before = s.events.length;
  s.write("\x1b[5~");
  for (let i = 0; i < 200; i++) {
    if (s.events.length > before) { out.pgupPaints += 1; break; }
    await sleep(2);
  }
  await submit(s, "/exit");
  for (let i = 0; i < 40 && !s.exited; i++) await sleep(100);
  if (!s.exited) s.kill();
  out.ok = out.booted && !out.enableSequenceSent && !out.leaked && out.typingOk;
  return out;
}

// ─── main ───────────────────────────────────────────────────────────
async function main() {
  if (!fs.existsSync(BIN)) throw new Error(`binary not found: ${BIN}`);
  await startFixture();

  const versionMs = [];
  for (let i = 0; i < 4; i++) {
    const t = now();
    const r = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8", timeout: 60_000 });
    versionMs.push({ ms: now() - t, ok: r.status === 0, text: (r.stdout || "").trim().split("\n")[0] });
  }

  const starts = [];
  for (let i = 0; i < LAUNCHES; i++) starts.push(await bootLatency());
  const warm = starts.slice(1).filter((x) => x.ok).map((x) => x.ms);

  if (has("boot-only")) {
    const boots = {
      label: LABEL,
      host: process.platform === "win32" ? "windows" : "android-termux",
      backend: BACKEND,
      terminal: { cols: COLS, rows: ROWS },
      versionWarmMs: r1(median(versionMs.slice(1).map((x) => x.ms))),
      bootsMs: starts.map((x) => (x.ok ? r1(x.ms) : null)),
      medianMs: r1(median(starts.filter((x) => x.ok).map((x) => x.ms))),
    };
    console.log(JSON.stringify(boots, null, 2));
    if (OUT) fs.writeFileSync(path.resolve(OUT), JSON.stringify(boots, null, 2) + "\n");
    return;
  }

  const live = await interactive();
  const off = await mouseOffSession();

  const answer = {
    label: LABEL,
    host: process.platform === "win32" ? "windows" : "android-termux",
    node: process.version,
    backend: BACKEND,
    provider: PROVIDER,
    terminal: { cols: COLS, rows: ROWS },
    bin: BIN,
    builtAt: (() => {
      try { return JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), ".build-meta.json"), "utf8")); } catch { return null; }
    })(),
    startup: {
      versionFirstMs: r1(versionMs[0]?.ms),
      versionWarmMsMedian: r1(median(versionMs.slice(1).map((x) => x.ms))),
      cockpitFirstMs: r1(starts[0]?.ms),
      cockpitWarmMsMedian: r1(median(warm)),
      cockpitWarmSamplesMs: warm.map(r1),
      allBooted: starts.every((x) => x.ok),
    },
    ...live,
    mouseOff: off,
  };
  const text = JSON.stringify(answer, null, 2);
  console.log(text);
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(path.resolve(OUT), text + "\n");
  }
}

main()
  .then(() => { fixture?.kill(); process.exit(0); })
  .catch((err) => {
    console.error("MEASURE ERROR", err?.stack ?? err);
    fixture?.kill();
    process.exit(1);
  });
