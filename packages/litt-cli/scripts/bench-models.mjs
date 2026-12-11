/**
 * Benchmark INSTALLED local models — accuracy, latency, tool-use reliability.
 *
 *   node packages/litt-cli/scripts/bench-models.mjs [--models a,b] [--repeat 2]
 *
 * Rules:
 *   - Local Ollama only (OLLAMA_BASE_URL / LITT_OLLAMA_URL, default
 *     127.0.0.1:11434). No cloud calls, no paid inference.
 *   - Never pulls a model. If /api/tags doesn't list it, it is skipped.
 *   - Bounded: per-request timeout, num_predict cap, sequential requests.
 *
 * Three probes per model:
 *   1. instruction — "Reply with exactly: BENCH_OK" (latency + exact match)
 *   2. tool-use — offered three real LiTT tool definitions, asked a question
 *      that needs one; scores (a) a parsable tool call and (b) the right tool
 *   3. reasoning — "17*3" answered with only the number
 *
 * Output: a table on stdout plus a JSON artifact under .litt/scratch/.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const BASE = (process.env.LITT_OLLAMA_URL || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const REPEAT = Number.parseInt(flag("--repeat", "2"), 10) || 2;
const ONLY = flag("--models", "").split(",").map((m) => m.trim()).filter(Boolean);
const TIMEOUT_MS = Number.parseInt(flag("--timeout", "120000"), 10) || 120_000;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "project.inspect_package",
      description: "Read the project's package.json and return its name, version, scripts and dependencies.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "project.status",
      description: "Return git status: branch, changed files and untracked files.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "project.read_file",
      description: "Read a text file from the project by relative path.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
];

async function listModels() {
  const res = await fetch(`${BASE}/api/tags`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Ollama /api/tags -> HTTP ${res.status}`);
  const data = await res.json();
  return (data.models ?? []).map((m) => m.name);
}

async function chat(model, messages, extra = {}) {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      // Match the runtime's request shape. LiTT sends reasoning_effort:none
      // through the OpenAI bridge so thinking builds answer in `content`;
      // the native /api/chat equivalent is think:false. Without it a
      // thinking model puts the whole answer in `thinking`, content is
      // empty, and every probe reads as a capability failure when it is
      // really a probe mismatch (measured on litt-tools:4k and
      // litt-hermes-fast:4k, 2026-12-11).
      think: false,
      options: { temperature: 0, num_predict: 120, ...(extra.options ?? {}) },
      ...(extra.tools ? { tools: extra.tools } : {}),
    }),
  });
  const elapsedMs = Date.now() - started;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const message = data.message ?? {};
  return {
    elapsedMs,
    content: typeof message.content === "string" ? message.content : "",
    toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
    evalCount: data.eval_count ?? null,
    thinking: typeof message.thinking === "string" ? message.thinking : "",
  };
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function runProbes(model) {
  const instruction = [];
  const tools = [];
  const reasoning = [];

  for (let i = 0; i < REPEAT; i += 1) {
    try {
      const r = await chat(model, [
        { role: "system", content: "Follow the instruction exactly. Output nothing else." },
        { role: "user", content: "Reply with exactly: BENCH_OK" },
      ]);
      instruction.push({ ms: r.elapsedMs, ok: r.content.trim() === "BENCH_OK", content: r.content.slice(0, 120) });
    } catch (error) {
      instruction.push({ ms: null, ok: false, error: String(error).slice(0, 120) });
    }

    try {
      const r = await chat(
        model,
        [
          {
            role: "system",
            content:
              "You are a coding agent. When a tool is needed, respond with a single JSON object: " +
              '{"tool":"<tool id>","args":{...}} — no prose.',
          },
          { role: "user", content: "Which npm package name and version is this project? Use a tool." },
        ],
        { tools: TOOLS },
      );
      const native = r.toolCalls[0]?.function?.name ?? null;
      const parsed = extractJson(r.content);
      const chosen = native ?? (typeof parsed?.tool === "string" ? parsed.tool : null);
      tools.push({
        ms: r.elapsedMs,
        native: !!native,
        parsable: chosen !== null,
        chosen,
        correct: chosen === "project.inspect_package",
        content: r.content.slice(0, 200),
      });
    } catch (error) {
      tools.push({ ms: null, native: false, parsable: false, chosen: null, correct: false, error: String(error).slice(0, 120) });
    }

    try {
      const r = await chat(model, [
        { role: "system", content: "Answer with only the number. No words." },
        { role: "user", content: "17*3" },
      ]);
      const digits = r.content.replace(/[^0-9]/g, "");
      reasoning.push({ ms: r.elapsedMs, ok: digits.includes("51"), content: r.content.slice(0, 120) });
    } catch (error) {
      reasoning.push({ ms: null, ok: false, error: String(error).slice(0, 120) });
    }
  }

  const median = (values) => {
    const nums = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
    if (!nums.length) return null;
    return nums[Math.floor(nums.length / 2)];
  };
  const rate = (list, key) => (list.length ? list.filter((x) => x[key]).length / list.length : 0);

  return {
    model,
    instruction: {
      medianMs: median(instruction.map((x) => x.ms)),
      exactRate: rate(instruction, "ok"),
      runs: instruction,
    },
    toolUse: {
      medianMs: median(tools.map((x) => x.ms)),
      parsableRate: rate(tools, "parsable"),
      correctRate: rate(tools, "correct"),
      nativeRate: rate(tools, "native"),
      runs: tools,
    },
    reasoning: {
      medianMs: median(reasoning.map((x) => x.ms)),
      correctRate: rate(reasoning, "ok"),
      runs: reasoning,
    },
  };
}

function pct(value) {
  return `${Math.round(value * 100)}%`.padStart(4);
}
function ms(value) {
  return value === null ? "   -" : `${Math.round(value)}ms`.padStart(7);
}

async function main() {
  const installed = await listModels();
  const targets = (ONLY.length ? ONLY : installed).filter((m) => installed.includes(m));
  const skipped = (ONLY.length ? ONLY : []).filter((m) => !installed.includes(m));

  console.log(`Ollama: ${BASE}`);
  console.log(`Installed: ${installed.join(", ")}`);
  if (skipped.length) console.log(`Skipped (not installed, never downloaded): ${skipped.join(", ")}`);
  console.log(`Repeat: ${REPEAT}  |  timeout: ${TIMEOUT_MS}ms\n`);

  const results = [];
  for (const model of targets) {
    process.stdout.write(`benchmarking ${model} ... `);
    const result = await runProbes(model);
    results.push(result);
    console.log(
      `instr ${pct(result.instruction.exactRate)} @ ${ms(result.instruction.medianMs)} | ` +
        `tool ${pct(result.toolUse.correctRate)} (parsable ${pct(result.toolUse.parsableRate)}) @ ${ms(result.toolUse.medianMs)} | ` +
        `reason ${pct(result.reasoning.correctRate)} @ ${ms(result.reasoning.medianMs)}`,
    );
  }

  const header = ["model", "instr", "instr ms", "tool", "parsable", "tool ms", "reason"];
  console.log(`\n${header.map((h) => h.padEnd(24)).join("")}`);
  for (const r of results) {
    console.log(
      [
        r.model,
        pct(r.instruction.exactRate),
        ms(r.instruction.medianMs),
        pct(r.toolUse.correctRate),
        pct(r.toolUse.parsableRate),
        ms(r.toolUse.medianMs),
        pct(r.reasoning.correctRate),
      ]
        .map((v) => String(v).padEnd(24))
        .join(""),
    );
  }

  const outDir = join(process.cwd(), ".litt", "scratch");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, `model-benchmark-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(
    outPath,
    `${JSON.stringify({ base: BASE, repeat: REPEAT, generatedAt: new Date().toISOString(), results }, null, 2)}\n`,
  );
  console.log(`\nartifact: ${outPath}`);
}

main().catch((error) => {
  console.error(`benchmark failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
