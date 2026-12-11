/**
 * VISION lane tests.
 *
 * The lane's contract is narrow on purpose: it must not steal ordinary
 * coding requests that merely mention an image file, it must not answer
 * without a vision-capable model, and it must report the daemon's own
 * counters rather than an estimate.
 */

import { describe, it, expect } from "vitest";
import {
  VISION_BASE_MODEL,
  VISION_LANE_ID,
  VISION_NUM_CTX,
  buildVisionPrompt,
  classifyVisionTask,
  formatVisionReceipt,
  loadVisionImages,
  parseVisionRequest,
  resolveVisionTarget,
  runVisionAnalysis,
  runVisionLane,
  sniffImageMime,
  type VisionImage,
} from "../lib/vision-lane.js";
import type { LocalLaneStatus, OllamaModelInfo } from "../lib/local-lane.js";

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const BMP_BYTES = Uint8Array.from([0x42, 0x4d, 0x00, 0x00]);

const LANE_UP: LocalLaneStatus = {
  available: true,
  models: ["litt-builder:8k", "qwen3-vl:2b"],
  endpoint: "http://localhost:11434",
  reason: null,
  route: "local",
  routeLabel: "LOCAL OLLAMA",
};

const LANE_PC: LocalLaneStatus = {
  ...LANE_UP,
  endpoint: "http://100.101.102.103:11434",
  route: "tailscale",
  routeLabel: "TAILSCALE OLLAMA",
};

const INFO_VISION: Map<string, OllamaModelInfo> = new Map([
  ["qwen3-vl:2b", { contextWindow: 131072, capabilities: ["completion", "vision", "tools"] }],
]);

const CWD = "/work/project";

const existsOnly = (paths: string[]) => (p: string) => paths.includes(p);

// ─── Scoping ───────────────────────────────────────────────────────

describe("parseVisionRequest — scope discipline", () => {
  it("detects an existing image reference and keeps the question", () => {
    const request = parseVisionRequest("what does this screenshot say? /work/project/shot.png", {
      cwd: CWD,
      exists: existsOnly(["/work/project/shot.png"]),
    });
    expect(request).not.toBeNull();
    expect(request?.references).toHaveLength(1);
    expect(request?.references[0]?.path).toBe("/work/project/shot.png");
    // The path is removed from the question; the ask is preserved.
    expect(request?.question).toBe("what does this screenshot say?");
    expect(request?.task).toBe("text");
  });

  it("routes an existing image named in a question without a vision keyword", () => {
    // Measured live 2026-12-11: this exact shape fell into the file-read
    // lane and sent 48 KB of PNG bytes to the coding model as text.
    const request = parseVisionRequest(
      "What does the first English paragraph say in /work/project/direct-check.png?",
      { cwd: CWD, exists: existsOnly(["/work/project/direct-check.png"]) },
    );
    expect(request).not.toBeNull();
    expect(request?.references[0]?.path.replace(/\\/g, "/")).toBe(
      "/work/project/direct-check.png",
    );
    expect(request?.question).toContain("paragraph");
  });

  it("treats a bare attachment as the whole request", () => {
    const request = parseVisionRequest("/work/project/shot.png", {
      cwd: CWD,
      exists: existsOnly(["/work/project/shot.png"]),
    });
    expect(request?.question).toBe("");
    expect(request?.task).toBe("describe");
  });

  it("never claims a coding request that merely names an image file", () => {
    expect(
      parseVisionRequest("use logo.png in the header and rebuild", {
        cwd: CWD,
        exists: existsOnly(["/work/project/logo.png"]),
      }),
    ).toBeNull();
    expect(
      parseVisionRequest("rename assets/hero.jpg to assets/hero-2.jpg", {
        cwd: CWD,
        exists: existsOnly(["/work/project/assets/hero.jpg"]),
      }),
    ).toBeNull();
  });

  it("leaves build-from-image requests to the coding lane", () => {
    expect(
      parseVisionRequest("implement this mockup shot.png as a landing page", {
        cwd: CWD,
        exists: existsOnly(["/work/project/shot.png"]),
      }),
    ).toBeNull();
  });

  it("ignores source files and non-image extensions", () => {
    expect(
      parseVisionRequest("fix App.tsx and packages/litt-cli/src/index.ts", {
        cwd: CWD,
        exists: existsOnly(["/work/project/App.tsx"]),
      }),
    ).toBeNull();
  });

  it("supports quoted Windows paths with spaces", () => {
    const file = "C:\\Users\\me\\Pictures\\Screenshot 2026-12-10.png";
    const request = parseVisionRequest(`describe "${file}"`, {
      cwd: CWD,
      exists: existsOnly([file]),
    });
    expect(request?.references[0]?.path).toBe(file);
    expect(request?.references[0]?.exists).toBe(true);
    expect(request?.question).toBe("describe");
  });

  it("supports @mentions and file:// URLs", () => {
    const a = parseVisionRequest("compare @/work/project/a.png with /work/project/b.png", {
      cwd: CWD,
      exists: existsOnly(["/work/project/a.png", "/work/project/b.png"]),
    });
    expect(a?.references.map((r) => r.path)).toEqual(["/work/project/a.png", "/work/project/b.png"]);

    const b = parseVisionRequest("what is in file:///work/project/c.png", {
      cwd: CWD,
      exists: existsOnly(["/work/project/c.png"]),
    });
    expect(b?.references[0]?.path.replace(/\\/g, "/")).toBe("/work/project/c.png");
  });

  it("reports a missing image only when the wording asks for vision work", () => {
    const missing = parseVisionRequest("analyse /work/project/gone.png", {
      cwd: CWD,
      exists: () => false,
    });
    expect(missing?.references[0]?.exists).toBe(false);

    expect(
      parseVisionRequest("use gone.png in the header", { cwd: CWD, exists: () => false }),
    ).toBeNull();
  });
});

describe("classifyVisionTask", () => {
  it("classifies extraction, UI review, troubleshooting and description", () => {
    expect(classifyVisionTask("extract the text from this scanned receipt")).toBe("text");
    expect(classifyVisionTask("review this website mockup layout")).toBe("ui");
    expect(classifyVisionTask("why does this screenshot show an error?")).toBe("diagnose");
    expect(classifyVisionTask("what is in this picture")).toBe("describe");
  });
});

// ─── Loading ───────────────────────────────────────────────────────

describe("sniffImageMime", () => {
  it("recognises the supported signatures and rejects everything else", () => {
    expect(sniffImageMime(PNG_BYTES)).toBe("image/png");
    expect(sniffImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(
      sniffImageMime(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    ).toBe("image/webp");
    expect(sniffImageMime(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("image/gif");
    expect(sniffImageMime(BMP_BYTES)).toBeNull();
  });
});

describe("loadVisionImages", () => {
  it("reads real images and base64-encodes them", async () => {
    const loaded = await loadVisionImages(
      [{ raw: "shot.png", path: "/work/project/shot.png", exists: true }],
      { readFile: async () => PNG_BYTES },
    );
    expect(loaded.failures).toEqual([]);
    expect(loaded.images).toHaveLength(1);
    expect(loaded.images[0]?.mime).toBe("image/png");
    expect(loaded.images[0]?.base64).toBe(Buffer.from(PNG_BYTES).toString("base64"));
  });

  it("reports unsupported and missing files instead of dropping them", async () => {
    const loaded = await loadVisionImages(
      [
        { raw: "old.bmp", path: "/work/project/old.bmp", exists: true },
        { raw: "gone.png", path: "/work/project/gone.png", exists: false },
      ],
      { readFile: async () => BMP_BYTES },
    );
    expect(loaded.images).toHaveLength(0);
    expect(loaded.failures).toHaveLength(2);
    expect(loaded.failures[0]?.reason).toMatch(/BMP/i);
    expect(loaded.failures[1]?.reason).toMatch(/not found/i);
  });

  it("reads a duplicated path once", async () => {
    let reads = 0;
    const loaded = await loadVisionImages(
      [
        { raw: "a.png", path: "/work/project/a.png", exists: true },
        { raw: "a.png", path: "/work/project/a.png", exists: true },
      ],
      {
        readFile: async () => {
          reads += 1;
          return PNG_BYTES;
        },
      },
    );
    expect(reads).toBe(1);
    expect(loaded.images).toHaveLength(1);
  });
});

// ─── Lane resolution ───────────────────────────────────────────────

describe("resolveVisionTarget", () => {
  it("uses the authorised base model and states the 4096 context", () => {
    const resolution = resolveVisionTarget(LANE_UP, INFO_VISION, { env: () => undefined });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.target.tag).toBe(VISION_BASE_MODEL);
    expect(resolution.target.laneId).toBe(VISION_LANE_ID);
    expect(resolution.target.contextWindow).toBe(VISION_NUM_CTX);
    expect(resolution.target.locus).toBe("LOCAL");
  });

  it("marks a LAN/Tailscale endpoint as PC-assisted inference", () => {
    const resolution = resolveVisionTarget(LANE_PC, INFO_VISION, { env: () => undefined });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.target.locus).toBe("PC-ASSISTED");
    expect(resolution.target.endpoint).toBe("http://100.101.102.103:11434");
    expect(resolution.notes.join(" ")).toMatch(/PC-assisted/i);
  });

  it("refuses with the pull command when no vision model is installed", () => {
    const lane: LocalLaneStatus = { ...LANE_UP, models: ["litt-builder:8k"] };
    const resolution = resolveVisionTarget(lane, new Map(), { env: () => undefined });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toContain(`ollama pull ${VISION_BASE_MODEL}`);
    expect(resolution.error).toMatch(/No paid API or cloud fallback/i);
  });

  it("tells Android to install on the PC, not on the device", () => {
    const lane: LocalLaneStatus = { ...LANE_PC, models: ["litt-builder:8k"] };
    const resolution = resolveVisionTarget(lane, new Map(), { env: () => undefined });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toMatch(/on that PC/i);
    expect(resolution.error).toMatch(/does not download models/i);
  });

  it("refuses a model the daemon says cannot see images", () => {
    const info: Map<string, OllamaModelInfo> = new Map([
      ["qwen3-vl:2b", { contextWindow: 4096, capabilities: ["completion", "tools"] }],
    ]);
    const resolution = resolveVisionTarget(LANE_UP, info, { env: () => undefined });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toMatch(/vision capability/i);
  });

  it("honours LITT_VISION_MODEL when the tag is installed", () => {
    const resolution = resolveVisionTarget(LANE_UP, INFO_VISION, {
      env: (key) => (key === "LITT_VISION_MODEL" ? "qwen3-vl:2b" : undefined),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.target.tag).toBe("qwen3-vl:2b");
  });
});

// ─── Transport ─────────────────────────────────────────────────────

function ndjsonResponse(lines: Array<Record<string, unknown>>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"));
      controller.close();
    },
  });
  return { ok: true, status: 200, body, text: async () => "" } as unknown as Response;
}

const IMAGE: VisionImage = {
  path: "/work/project/shot.png",
  name: "shot.png",
  bytes: PNG_BYTES.length,
  mime: "image/png",
  base64: Buffer.from(PNG_BYTES).toString("base64"),
};

const TARGET = {
  endpoint: "http://localhost:11434",
  tag: "qwen3-vl:2b",
  laneId: VISION_LANE_ID,
  contextWindow: VISION_NUM_CTX,
};

describe("runVisionAnalysis", () => {
  it("sends the image through Ollama's native image field at 4096 context", async () => {
    let body: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return ndjsonResponse([
        { message: { content: "LITT 4096" }, done: false },
        { message: { content: "" }, done: true, eval_count: 10, eval_duration: 1_000_000_000, prompt_eval_count: 900 },
      ]);
    }) as unknown as typeof fetch;

    const result = await runVisionAnalysis({
      target: TARGET,
      request: { question: "read this", references: [], task: "text" },
      images: [IMAGE],
      fetchImpl,
    });

    expect(result.text).toBe("LITT 4096");
    expect(result.usage.tokensPerSecond).toBe(10);
    expect(result.usage.promptTokens).toBe(900);
    const sent = body as unknown as {
      model: string;
      options: { num_ctx: number };
      messages: Array<{ role: string; images?: string[] }>;
    };
    expect(sent.model).toBe("qwen3-vl:2b");
    expect(sent.options.num_ctx).toBe(VISION_NUM_CTX);
    expect(sent.messages[1]?.images).toEqual([IMAGE.base64]);
  });

  it("streams deltas in order", async () => {
    const seen: string[] = [];
    const fetchImpl = (async () =>
      ndjsonResponse([
        { message: { content: "The " } },
        { message: { content: "button " } },
        { message: { content: "is clipped." } },
        { done: true, eval_count: 3, eval_duration: 2_000_000_000 },
      ])) as unknown as typeof fetch;

    const result = await runVisionAnalysis({
      target: TARGET,
      request: { question: "", references: [], task: "ui" },
      images: [IMAGE],
      fetchImpl,
      onDelta: (t) => seen.push(t),
    });
    expect(seen.join("")).toBe("The button is clipped.");
    expect(result.text).toBe("The button is clipped.");
    expect(result.usage.tokensPerSecond).toBe(1.5);
  });

  it("throws the daemon's error instead of returning empty content", async () => {
    const fetchImpl = (async () =>
      ({ ok: false, status: 400, text: async () => "model does not support images" }) as unknown as Response
    ) as unknown as typeof fetch;

    await expect(
      runVisionAnalysis({
        target: TARGET,
        request: { question: "", references: [], task: "describe" },
        images: [IMAGE],
        fetchImpl,
      }),
    ).rejects.toThrow(/does not support images/);
  });

  it("never reports a speed it did not measure", async () => {
    const fetchImpl = (async () =>
      ndjsonResponse([{ message: { content: "ok" } }, { done: true }])) as unknown as typeof fetch;
    const result = await runVisionAnalysis({
      target: TARGET,
      request: { question: "", references: [], task: "describe" },
      images: [IMAGE],
      fetchImpl,
    });
    expect(result.usage.tokensPerSecond).toBeNull();
  });

  it("retries with a bounded answer-only turn when the model only reasons", async () => {
    const bodies: Array<Record<string, any>> = [];
    let call = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      call += 1;
      if (call === 1) {
        return ndjsonResponse([
          { message: { thinking: "I should inspect the image first." }, done: false },
          { done: true, eval_count: 200, eval_duration: 1_000_000_000 },
        ]);
      }
      return ndjsonResponse([
        { message: { content: "LITT 4096" } },
        { done: true, eval_count: 4, eval_duration: 1_000_000_000 },
      ]);
    }) as unknown as typeof fetch;

    const result = await runVisionAnalysis({
      target: TARGET,
      request: { question: "read this", references: [], task: "text" },
      images: [IMAGE],
      fetchImpl,
    });

    expect(result.text).toBe("LITT 4096");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.think).toBe(false);
    expect(String(bodies[0]?.messages?.[1]?.content)).toContain("/no_think");
    expect(String(bodies[1]?.messages?.[1]?.content)).toMatch(/Describe this screenshot in two sentences/i);
    expect((bodies[1]?.options as { num_predict?: number }).num_predict).toBe(900);
    expect(bodies[1]?.messages?.[1]?.images).toEqual([IMAGE.base64]);
  });

  it("never returns reasoning as an answer", async () => {
    const fetchImpl = (async () =>
      ndjsonResponse([
        { message: { thinking: "SECRET-REASONING about the image" }, done: false },
        { done: true, eval_count: 120 },
      ])) as unknown as typeof fetch;

    let message = "";
    try {
      await runVisionAnalysis({
        target: TARGET,
        request: { question: "read this", references: [], task: "text" },
        images: [IMAGE],
        fetchImpl,
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/returned no answer/i);
    expect(message).not.toContain("SECRET-REASONING");
  });
});

// ─── Orchestration ─────────────────────────────────────────────────

describe("runVisionLane", () => {
  const base = {
    cwd: CWD,
    exists: existsOnly(["/work/project/shot.png"]),
    readFile: async () => PNG_BYTES,
    probe: async () => LANE_UP,
    modelInfo: INFO_VISION,
    env: () => undefined,
  };

  it("is a no-op for text-only requests", async () => {
    const outcome = await runVisionLane("fix the failing test", base);
    expect(outcome.kind).toBe("not-vision");
  });

  it("completes with lane metadata for an image request", async () => {
    const fetchImpl = (async () =>
      ndjsonResponse([
        { message: { content: "It says LITT 4096." } },
        { done: true, eval_count: 5, eval_duration: 1_000_000_000, prompt_eval_count: 800 },
      ])) as unknown as typeof fetch;

    const outcome = await runVisionLane("what does this screenshot say? /work/project/shot.png", {
      ...base,
      fetchImpl,
    });
    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.result.text).toBe("It says LITT 4096.");
    expect(outcome.target.laneId).toBe(VISION_LANE_ID);
    expect(outcome.target.locus).toBe("LOCAL");
    expect(formatVisionReceipt(outcome)).toContain(`${VISION_LANE_ID} (${VISION_BASE_MODEL})`);
    expect(formatVisionReceipt(outcome)).toContain("4096 ctx");
  });

  it("fails honestly when the referenced image cannot be read", async () => {
    const outcome = await runVisionLane("analyse shot.png", {
      ...base,
      exists: () => false,
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.message).toMatch(/file not found/);
  });

  it("fails honestly when no vision model is installed", async () => {
    const outcome = await runVisionLane("what is in /work/project/shot.png", {
      ...base,
      probe: async () => ({ ...LANE_UP, models: ["litt-builder:8k"] }),
      modelInfo: new Map(),
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.message).toContain(`ollama pull ${VISION_BASE_MODEL}`);
  });
});

describe("buildVisionPrompt", () => {
  it("keeps the operator's wording and adds the task instruction", () => {
    const prompt = buildVisionPrompt(
      { question: "why is the save button cut off?", references: [], task: "diagnose" },
      1,
    );
    expect(prompt).toContain("why is the save button cut off?");
    expect(prompt).toMatch(/Troubleshoot/i);
  });

  it("answers a specific text question instead of demanding full transcription", () => {
    const prompt = buildVisionPrompt(
      { question: "What does the first English paragraph say?", references: [], task: "text" },
      1,
    );
    expect(prompt).toContain("first English paragraph");
    expect(prompt).toMatch(/using only the text visible/i);
    expect(prompt).not.toMatch(/Extract all text/i);
  });

  it("falls back to a task-appropriate question when only a path was given", () => {
    const prompt = buildVisionPrompt({ question: "", references: [], task: "text" }, 1);
    expect(prompt).toMatch(/What text does this image contain\?/);
    expect(prompt).toContain("/no_think");
  });
});
