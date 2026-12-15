#!/usr/bin/env node
/**
 * Qualify every installed local model against one identical prompt.
 *
 * Per model: unload, load by request, record TTFT, prompt/gen tok/s, total,
 * model load time, peak VRAM (nvidia-smi), peak Ollama RSS (PowerShell), and
 * the GPU/CPU split reported by /api/ps (size_vram / size).
 *
 * Writes JSON + a markdown table to C:\LiTT\Diagnostics.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import fs from "node:fs";

const run = promisify(execFile);
const BASE = "http://127.0.0.1:11434";
const OUT = "C:/LiTT/Diagnostics/model-qualification-20261208.json";
const PROMPT =
  "List three practical uses of a terminal multiplexer. One short sentence each, no preamble.";
const NUM_PREDICT = 96;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ps() {
  const res = await fetch(`${BASE}/api/ps`);
  return (await res.json()).models ?? [];
}

async function unload(model) {
  // `ollama stop` really evicts; the empty-prompt keep_alive:0 request did
  // not, which made the first run's load times and VRAM readings include the
  // previous model.
  await run("ollama", ["stop", model]).catch(() => {});
  for (let i = 0; i < 40; i++) {
    const loaded = await ps();
    if (!loaded.some((m) => m.name === model || m.model === model)) {
      await sleep(400);
      return;
    }
    await sleep(250);
  }
}

async function gpu() {
  try {
    const { stdout } = await run("nvidia-smi", [
      "--query-gpu=utilization.gpu,memory.used",
      "--format=csv,noheader,nounits",
    ]);
    const [u, v] = stdout.trim().split(",").map((s) => Number(s.trim()));
    return { util: u, vram: v };
  } catch {
    return { util: 0, vram: 0 };
  }
}

async function sampleSystem() {
  try {
    const { stdout } = await run("powershell.exe", [
      "-NoProfile",
      "-Command",
      "$p=Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'ollama|llama' };" +
        "$r=($p | Measure-Object WorkingSetSize -Sum).Sum;" +
        "$o=Get-CimInstance Win32_OperatingSystem;" +
        "$used=($o.TotalVisibleMemorySize-$o.FreePhysicalMemory)/1024;" +
        "\"$([int]($r/1MB)) $([int]$used)\"",
    ]);
    const [rss, used] = stdout.trim().split(/\s+/).map(Number);
    return { rss, used };
  } catch {
    return { rss: 0, used: 0 };
  }
}

async function one(model) {
  await unload(model);
  const baselineSystem = (await sampleSystem()).used;
  const peaks = { gpuUtil: 0, vram: 0, rss: 0, systemUsed: 0 };
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const [g, sys] = await Promise.all([gpu(), sampleSystem()]);
      peaks.gpuUtil = Math.max(peaks.gpuUtil, g.util);
      peaks.vram = Math.max(peaks.vram, g.vram);
      peaks.rss = Math.max(peaks.rss, sys.rss);
      peaks.systemUsed = Math.max(peaks.systemUsed, sys.used);
      await sleep(900);
    }
  })();

  const t0 = performance.now();
  let ttft = null;
  let text = "";
  let thinking = "";
  let stats = null;
  let split = null;
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: true,
      keep_alive: "5m",
      options: { temperature: 0, seed: 42, num_predict: NUM_PREDICT },
      messages: [{ role: "user", content: PROMPT }],
    }),
  });
  if (!res.ok) throw new Error(`${model}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (ttft === null && (j.message?.content || j.message?.thinking)) {
        ttft = performance.now() - t0;
        const loaded = await ps();
        const m = loaded.find((x) => x.name === model || x.model === model);
        if (m) split = { size: m.size, vram: m.size_vram, processor: m.processor };
      }
      if (j.message?.content) text += j.message.content;
      if (j.message?.thinking) thinking += j.message.thinking;
      if (j.done) stats = j;
    }
  }
  const total = performance.now() - t0;
  stop = true;
  await sampler;
  if (!split) {
    const m = (await ps()).find((x) => x.name === model || x.model === model);
    if (m) split = { size: m.size, vram: m.size_vram, processor: m.processor };
  }

  return {
    model,
    ttftMs: ttft,
    totalMs: total,
    loadMs: stats?.load_duration ? stats.load_duration / 1e6 : null,
    promptTokens: stats?.prompt_eval_count ?? null,
    promptTokPerSec: stats?.prompt_eval_duration
      ? stats.prompt_eval_count / (stats.prompt_eval_duration / 1e9)
      : null,
    genTokens: stats?.eval_count ?? null,
    genTokPerSec: stats?.eval_duration
      ? stats.eval_count / (stats.eval_duration / 1e9)
      : null,
    peakGpuUtil: peaks.gpuUtil,
    peakVramMiB: peaks.vram,
    peakOllamaRssMiB: Math.round(peaks.rss),
    baselineSystemUsedMiB: Math.round(baselineSystem),
    peakSystemUsedMiB: Math.round(peaks.systemUsed),
    systemUsedDeltaMiB: Math.round(peaks.systemUsed - baselineSystem),
    gpuLayersPct: split ? Math.round((split.vram / split.size) * 100) : null,
    processor: split?.processor ?? null,
    chars: text.length,
    thinkingChars: thinking.length,
    sample: (text || thinking).slice(0, 120).replace(/\s+/g, " "),
  };
}

const tags = await (await fetch(`${BASE}/api/tags`)).json();
const models = tags.models.map((m) => m.name).sort();
const results = [];
for (const m of models) {
  process.stderr.write(`[qualify] ${m} ... `);
  try {
    const r = await one(m);
    results.push(r);
    process.stderr.write(`ok ${r.genTokPerSec?.toFixed(1)} tok/s\n`);
  } catch (e) {
    results.push({ model: m, error: String(e) });
    process.stderr.write(`FAIL ${e}\n`);
  }
  await unload(m);
}
fs.mkdirSync("C:/LiTT/Diagnostics", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ prompt: PROMPT, numPredict: NUM_PREDICT, results }, null, 2));
console.log("\n| Model | TTFT ms | Total s | Load ms | Gen tok/s | Prompt tok/s | Tokens | VRAM MiB | Runner RSS MiB | RAM delta MiB | GPU layers | Content chars |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of results) {
  if (r.error) { console.log(`| ${r.model} | ERROR: ${r.error} | | | | | | | | |`); continue; }
  console.log(
    `| ${r.model} | ${r.ttftMs?.toFixed(0)} | ${(r.totalMs / 1000).toFixed(1)} | ${r.loadMs?.toFixed(0)} | ` +
    `${r.genTokPerSec?.toFixed(1)} | ${r.promptTokPerSec?.toFixed(1)} | ${r.genTokens} | ` +
    `${r.peakVramMiB} | ${r.peakOllamaRssMiB} | ${r.systemUsedDeltaMiB} | ${r.gpuLayersPct ?? "?"}% | ${r.chars} |`,
  );
}
console.log(`\nJSON: ${OUT}`);
