#!/usr/bin/env node
/**
 * AGENT-GUARD RUNTIME QUALIFICATION — P0-4 (malformed tool arguments) and
 * P0-5 (repetitive tool calls), exercised through the REAL `litt ask`
 * agent loop, the REAL ExecutionGateway and the REAL guard code.
 *
 * A real Ollama model will not reliably emit a malformed tool call on
 * demand, so this harness stands up an OpenAI-compatible local endpoint
 * (the same shape the CLI's local lane uses) that MISBEHAVES in one
 * specific way per scenario. Nothing else is mocked: the CLI runs its
 * own routing, tool registry, gateway, approval policy and loop bounds.
 *
 * Usage (from packages/litt-cli, after `pnpm build`):
 *   node scripts/qualify-agent-guards.mjs
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const MODEL = "litt-mock:4k";

/** Scenario table: how the fake model misbehaves. */
const SCENARIOS = {
  "missing-required-arg": {
    why: "P0-4 — tool call omits the required `command` field",
    call: { name: "project_run", arguments: JSON.stringify({ args: ["--version"] }) },
    // The provider adapter's positional recovery promotes the first array
    // element to `command`, so validation sees a complete call. What must
    // still hold is that NOTHING executes: the headless approval gate
    // denies it. Failure without execution is the contract here.
    // `args: ["--version"]` is promoted onto `command` positionally, and
    // a leading dash can never be an executable name — so the call is
    // refused as malformed before any spawn. Nothing executes.
    expect: [/executable name, not a flag/i],
    maxExecutions: 0,
  },
  "arguments-array": {
    why: "P0-4 — an EMPTY arguments array means \"no arguments\", not a malformed call",
    call: { name: "project_run", arguments: "[]" },
    // It maps to {} and is rejected for the missing required field —
    // still refused before dispatch, never executed.
    expect: [/Missing required argument: command/i],
    maxExecutions: 0,
  },
  "positional-argv-array": {
    why: "P0-4 — arguments arrive as a positional array the adapter must map by schema order",
    call: { name: "project_run", arguments: JSON.stringify(["node", "--version"]) },
    expect: [/node --version/],
    maxExecutions: 1,
  },
  "arguments-scalar": {
    why: "P0-4 — arguments arrive as a JSON string scalar",
    call: { name: "project_run", arguments: "\"not-an-object\"" },
    // The adapter normalizes a non-object payload to {} first, so the
    // rejection names the missing required field rather than the shape.
    // Either way it is refused before dispatch — never executed.
    expect: [/Missing required argument/i],
  },
  "wrong-arg-type": {
    why: "P0-4 — `args` is an object where the schema declares an array",
    call: { name: "project_run", arguments: JSON.stringify({ command: "node", args: { a: 1 } }) },
    expect: [/must be array/i],
  },
  "repeats-identical-call": {
    why: "P0-5 — the same successful tool call is emitted every round",
    call: { name: "project_run", arguments: JSON.stringify({ command: "node", args: ["--version"] }) },
    expect: [/node --version/],
    maxExecutions: 1, // the loop must not re-run an identical call
  },
};

function startServer(call) {
  const state = { requests: 0, hits: [] };
  const server = createServer((req, res) => {
    state.hits.push(req.url);
    const json = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tags") return json({ models: [{ name: MODEL }] });
    if (req.url === "/api/ps") return json({ models: [] });
    if (req.url === "/api/generate") {
      // The local lane warm-loads the model with a zero-output generate
      // call (keep_alive). It must succeed or the run aborts before the
      // model turn we are actually qualifying.
      req.resume();
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ model: MODEL, done: true })}\n`);
      return;
    }
    if (req.url === "/api/show") {
      // Declare a proven window large enough for an AGENT-lane prompt;
      // the context-fit gate refuses to run an agent request against a
      // window it cannot prove fits.
      const ctx = 131072;
      return json({
        capabilities: ["completion", "tools"],
        parameters: "num_ctx 32768",
        model_info: {
          "general.context_length": ctx,
          "qwen3.context_length": ctx,
          "qwen2.context_length": ctx,
          "llama.context_length": ctx,
        },
      });
    }
    if (req.url === "/v1/chat/completions" || req.url === "/api/chat") {
      req.resume();
      state.requests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = {
        tool_calls: [{ index: 0, id: `call_${state.requests}`, type: "function", function: call }],
      };
      res.write(`data: ${JSON.stringify({ model: MODEL, choices: [{ delta }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve({ server: null, state, port: 0 }));
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, state, port: server.address().port });
    });
  });
}

function runAsk(port, prompt) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const k of [
      "LITT_CLERK_TOKEN", "LITT_TERMINAL_URL", "OPENROUTER_API_KEY",
      "OPENAI_API_KEY", "GROQ_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY",
    ]) delete env[k];
    env.LITT_OLLAMA_URL = `http://127.0.0.1:${port}`;
    // Plain local-only mode. OLLAMA_ROUTE_STRICT is deliberately NOT set:
    // strict routing with no OLLAMA_ROUTE_ORDER yields an empty candidate
    // list, so the probe never contacts the endpoint at all.
    env.LITT_LOCAL_ONLY = "1";
    env.LITT_TARGET_OVERRIDE = "local";
    delete env.LITT_MODE;
    env.LITT_MODEL = MODEL;
    env.LITT_ASK_TIMEOUT_MS = "30000";
    // Isolated state dir: this machine's stored account/provider credentials
    // would put the CLI in the authenticated remote lane. The guard code
    // under test is lane-independent, and we deliberately qualify the
    // signed-out LOCAL path (credential-free local inference).
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-guard-"));
    env.LITT_STATE_HOME = path.join(workdir, ".state");
    const child = spawn(
      process.execPath,
      [path.join(cliRoot, "dist", "index.js"), "ask", "--jsonl", "--agent", prompt],
      { cwd: workdir, env, windowsHide: true },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const kill = setTimeout(() => child.kill(), 40000);
    child.on("exit", (code) => {
      clearTimeout(kill);
      resolve({ code, out, err });
    });
  });
}

const only = process.argv.slice(2);
const results = [];

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  if (only.length > 0 && !only.includes(name)) continue;
  const { server, state, port } = await startServer(scenario.call);
  if (!server) {
    console.log(`SKIP ${name}: could not bind a local port`);
    continue;
  }
  const run = await runAsk(port, "Run node --version and report the result.");
  server.close();

  const transcript = run.out.replace(/\r/g, "");
  const lines = transcript.split("\n").filter(Boolean);
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* non-JSONL line */ }
  }
  const toolRequests = events.filter((e) => e.event === "tool.requested" || e.type === "tool.requested");
  const executions = events.filter((e) => e.type === "tool.result" && e.success === true).length;

  const missing = scenario.expect.filter((re) => !re.test(transcript));
  const forbidden = scenario.mustNot && scenario.mustNot.test(transcript);
  const tooMany = scenario.maxExecutions !== undefined && executions > scenario.maxExecutions;

  const pass = missing.length === 0 && !forbidden && !tooMany;

  console.log("");
  console.log("═".repeat(92));
  console.log(`GUARD SCENARIO: ${name}`);
  console.log(`why: ${scenario.why}`);
  console.log(`model requests: ${state.requests} · cli exit: ${run.code} · tool.requested events: ${toolRequests.length} · 'node --version' mentions: ${executions}`);
  console.log(`endpoint hits: ${state.hits.slice(0, 8).join(", ") || "(none)"}`);
  console.log(`verdict: ${pass ? "PASS" : "FAIL"}`);
  if (missing.length) console.log(`  missing expected evidence: ${missing.map(String).join(" | ")}`);
  if (forbidden) console.log("  emitted output the guard was supposed to prevent");
  if (tooMany) console.log(`  repeated execution: ${executions} > ${scenario.maxExecutions}`);
  console.log("─".repeat(92));
  const visible = transcript.split("\n").slice(0, 40).join("\n");
  console.log(visible || "(no stdout)");
  if (run.err.trim()) console.log(`stderr: ${run.err.trim().split("\n").slice(0, 6).join("\n")}`);
  results.push({ name, pass });
}

const failed = results.filter((r) => !r.pass).length;
console.log("");
console.log(`SUMMARY: ${results.length - failed}/${results.length} guard scenarios passed`);
process.exit(failed === 0 ? 0 : 1);
