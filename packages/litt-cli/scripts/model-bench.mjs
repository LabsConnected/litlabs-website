#!/usr/bin/env node
/**
 * Existing-model benchmark (no downloads, local daemon only).
 *
 * For every installed builder-class model:
 *   - unload it, then time a COLD request (includes weight load)
 *   - time a WARM request (same prompt, model resident)
 *   - record first-token latency, generation tokens/s, CPU/GPU split,
 *     VRAM/RAM footprint and a tiny accuracy/tool check
 *
 * Usage: node scripts/model-bench.mjs [--models a,b,c] [--out file.md]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const BASE = process.env.OLLAMA_BASE ?? "http://127.0.0.1:11434";
const MODELS = (process.env.BENCH_MODELS ??
  "litt-hermes-fast:4k,litt-coder:8k,litt-coder:16k,litt-builder:8k,litt-opencode:8k").split(",");
const OUT = process.env.BENCH_OUT ?? "bench-results.md";
const PROMPT = "Answer in one short sentence: why does a terminal redraw flicker when the frame exceeds the viewport?";
const NUM_PREDICT = 96;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} ${res.status}: ${await res.text()}`);
  return res;
}

async function chat(model, prompt, stream) {
  const started = Date.now();
  const res = await post("/api/chat", {
    model,
    messages: [{ role: "user", content: prompt }],
    stream,
    options: { num_predict: NUM_PREDICT, temperature: 0 },
    keep_alive: "5m",
  });
  if (!stream) {
    const j = await res.json();
    return { wallMs: Date.now() - started, ...j };
  }
  // Streaming: measure time to first content chunk, then total.
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let first = null;
  let text = "";
  let final = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const o = JSON.parse(line);
      if (o.message?.content) {
        if (first === null) first = Date.now() - started;
        text += o.message.content;
      }
      if (o.done) final = o;
    }
  }
  return { wallMs: Date.now() - started, firstTokenMs: first, text, final };
}

function psLine(model) {
  try {
    const out = execFileSync("ollama", ["ps"], { encoding: "utf8", timeout: 15000 });
    const row = out.split("\n").find((l) => l.startsWith(model));
    return row ? row.replace(/\s+/g, " ").trim() : null;
  } catch {
    return null;
  }
}

function vram() {
  try {
    const out = execFileSync(
      "nvidia-smi",
      ["--query-gpu=memory.used", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 10000 },
    ).trim();
    return Number(out.split("\n")[0]);
  } catch {
    return null;
  }
}

async function unload(model) {
  await post("/api/generate", { model, keep_alive: 0, prompt: "" }).then((r) => r.text());
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    if (!psLine(model)) return;
  }
}

// ── Tiny accuracy/tool checks (deterministic, cheap) ──────────────────
const CHECKS = [
  { name: "arithmetic", prompt: "Reply with only the number: 37 * 3", expect: (t) => /(^|\D)111(\D|$)/.test(t) },
  { name: "instruction", prompt: "Reply with only the word: pong", expect: (t) => /pong/i.test(t) },
  { name: "structure", prompt: "Reply with JSON only: {\"ok\":true}", expect: (t) => /\{\s*"ok"\s*:\s*true\s*\}/.test(t) },
];
async function toolCheck(model) {
  try {
    const res = await post("/api/chat", {
      model,
      messages: [{ role: "user", content: "What is the current directory? Use the run_terminal_command tool." }],
      stream: false,
      tools: [{
        type: "function",
        function: {
          name: "run_terminal_command",
          description: "Run a shell command",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
      }],
      options: { temperature: 0, num_predict: 128 },
      keep_alive: "5m",
    });
    const j = await res.json();
    const calls = j.message?.tool_calls ?? [];
    return { called: calls.length > 0, name: calls[0]?.function?.name ?? null, args: calls[0]?.function?.arguments ?? null };
  } catch (e) {
    return { called: false, error: String(e.message ?? e) };
  }
}

async function main() {
  const rows = [];
  for (const model of MODELS) {
    const before = vram();
    await unload(model);
    const cold = await chat(model, PROMPT, true);
    const ps = psLine(model);
    const afterVram = vram();
    const warm = await chat(model, PROMPT, true);
    const psWarm = psLine(model);
    const checks = [];
    for (const c of CHECKS) {
      const r = await chat(model, c.prompt, false);
      checks.push({ name: c.name, ok: c.expect(r.message?.content ?? "") });
    }
    const tool = await toolCheck(model);
    const row = {
      model,
      cold: {
        wallMs: cold.wallMs,
        firstTokenMs: cold.firstTokenMs,
        loadMs: Math.round((cold.final?.load_duration ?? 0) / 1e6),
        promptTokens: cold.final?.prompt_eval_count ?? null,
        evalTokens: cold.final?.eval_count ?? null,
        evalMs: Math.round((cold.final?.eval_duration ?? 0) / 1e6),
        tokPerSec: cold.final?.eval_count ? +(cold.final.eval_count / ((cold.final.eval_duration ?? 1) / 1e9)).toFixed(1) : null,
      },
      warm: {
        wallMs: warm.wallMs,
        firstTokenMs: warm.firstTokenMs,
        loadMs: Math.round((warm.final?.load_duration ?? 0) / 1e6),
        promptTokens: warm.final?.prompt_eval_count ?? null,
        evalTokens: warm.final?.eval_count ?? null,
        evalMs: Math.round((warm.final?.eval_duration ?? 0) / 1e6),
        tokPerSec: warm.final?.eval_count ? +(warm.final.eval_count / ((warm.final.eval_duration ?? 1) / 1e9)).toFixed(1) : null,
      },
      ps,
      psWarm,
      vramBeforeMb: before,
      vramAfterMb: afterVram,
      accuracy: checks,
      tool,
    };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  const md = [];
  md.push(`# Existing-model benchmark (${new Date().toISOString()})`, "");
  md.push("| model | cold wall | cold TTFT | cold load | warm TTFT | tok/s (warm) | processor/context | VRAM used | accuracy | tool call |");
  md.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const acc = r.accuracy.filter((c) => c.ok).length + "/" + r.accuracy.length;
    md.push(
      `| ${r.model} | ${r.cold.wallMs} ms | ${r.cold.firstTokenMs ?? "?"} ms | ${r.cold.loadMs} ms | ${r.warm.firstTokenMs ?? "?"} ms | ${r.warm.tokPerSec ?? "?"} | ${(r.psWarm ?? r.ps ?? "n/a").replace(/\|/g, "/")} | ${r.vramAfterMb ?? "?"} MiB | ${acc} | ${r.tool.called ? "yes (" + r.tool.name + ")" : "no"} |`,
    );
  }
  md.push("", "## Raw", "```json", JSON.stringify(rows, null, 2), "```", "");
  fs.writeFileSync(OUT, md.join("\n"));
  console.log(`wrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
