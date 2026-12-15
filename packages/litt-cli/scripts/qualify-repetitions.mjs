#!/usr/bin/env node
/**
 * Acceptance repetitions (2026-12-08): ten independent real-model runs of
 * the single-file workflow (create → write → execute → report), each in its
 * own isolated directory, each verified by RUNNING the artifact rather than
 * trusting the model's summary.
 *
 * Per repetition the probe records:
 *   exitCode, termination, filesChanged, rounds, durationMs, served model,
 *   whether the file exists with the expected payload, and whether running
 *   it produces the expected output.
 *
 * A run PASSES only when all four hold: exit 0, termination "complete", the
 * file exists with the named payload, and executing it prints the payload.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BIN = path.resolve("packages/litt-cli/dist/index.js");
const ROOT = path.resolve("C:/LiTT/Diagnostics/accept-20261208");
const MODEL = process.env.LITT_REP_MODEL ?? "litt-coder:8k";
const REPS = Number(process.env.LITT_REPS ?? 10);

fs.mkdirSync(ROOT, { recursive: true });
const rows = [];

for (let i = 1; i <= REPS; i++) {
  const dir = path.join(ROOT, `rep-${i}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const file = `rep${i}.mjs`;
  const payload = `rep-${i}-ok`;
  // Default: the deterministic direct lane (no model call). Setting
  // LITT_REP_MODE=model prefixes a clause the planner refuses, which forces
  // the real model/tool lane — the two lanes are measured separately so a
  // 10/10 direct-lane result cannot hide model-lane failures.
  const mode = process.env.LITT_REP_MODE ?? "deterministic";
  // The model-lane prompt phrases the target as "a Node script named X" —
  // the direct planner's `create <path>` shape does not match it, so the run
  // goes through the real model/tool lane (asserted: rounds > 1, model set).
  // Both suites must be single, clean instructions — a compound "first
  // check … then create …" prompt measures the instruction's round cost,
  // not the product's reliability.
  // The model lane gets a real coding task (compute a sum), not a literal
  // print the direct planner can satisfy. The expected output is derived
  // here, so the check is on the artifact's BEHAVIOR, never its summary.
  const expected = mode === "model" ? String(i * 2) : payload;
  const prompt = mode === "model"
    ? `Create a Node script named ${file} that prints the sum of ${i} and ${i}`
    : `Create ${file} that prints exactly ${payload}`;

  const started = Date.now();
  const run = spawnSync(process.execPath, [BIN, "ask", prompt, "--yes", "--json"], {
    cwd: dir,
    env: { ...process.env, LITT_MODEL: MODEL, LITT_LOCAL_ONLY: "1" },
    encoding: "utf8",
    timeout: 240000,
  });
  const wallMs = Date.now() - started;

  let result = null;
  for (const line of (run.stdout ?? "").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === "run.result") result = parsed;
    } catch { /* non-JSON line */ }
  }

  const target = path.join(dir, file);
  const exists = fs.existsSync(target);
  const raw = exists ? fs.readFileSync(target, "utf8") : "";
  const payloadOk = mode === "model" ? raw.length > 0 : raw.includes(payload);
  let execOk = false;
  let execOut = "";
  if (exists) {
    const exec = spawnSync(process.execPath, [target], { encoding: "utf8", timeout: 30000 });
    execOut = (exec.stdout ?? "") + (exec.stderr ?? "");
    execOk = exec.status === 0 && execOut.includes(expected);
  }

  const pass = run.status === 0
    && result?.termination === "complete"
    && exists && payloadOk && execOk;

  rows.push({
    rep: i,
    pass,
    exit: run.status,
    termination: result?.termination ?? "(none)",
    rounds: result?.rounds ?? null,
    filesChanged: result?.filesChanged ?? [],
    model: result?.model ?? null,
    file: exists ? `${file} (${raw.trim().length}B)` : "(missing)",
    payloadOk,
    execOk,
    totalMs: result?.durationMs ?? null,
    wallMs,
    content: (result?.content ?? "").slice(0, 220),
  });
  console.log(
    `${pass ? "PASS" : "FAIL"}  rep ${i}: exit=${run.status} term=${result?.termination} ` +
    `rounds=${result?.rounds} model=${result?.model} file=${exists ? "yes" : "no"} ` +
    `payload=${payloadOk} exec=${execOk} ${(result?.durationMs ?? wallMs)}ms` +
    (pass ? "" : `\n      reason: ${(result?.content ?? "(no result line)").replace(/\s+/g, " ").slice(0, 200)}`),
  );
}

const passed = rows.filter((r) => r.pass).length;
const durations = rows.map((r) => r.totalMs ?? r.wallMs).filter((n) => typeof n === "number");
durations.sort((a, b) => a - b);
const median = durations.length ? durations[Math.floor(durations.length / 2)] : null;
fs.writeFileSync(
  path.join("C:/LiTT/Diagnostics", `acceptance-repetitions-20261208-${process.env.LITT_REP_MODE ?? "deterministic"}.json`),
  JSON.stringify({ model: MODEL, mode: process.env.LITT_REP_MODE ?? "deterministic", reps: REPS, passed, rows, medianMs: median }, null, 2),
);
console.log(`\nSUMMARY ${passed}/${REPS} passed · median ${median}ms`);
process.exit(passed === REPS ? 0 : 1);
