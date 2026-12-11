#!/usr/bin/env node
/**
 * Deterministic local model fixture (no network, no dependencies).
 *
 * Why this exists: measuring "can the cockpit render and scroll a long
 * answer" against a 4B model at ~12 chars/s takes ten minutes and makes
 * every run different. This server answers like an Ollama daemon, but the
 * body is a fixed, reproducible 12,000-character markdown document emitted
 * in chunks at a controlled rate — so first-token latency, tokens/sec,
 * render overhead and CPU/RSS can be measured independently.
 *
 * It answers BOTH wire formats the CLI can choose:
 *   - OpenAI-compatible: POST /v1/chat/completions  (SSE) ← Ollama lane
 *   - Native Ollama:      POST /api/chat            (NDJSON)
 *   - GET /api/tags, /api/ps, POST /api/generate    (probes/warm-up)
 *
 * Usage:
 *   node scripts/fixture-provider.mjs [--port 11999] [--chunk 40] [--gap 20]
 *                                     [--first 800] [--log file]
 */
import { createServer } from "node:http";
import { writeFileSync, appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(arg("port", 11999));
const CHUNK = Number(arg("chunk", 40));
const GAP_MS = Number(arg("gap", 20));
const FIRST_MS = Number(arg("first", 800));
const LOG = arg("log", "");

/** The fixture answer: 12,000 characters of realistic markdown. */
function buildAnswer() {
  const parts = [];
  parts.push("# Cockpit rendering acceptance\n\n");
  parts.push(
    "This response is generated deterministically so that latency and render\n" +
      "behaviour can be compared between runs without a model in the loop.\n\n",
  );
  parts.push("## Rendering targets\n\n");
  parts.push("| surface | target | measured by |\n");
  parts.push("| --- | --- | --- |\n");
  parts.push("| headings | stable across redraws | frame diff |\n");
  parts.push("| tables | column alignment preserved | frame diff |\n");
  parts.push("| code | fenced block never wrapped | frame diff |\n");
  parts.push("| scroll | position held while streaming | anchor probe |\n\n");
  parts.push("```typescript\n");
  for (let i = 0; i < 28; i++) {
    parts.push(`export function step${i}(input: number): number {\n  return input * ${i + 1} + ${i};\n}\n`);
  }
  parts.push("```\n\n");
  parts.push("## Enumerated lines\n\n");
  for (let i = 1; i <= 90; i++) {
    parts.push(
      `${i}. The transcript keeps its scroll anchor while token ${i} arrives, ` +
        `so reading line ${i} is never interrupted by an automatic jump.\n`,
    );
  }
  parts.push("\n## Closing\n\n");
  parts.push(
    "END-OF-FIXTURE-ANSWER: the complete document must be present, including " +
      "this final line, after scrolling to the live bottom.\n",
  );
  let text = parts.join("");
  // Pad/trim to a stable size so runs are byte-identical.
  const target = 12_000;
  while (text.length < target) text += "\n";
  if (text.length > target) text = text.slice(0, target - 25) + "\nEND-OF-FIXTURE-ANSWER.\n";
  return text;
}

const ANSWER = buildAnswer();
const answerChars = ANSWER.length;

const log = (line) => {
  const entry = `${new Date().toISOString()} ${line}\n`;
  if (LOG) appendFileSync(LOG, entry);
  process.stderr.write(entry);
};

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const startedAt = Date.now();

    if (url.startsWith("/api/tags")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: "litt-builder:8k",
              model: "litt-builder:8k",
              modified_at: new Date(0).toISOString(),
              size: 2_500_000_000,
              details: { family: "qwen", parameter_size: "4B", quantization_level: "Q4_K_M" },
            },
          ],
        }),
      );
      log(`GET ${url} -> 200 tags`);
      return;
    }

    if (url.startsWith("/api/ps")) {
      // The cockpit's preload plan polls /api/ps until the model is resident;
      // an empty list reads as "still loading" and it never sends a turn.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: "litt-builder:8k",
              model: "litt-builder:8k",
              size: 2_500_000_000,
              digest: "6879a1b77262",
              details: { family: "qwen", parameter_size: "4B", quantization_level: "Q4_K_M" },
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              size_vram: 2_500_000_000,
              context_length: 8192,
            },
          ],
        }),
      );
      log(`GET ${url} -> 200 ps (model resident)`);
      return;
    }

    if (url.startsWith("/api/generate")) {
      let parsed = {};
      try { parsed = JSON.parse(body || "{}"); } catch { /* warm-up bodies are empty */ }
      const wantsText = typeof parsed.prompt === "string" && parsed.prompt.trim().length > 0;
      if (!wantsText) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(JSON.stringify({ model: "litt-builder:8k", done: true, done_reason: "load" }) + "\n");
        log(`POST ${url} -> 200 warm`);
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      let gi = 0;
      const gtick = () => {
        if (gi >= ANSWER.length) {
          res.write(JSON.stringify({ model: "litt-builder:8k", response: "", done: true, done_reason: "stop", eval_count: Math.round(answerChars / 4), eval_duration: 1_000_000_000 }) + "\n");
          res.end();
          log(`STREAM done (generate) chars=${gi}`);
          return;
        }
        res.write(JSON.stringify({ model: "litt-builder:8k", response: ANSWER.slice(gi, gi + CHUNK), done: false }) + "\n");
        gi += CHUNK;
        setTimeout(gtick, GAP_MS);
      };
      log(`POST ${url} -> 200 NDJSON generate (${answerChars} chars)`);
      setTimeout(gtick, FIRST_MS);
      return;
    }

    if (url.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "litt-builder:8k", object: "model" }] }));
      log(`GET ${url} -> 200 models`);
      return;
    }

    if (url.startsWith("/v1/chat/completions")) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const id = `chatcmpl-fixture-${startedAt}`;
      const base = { id, object: "chat.completion.chunk", created: Math.floor(startedAt / 1000), model: "litt-builder:8k" };
      let i = 0;
      let emitted = 0;
      const sendChunk = (content, finish = null) => {
        const payload = {
          ...base,
          choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
        emitted += content.length;
      };
      log(`POST ${url} -> 200 SSE (${answerChars} chars in ${CHUNK}-char chunks, ${GAP_MS}ms gap)`);
      // Flush headers NOW: a buffered 200 makes the client's stall watchdog
      // fire before the first chunk is even sent.
      res.flushHeaders();
      let stopped = false;
      res.on("close", () => { stopped = true; });
      const firstTimer = setTimeout(function tick() {
        if (stopped) return;
        if (i >= ANSWER.length) {
          sendChunk("", "stop");
          res.write(`data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: Math.round(answerChars / 4), total_tokens: 120 + Math.round(answerChars / 4) },
          })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          log(`STREAM done chars=${emitted} wall_ms=${Date.now() - startedAt}`);
          return;
        }
        sendChunk(ANSWER.slice(i, i + CHUNK));
        i += CHUNK;
        setTimeout(tick, GAP_MS);
      }, FIRST_MS);
      return;
    }

    if (url.startsWith("/api/chat")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      const sendObj = (o) => res.write(JSON.stringify(o) + "\n");
      let i = 0;
      let stopped = false;
      res.on("close", () => { stopped = true; });
      const tick = () => {
        if (stopped) return;
        if (i >= ANSWER.length) {
          sendObj({ model: "litt-builder:8k", done: true, done_reason: "stop", message: { role: "assistant", content: "" }, eval_count: Math.round(answerChars / 4), eval_duration: 1_000_000_000 });
          res.end();
          log(`STREAM done (native) chars=${i} wall_ms=${Date.now() - startedAt}`);
          return;
        }
        sendObj({ model: "litt-builder:8k", done: false, message: { role: "assistant", content: ANSWER.slice(i, i + CHUNK) } });
        i += CHUNK;
        setTimeout(tick, GAP_MS);
      };
      log(`POST ${url} -> 200 NDJSON (${answerChars} chars)`);
      setTimeout(tick, FIRST_MS);
      return;
    }

    if (url.startsWith("/api/show")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        details: { family: "qwen", parameter_size: "4B", quantization_level: "Q4_K_M" },
        capabilities: ["completion", "tools"],
        model_info: { "general.context_length": 8192 },
      }));
      log(`POST ${url} -> 200 show`);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `fixture: no route for ${url}` }));
    log(`UNHANDLED ${req.method} ${url} body=${body.slice(0, 300)}`);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const info = { port: PORT, chunk: CHUNK, gapMs: GAP_MS, firstMs: FIRST_MS, answerChars };
  if (LOG) writeFileSync(LOG, `fixture up ${JSON.stringify(info)}\n`);
  process.stderr.write(`fixture listening on http://127.0.0.1:${PORT} ${JSON.stringify(info)}\n`);
});
