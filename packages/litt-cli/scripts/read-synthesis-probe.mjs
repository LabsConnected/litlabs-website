#!/usr/bin/env node
/**
 * READ-SYNTHESIS LATENCY PROBE — boots the built TUI in a ConPTY, sends
 * "what framework is this", and captures LITT_DIAG/LITT_PERF stderr plus
 * the raw Ollama request timing so we can isolate WHERE the stall is:
 * load-gate, fetch, prompt-eval, or generation.
 *
 * Usage: node scripts/read-synthesis-probe.mjs [seconds]
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const WAIT_S = Number(process.argv[2] ?? 90);
const PROMPT = process.argv[3] ?? "what framework is this";
const COLS = 120, ROWS = 30;

const env = { ...process.env };
for (const k of ["LITT_TERMINAL_URL","LITT_CLERK_TOKEN","LITT_CLERK_ISSUER","LITT_CLERK_OAUTH_CLIENT_ID","OPENROUTER_API_KEY","OPENAI_API_KEY","GROQ_API_KEY","LITT_MODE"]) delete env[k];
env.TERM = "xterm-256color"; env.COLORTERM = "truecolor";
env.LITT_DIAG = "1"; env.LITT_PERF = "1";

const child = pty.spawn(process.execPath, ["dist/index.js"], {
  name: "xterm-256color", cols: COLS, rows: ROWS, cwd: cliRoot, env, useConpty: true,
});
let out = "";
child.onData((d) => { out += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Also poll Ollama /api/ps to see if a request is actually in-flight.
async function ollamaPs() {
  try {
    const r = await fetch("http://localhost:11434/api/ps");
    const j = await r.json();
    return (j.models ?? []).map((m) => `${m.name} cpu=${m.size_vram ? "gpu" : "cpu?"} ctx=${m.context_length}`).join(" | ");
  } catch (e) { return "ps-fail:" + e.message; }
}

await sleep(6000); // boot
console.log("=== OLLAMA PS (pre-prompt) ===", await ollamaPs());
child.write(PROMPT);
await sleep(300);
child.write("\r");
const t0 = Date.now();
while (Date.now() - t0 < WAIT_S * 1000) {
  await sleep(5000);
  const el = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`--- t+${el}s ps: ${await ollamaPs()}`);
  const tail = out.slice(-3000);
  if (/finalize|complete|error|Error/.test(tail)) { /* keep polling anyway */ }
}
console.log("=== DIAG/PERF LINES ===");
const lines = out.split("\n").filter((l) => /litt-diag|LiTT PERF|counts:|model_rounds|tool_calls|first_token|synthesis|FETCH/.test(l));
console.log(lines.join("\n") || "(none)");
console.log("=== RAW TAIL 4000 ===\n" + out.slice(-4000));
try { child.kill(); } catch {}
process.exit(0);
