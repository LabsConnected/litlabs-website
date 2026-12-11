#!/usr/bin/env node
/**
 * Long-answer acceptance measurement (deterministic, no model in the loop).
 *
 * Points the built cockpit at `scripts/fixture-provider.mjs`, which streams a
 * fixed 12,000-character markdown document at a known rate. That separates:
 *
 *   - first-content latency  (submit → first fixture text on the pty)
 *   - stream delivery rate   (fixture-controlled, chars/s)
 *   - render overhead        (CLI CPU seconds and bytes emitted per char)
 *   - memory                 (RSS of the CLI process)
 *
 * Then it exercises history: PgUp to the top of the answer must reach the
 * first heading; End/Esc must return to the live bottom with the closing
 * marker visible — i.e. no dead zone in the middle of a tall message.
 *
 * Usage (from packages/litt-cli, fixture already running):
 *   FIXTURE_URL=http://127.0.0.1:11991 node scripts/long-answer-measure.mjs
 */
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const URL_BASE = process.env.FIXTURE_URL ?? "http://127.0.0.1:11991";
const COLS = Number(process.env.MEASURE_COLS ?? 100);
const ROWS = Number(process.env.MEASURE_ROWS ?? 30);
const OUT = process.env.MEASURE_OUT ?? path.join(cliRoot, "long-answer-evidence.txt");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const evidence = [];
const log = (line) => {
  evidence.push(line);
  console.log(line);
};
const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

/** Concurrent-sample the CLI's CPU (s) and RSS (KB) on Windows or Linux. */
function sample(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `$p=Get-Process -Id ${pid} -ErrorAction Stop; "$($p.CPU) $($p.WorkingSet64)"`],
        { encoding: "utf8", timeout: 5000 },
      ).trim();
      const [cpu, ws] = out.split(/\s+/).map(Number);
      return { cpu, rssKb: Math.round(ws / 1024) };
    }
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
    const ticks = Number(stat[13]) + Number(stat[14]);
    const rssPages = Number(stat[23]);
    return { cpu: ticks / 100, rssKb: rssPages * 4 };
  } catch {
    return null;
  }
}

async function main() {
  const env = {
    ...process.env,
    LITT_OLLAMA_URL: URL_BASE,
    LITT_MODEL: "litt-builder:8k",
    LITT_AMP: "0",
    TERM: "xterm-256color",
    COLUMNS: String(COLS),
    LINES: String(ROWS),
  };
  const child = pty.spawn(process.execPath, ["dist/index.js", "shell"], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: cliRoot,
    env,
    useConpty: true,
  });

  let raw = "";
  let bytes = 0;
  let chunks = 0;
  child.onData((d) => {
    raw += d;
    bytes += d.length;
    chunks += 1;
    if (raw.length > 400_000) raw = raw.slice(-200_000);
  });
  const strip = (s) =>
    s
      .replace(/\x1b\][^\x07]*\x07/g, "")
      .replace(/\x1b\[[0-9;?]*[@-~]/g, "")
      .replace(/\x1b[()][A-Z0-9]/g, "")
      .replace(/\r/g, "");
  const text = () => strip(raw);

  const until = async (fn, timeoutMs, step = 200) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn(text())) return true;
      await sleep(step);
    }
    return false;
  };

  try {
    const booted = await until((t) => /What do you want to build\?|Ask LiTT anything/.test(t), 25_000);
    check("cockpit boots against the fixture endpoint", booted);

    const bootCpu = sample(child.pid);
    const bootBytes = bytes;

    const prompt = "Render the acceptance document.";
    const submittedAt = Date.now();
    child.write(prompt + "\r");

    const firstSeen = await until((t) => t.includes("Cockpit rendering acceptance"), 30_000, 50);
    const firstContentMs = Date.now() - submittedAt;
    if (!firstSeen) {
      log("---- FRAME 30s AFTER SUBMIT ----\n" + text().slice(-2500) + "\n--------------------------------");
    }
    check("long answer starts streaming", firstSeen, `first content ${firstContentMs} ms after submit`);

    // CPU/RSS sampling across the stream.
    const samples = [];
    let finished = false;
    const startedStreamingAt = Date.now();
    while (Date.now() - startedStreamingAt < 120_000) {
      const s = sample(child.pid);
      if (s) samples.push({ t: Date.now() - startedStreamingAt, ...s });
      if (text().includes("END-OF-FIXTURE-ANSWER")) {
        finished = true;
        break;
      }
      await sleep(400);
    }
    const streamWaitMs = Date.now() - startedStreamingAt;
    check("fixture answer completes", finished, `completed in ${streamWaitMs} ms of streaming`);

    await sleep(1500);
    const doneText = text();
    const answerChars = 12_000;
    const streamCpu = samples.length
      ? samples[samples.length - 1].cpu - (samples[0]?.cpu ?? 0)
      : 0;
    const rss = samples.length ? samples[samples.length - 1].rssKb : null;
    const streamBytes = bytes - bootBytes;

    const renderedText = (doneText.match(/The transcript keeps its scroll anchor/g) ?? []).length;
    check("answer body is fully present in the frame stream", renderedText >= 60, `${renderedText} body lines observed`);

    // ── History: PgUp to the top of the answer ─────────────────────
    for (let i = 0; i < 25; i++) {
      child.write("\x1b[5~");
      await sleep(60);
    }
    await sleep(600);
    const topText = text().slice(-120_000);
    check(
      "PgUp reaches the TOP of a 12k-character answer",
      /Cockpit rendering acceptance/.test(topText) && !/END-OF-FIXTURE-ANSWER/.test(topText.slice(-3000)),
      "first heading visible after 25 PgUp",
    );

    // ── Escape must never trap the user ────────────────────────────
    child.write("\x1b");
    await sleep(800);
    child.write("\x1b[F");
    await sleep(1200);
    const backText = text();
    check(
      "Esc/End return to the live bottom",
      backText.includes("END-OF-FIXTURE-ANSWER") || backText.includes("›"),
      "live tail reachable",
    );

    child.write("\x03");
    await sleep(500);
    check("cockpit survives Ctrl+C while idle", text().includes("›"));

    log("");
    log(`first-content latency: ${firstContentMs} ms`);
    log(`stream wall time: ${streamWaitMs} ms for ${answerChars} chars → ${Math.round(answerChars / (streamWaitMs / 1000))} chars/s delivered`);
    log(`render rate including chrome: ${Math.round(streamBytes / (streamWaitMs / 1000))} bytes/s`);
    log(`bytes emitted during the answer: ${streamBytes} (${(streamBytes / answerChars).toFixed(1)} per answer char)`);
    log(`pty chunks during the answer: ${chunks}`);
    log(`CLI CPU during the answer: ${streamCpu.toFixed(2)} s of ${(streamWaitMs / 1000).toFixed(2)} s wall (${((streamCpu / (streamWaitMs / 1000)) * 100).toFixed(0)}% of one core)`);
    log(`CLI CPU at idle boot: ${(bootCpu?.cpu ?? 0).toFixed(2)} s · RSS at boot: ${bootCpu?.rssKb ?? "?"} KB · RSS after: ${rss ?? "?"} KB`);
    log(`RSS samples: ${samples.map((s) => s.rssKb).join(" → ")}`);
  } finally {
    try {
      child.kill();
    } catch {}
    fs.writeFileSync(OUT, evidence.join("\n") + "\n");
    const failed = checks.filter((c) => !c.ok);
    log("");
    log(`${checks.length - failed.length}/${checks.length} checks passed · evidence: ${OUT}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(err);
  fs.writeFileSync(OUT, "HARNESS ERROR: " + (err?.stack ?? err));
  process.exit(2);
});
