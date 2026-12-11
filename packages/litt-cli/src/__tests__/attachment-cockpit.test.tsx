/**
 * Interactive cockpit — attachments end to end.
 *
 * Mounts the REAL <CockpitApp/> against a stand-in Ollama daemon and drives
 * the real composer, because the attachment path has three parts that unit
 * tests cannot prove together:
 *
 *   1. /attach stores metadata and the indicator paints it in the hint row
 *   2. submitting with an image sends it to the VISION model through
 *      Ollama's NATIVE /api/chat (images + num_ctx 4096)
 *   3. submitting with a PDF injects the extracted, page-referenced text
 *      into the chat prompt instead of the filename
 *
 * The files are real (a PNG encoded by the CLI's own encoder, a PDF built
 * by the test), so extraction and magic-byte validation run for real.
 */

import React from "react";
import { PassThrough } from "node:stream";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

import { CockpitApp } from "../ink/app.js";
import { ApprovalBridge } from "../ink/approval-bridge.js";
import { SessionEventBridge } from "../ink/session-event-bridge.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";
import { encodeRgbaPng } from "../lib/documents.js";

const CHAT_MODEL = "qwen3:4b-instruct";
const VISION_MODEL = "litt-vision:4k";

const CR = "\r";
const ESC = String.fromCharCode(0x1b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s: string) =>
  s
    .replace(new RegExp(`${ESC}\\\\][^\\\\u0007]*\\\\u0007`, "g"), "")
    .replace(new RegExp(`${ESC}\\\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");

// ─── Stand-in Ollama ────────────────────────────────────────────────

interface FakeOllama {
  url: string;
  /** Native /api/chat bodies (the vision lane). */
  nativeChats: Array<{ model: string; images: number; numCtx: number | null; text: string }>;
  /** OpenAI-compatible bodies (the chat/mission lanes). */
  chatCompletions: Array<{ model: string; promptText: string }>;
  close: () => Promise<void>;
}

async function startFakeOllama(): Promise<FakeOllama> {
  const nativeChats: FakeOllama["nativeChats"] = [];
  const chatCompletions: FakeOllama["chatCompletions"] = [];

  const server = http.createServer((req, res) => {
    const url = req.url ?? "";

    if (url.startsWith("/api/tags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        models: [CHAT_MODEL, VISION_MODEL].map((m) => ({ name: m, model: m })),
      }));
      return;
    }

    if (url.startsWith("/api/show")) {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let model = "";
        try { model = String((JSON.parse(body) as { model?: string }).model ?? ""); } catch { /* ignore */ }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          capabilities: model === VISION_MODEL
            ? ["completion", "vision"]
            : ["completion", "tools"],
          model_info: { "qwen3.context_length": 8192 },
        }));
      });
      return;
    }

    // Native Ollama chat — the vision lane's transport (NDJSON).
    if (url.startsWith("/api/chat")) {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let parsed: {
          model?: string;
          options?: { num_ctx?: number };
          messages?: Array<{ role?: string; content?: string; images?: string[] }>;
        } = {};
        try { parsed = JSON.parse(body); } catch { /* record empty */ }
        const userTurn = (parsed.messages ?? []).find((m) => m.role === "user");
        nativeChats.push({
          model: String(parsed.model ?? ""),
          images: userTurn?.images?.length ?? 0,
          numCtx: parsed.options?.num_ctx ?? null,
          text: String(userTurn?.content ?? ""),
        });
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        for (const piece of ["IMG_", "OK"]) {
          res.write(`${JSON.stringify({ message: { role: "assistant", content: piece }, done: false })}\n`);
        }
        res.end(`${JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
          eval_count: 2,
          eval_duration: 1_000_000_000,
          prompt_eval_count: 900,
        })}\n`);
      });
      return;
    }

    if (url.startsWith("/v1/chat/completions")) {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let parsed: { model?: string; messages?: Array<{ content?: string }> } = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        chatCompletions.push({
          model: String(parsed.model ?? ""),
          promptText: (parsed.messages ?? []).map((m) => String(m.content ?? "")).join("\n"),
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta: object) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            model: parsed.model ?? CHAT_MODEL,
            choices: [{ index: 0, delta, finish_reason: null }],
          })}\n\n`;
        res.write(chunk({ role: "assistant" }));
        res.write(chunk({ content: "DOC_OK" }));
        res.write(`data: ${JSON.stringify({
          id: "chatcmpl-test",
          model: parsed.model ?? CHAT_MODEL,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    nativeChats,
    chatCompletions,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ─── Mount the real cockpit ─────────────────────────────────────────

interface Cockpit {
  send: (data: string) => Promise<void>;
  output: () => string;
  waitFor: (pred: (out: string) => boolean, ms?: number) => Promise<boolean>;
  cleanup: () => void;
}

async function mountCockpit(cwd: string): Promise<Cockpit> {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean; setRawMode?: (v: boolean) => void;
    ref?: () => void; unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean };
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => { out += c.toString(); });

  const approvalBridge = new ApprovalBridge();
  const sessionBridge = new SessionEventBridge();
  const session = createRuntimeSession({
    cwd,
    mode: "act",
    onApprovalRequired: (request, risk) => approvalBridge.request(request, risk),
    onEvent: (event) => sessionBridge.onEvent(event),
    onStream: (chunk) => sessionBridge.onStream(chunk),
  });

  const instance = render(
    React.createElement(CockpitApp, {
      session,
      client: null,
      approvalBridge,
      sessionBridge,
      project: "litt-cli",
      branch: "main",
      model: CHAT_MODEL,
      cwd,
      mode: "act",
      gitModified: 0,
      gitUntracked: 0,
      authEmail: null,
      signedIn: false,
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    },
  );

  await sleep(400);
  const output = () => stripAnsi(out);
  return {
    async send(data: string) {
      stdin.write(data);
      await sleep(120);
    },
    output,
    async waitFor(pred, ms = 12000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred(output())) return true;
        await sleep(100);
      }
      return pred(output());
    },
    cleanup: () => {
      instance.unmount();
      stdin.end();
    },
  };
}

// ─── Fixtures ──────────────────────────────────────────────────────

function buildPdf(text: string): Buffer {
  const content = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

let ollama: FakeOllama;
let werk: string;
let imagePath: string;
let spacedImagePath: string;
let pdfPath: string;
const savedEnv: Record<string, string | undefined> = {};

const MANAGED_ENV = [
  "LITT_LOCAL_MODE", "LITT_LOCAL_ONLY", "LITT_OLLAMA_URL", "LITT_MODEL",
  "LITT_STATE_HOME", "LITT_HOME", "LITT_TARGET_OVERRIDE", "LITT_VISION_MODEL",
  "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY", "KIMI_API_KEY",
  "QWEN_API_KEY", "LITT_CLERK_TOKEN",
];

beforeAll(async () => {
  for (const k of MANAGED_ENV) savedEnv[k] = process.env[k];
  ollama = await startFakeOllama();

  werk = fs.mkdtempSync(join(os.tmpdir(), "litt-attach-tui-"));
  imagePath = join(werk, "shot.png");
  fs.writeFileSync(imagePath, encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(120)));
  // A path with a space — the quoting path from the operator's terminal.
  spacedImagePath = join(werk, "my shot.png");
  fs.writeFileSync(spacedImagePath, encodeRgbaPng(8, 8, new Uint8Array(8 * 8 * 4).fill(200)));
  pdfPath = join(werk, "brief.pdf");
  fs.writeFileSync(pdfPath, buildPdf("Quarterly brief 4096"));

  const stateHome = join(werk, ".litt");
  fs.mkdirSync(stateHome, { recursive: true });

  for (const k of MANAGED_ENV) delete process.env[k];
  process.env.LITT_STATE_HOME = stateHome;
  process.env.LITT_LOCAL_MODE = "1";
  process.env.LITT_OLLAMA_URL = ollama.url;
  process.env.LITT_MODEL = CHAT_MODEL;
});

afterAll(async () => {
  await ollama.close();
  fs.rmSync(werk, { recursive: true, force: true });
  for (const k of MANAGED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

beforeEach(() => {
  resetLocalLaneCache();
  ollama.nativeChats.length = 0;
  ollama.chatCompletions.length = 0;
});

// ─── The workflow ───────────────────────────────────────────────────

describe("interactive cockpit — /attach workflow", () => {
  it("attaches a quoted path, paints the indicator, and removes it", async () => {
    const c = await mountCockpit(werk);
    try {
      await c.send(`/attach "${spacedImagePath}"`);
      await c.send(CR);

      // The tray confirmation is a transcript message (viewable).
      expect(await c.waitFor((o) => o.includes("Attached 1"))).toBe(true);
      // The indicator lives in the composer hint row.
      expect(await c.waitFor((o) => o.includes("ATTACHED 1"))).toBe(true);
      expect(c.output()).toContain("my shot.png");

      // Viewing: bare /attach lists the path and its form. This command
      // takes arguments, so the first Enter accepts it into "/attach " (the
      // same accept-then-type flow as /fix) and the second submits.
      await c.send("/attach");
      await c.send(CR);
      await c.send(CR);
      expect(await c.waitFor((o) => o.includes("1 attachment"))).toBe(true);
      expect(c.output()).toContain("my shot.png");

      // Removing before submission.
      await c.send("/detach all");
      await c.send(CR);
      expect(await c.waitFor((o) => o.includes("Removed 1 attachment"))).toBe(true);
    } finally {
      c.cleanup();
    }
  }, 60_000);

  it("sends an attached image to the vision model with the 4096 context", async () => {
    const c = await mountCockpit(werk);
    try {
      await c.send(`/attach "${imagePath}"`);
      await c.send(CR);
      expect(await c.waitFor((o) => o.includes("ATTACHED 1"))).toBe(true);

      // No image path in the message — the tray carries it.
      await c.send("what does this screenshot say?");
      await c.send(CR);

      expect(await c.waitFor((o) => o.includes("IMG_OK"))).toBe(true);
      const request = ollama.nativeChats.at(-1);
      expect(request?.model).toBe(VISION_MODEL);
      expect(request?.images).toBe(1);
      expect(request?.numCtx).toBe(4096);
      expect(request?.text).toMatch(/what does this screenshot say\?/);
      // The vision lane reports its real identity, not the chat model.
      expect(c.output()).toContain("litt-vision:4k");
    } finally {
      c.cleanup();
    }
  }, 60_000);

  it("injects an attached PDF's page text into the chat prompt", async () => {
    const c = await mountCockpit(werk);
    try {
      await c.send(`/attach "${pdfPath}"`);
      await c.send(CR);
      expect(await c.waitFor((o) => o.includes("ATTACHED 1"))).toBe(true);

      await c.send("summarise this brief");
      await c.send(CR);

      expect(await c.waitFor((o) => o.includes("DOC_OK"))).toBe(true);
      const request = ollama.chatCompletions.at(-1);
      expect(request?.promptText).toContain('<attached-document name="brief.pdf"');
      expect(request?.promptText).toContain("[page 1]");
      expect(request?.promptText).toContain("Quarterly brief 4096");
      // The operator's own words survive alongside the context.
      expect(request?.promptText).toContain("summarise this brief");
      // The extraction is announced in the activity feed.
      expect(c.output()).toContain("ATTACH");
    } finally {
      c.cleanup();
    }
  }, 60_000);
});
