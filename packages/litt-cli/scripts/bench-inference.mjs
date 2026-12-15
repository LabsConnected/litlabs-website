#!/usr/bin/env node
/**
 * Inference benchmark: direct Ollama vs LiTT.
 *
 * Direct side: /api/chat with streaming, so time-to-first-token is real.
 * LiTT side: `litt ask --json` with the same model pinned, measuring wall
 * time end to end (routing + agent loop + answer). It is labelled
 * "end-to-end", not "model-only", because the CLI is not a bare client.
 *
 * Usage:
 *   node scripts/bench-inference.mjs [model] [runs]
 */
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

const MODEL = process.argv[2] || "litt-opencode:8k";
const RUNS = Number.parseInt(process.argv[3] || "2", 10);
const BASE = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const PROMPT =
  "In one short paragraph, explain what a terminal multiplexer is and why a developer would use one.";

async function directOnce() {
  const t0 = performance.now();
  let ttft = null;
  let text = "";
  let stats = null;
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      options: { temperature: 0, num_predict: 160 },
      messages: [{ role: "user", content: PROMPT }],
    }),
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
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
      if (ttft === null && j.message?.content) ttft = performance.now() - t0;
      if (j.message?.content) text += j.message.content;
      if (j.done) stats = j;
    }
  }
  const total = performance.now() - t0;
  return {
    ttftMs: ttft,
    totalMs: total,
    genTokens: stats?.eval_count ?? null,
    genTokPerSec: stats?.eval_duration ? stats.eval_count / (stats.eval_duration / 1e9) : null,
    promptTokens: stats?.prompt_eval_count ?? null,
    promptTokPerSec: stats?.prompt_eval_duration
      ? stats.prompt_eval_count / (stats.prompt_eval_duration / 1e9)
      : null,
    loadMs: stats?.load_duration ? stats.load_duration / 1e6 : null,
    chars: text.length,
  };
}

function littOnce() {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, ["dist/index.js", "ask", PROMPT, "--json"], {
      env: { ...process.env, LITT_MODEL: MODEL, LITT_LOCAL_ONLY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ wallMs: performance.now() - t0, code, bytes: out.length, stderr: err.slice(-300) });
    });
  });
}

function fmt(v, digits = 0) {
  return v == null ? "n/a" : Number(v).toFixed(digits);
}

const report = [];
report.push(`model=${MODEL} runs=${RUNS} prompt=${PROMPT.length} chars`);

for (let i = 1; i <= RUNS; i++) {
  const d = await directOnce();
  report.push(
    `direct run ${i}: ttft=${fmt(d.ttftMs)}ms total=${fmt(d.totalMs)}ms ` +
    `gen=${fmt(d.genTokPerSec, 1)} tok/s prompt=${fmt(d.promptTokPerSec, 1)} tok/s ` +
    `gen_tokens=${d.genTokens} load=${fmt(d.loadMs)}ms chars=${d.chars}`,
  );
}

for (let i = 1; i <= RUNS; i++) {
  const l = await littOnce();
  report.push(
    `litt run ${i}: wall=${fmt(l.wallMs)}ms exit=${l.code} bytes=${l.bytes}` +
    (l.stderr ? ` stderr=${JSON.stringify(l.stderr)}` : ""),
  );
}

console.log(report.join("\n"));
