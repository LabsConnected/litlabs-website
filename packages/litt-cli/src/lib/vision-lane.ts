/**
 * VISION lane — local image understanding served by the operator's own
 * Ollama daemon.
 *
 * Sits alongside the other submit lanes:
 *   LOCAL    → deterministic local state (no model)
 *   VISION   → one local vision model, native image input, no tools
 *   UTILITY  → one bounded realtime tool → literal answer
 *   READ     → bounded read-only project tools → optional synthesis
 *   CHAT     → conversation (model only, no tools)
 *   MISSION  → full mission lifecycle
 *
 * Why it exists: every other lane takes TEXT. A screenshot, a photo of a
 * scanned page, or a website mockup reached the coding model as a file
 * path in prose, so the honest outcomes were "I can't see images" or an
 * invented description. LiTT now has one authorised vision model
 * (qwen3-vl:2b, exposed as litt-vision:4k), and this lane is the only
 * place it is used — text lanes keep their existing model routing
 * untouched.
 *
 * Transport: Ollama's NATIVE /api/chat with `images: [base64]`. That is
 * the daemon's own image input; the OpenAI-compatible bridge is not used
 * here because it would silently drop the image payload on older
 * daemons, and a vision lane that answers without seeing the image is
 * worse than no lane at all.
 *
 * Device rules:
 *   - Windows: local Ollama, LOCAL locus.
 *   - Android: the SAME lane, but the endpoint is the PC answered by
 *     probeLocalLane() over LAN/Tailscale — PC-ASSISTED inference. The
 *     phone never downloads a model; if no model is installed on the PC
 *     the lane reports that plainly instead of fetching one.
 *
 * Honesty rules:
 *   - Every attachment is a real file that was read and magic-byte
 *     checked. Unsupported or unreadable files are reported, never
 *     silently dropped or re-described from the filename.
 *   - If the installed model does not report the `vision` capability,
 *     the lane refuses instead of sending an image the model cannot see.
 *   - Speed is the daemon's own eval_count/eval_duration, not an
 *     estimate. When the daemon omits them the field is null.
 */

import { existsSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  probeLocalLane,
  probeLocalModelInfo,
  type LocalLaneStatus,
  type OllamaModelInfo,
} from "./local-lane.js";

// ─── Lane identity ─────────────────────────────────────────────────

/** The lane id LiTT shows for this model. */
export const VISION_LANE_ID = "litt-vision:4k";

/** The authorised base model. Pulled once, never downloaded by LiTT. */
export const VISION_BASE_MODEL = "qwen3-vl:2b";

/**
 * Initial runtime context. Ollama's default num_ctx is small enough to
 * truncate a screenshot plus a question, so the lane states 4096
 * explicitly on every request. A 2B vision model holds one image and a
 * short instruction comfortably at this size; raising it grows the KV
 * cache (memory) without improving single-image answers.
 */
export const VISION_NUM_CTX = 4096;

/**
 * One request may carry this many images.
 *
 * Measured on litt-vision:4k at num_ctx 4096 (2026-12-10): one 366x90
 * PNG costs ~1,072 prompt tokens. Three images (~3.2k tokens) plus the
 * question and the answer fit; a fourth would be silently truncated by
 * the daemon, which is worse than refusing it. Larger contexts raise the
 * cap only when the caller passes an explicit numCtx.
 */
const MAX_IMAGES = 3;

/** Per-image ceiling. Ollama resizes; this only bounds the upload. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|bmp)$/i;

/** Formats the daemon's image input accepts, with their MIME types. */
const SUPPORTED_MIME = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
} as const;

export type VisionMime =
  (typeof SUPPORTED_MIME)[keyof typeof SUPPORTED_MIME];

// ─── Task classification ───────────────────────────────────────────

/**
 * What the operator is asking of the image. Only used to select a short
 * instruction block — the user's own wording is always preserved.
 */
export type VisionTask = "text" | "ui" | "diagnose" | "describe";

const DIAGNOSE_TASK =
  /\b(?:error|errors|bug|bugs|crash\w*|broke(?:n)?|not working|doesn't work|fails?|failed|failure|exception|stack trace|warning|glitch\w*|troubleshoot\w*|why (?:is|does|did|won't)|fix)\b/i;
const TEXT_TASK =
  /\b(?:ocr|transcrib\w*|extract\w*|scanned?|document|receipt|invoice|form|paperwork|page|read (?:the|this|out)|text|say|says|saying|written)\b/i;
const UI_TASK =
  /\b(?:ui|ux|design|layout|mockups?|mock-ups?|wireframes?|websites?|web ?pages?|landing page|screens?|screenshots?|buttons?|spacing|alignment|font|colou?r|css|components?|dashboard|appearance)\b/i;

/** Classify the image task from the request wording. */
export function classifyVisionTask(input: string): VisionTask {
  if (DIAGNOSE_TASK.test(input)) return "diagnose";
  if (TEXT_TASK.test(input)) return "text";
  if (UI_TASK.test(input)) return "ui";
  return "describe";
}

/**
 * Wording that makes an image reference a request to LOOK at the image.
 * Deliberately broad on its own — it is only ever consulted together with
 * a path that names a real image file, so "fix the layout" in a coding
 * request cannot reach this lane.
 */
const VISION_SIGNAL =
  /\b(?:screenshots?|screen ?shots?|images?|pictures?|photos?|mockups?|mock-ups?|wireframes?|ui|ux|ocr|transcrib\w*|scanned|scans?|diagrams?|charts?|graphs?|analy[sz]\w*|describe|examine|inspect|look at|compar\w*|what(?:'s| is) (?:in|on|wrong with)\b|read (?:the|this) (?:text|image|screenshot|page)|text (?:extract\w*|from)|legible|blurry|colou?r|font|spacing|alignment|layout|render\w*|error|bug|broken|crash\w*|glitch\w*)\b/i;

// ─── Attachment discovery ──────────────────────────────────────────

export interface VisionReference {
  /** The text as it appeared in the request. */
  raw: string;
  /** Absolute path the lane will read. */
  path: string;
  /** Whether the file exists right now. */
  exists: boolean;
}

export interface VisionRequest {
  /** The request with the image paths removed. */
  question: string;
  references: VisionReference[];
  task: VisionTask;
}

/**
 * Build-from-image wording. Such a request needs the coding lane; the
 * vision lane would answer "what does the image show" instead of doing
 * the work, so these never enter the lane.
 */
const IMPLEMENT_INTENT =
  /\b(?:implement(?:ing)?|scaffold(?:ing)?|refactor(?:ing)?|write (?:the )?code|convert (?:this|it) (?:to|into)|generate (?:the )?code|build (?:this|it) (?:page|app|site|component)|create (?:this|the) (?:page|app|site|component|layout))\b/i;

export interface ParseVisionOptions {
  /** Directory relative image paths resolve against. */
  cwd: string;
  /** Injected existence check, for tests. Defaults to node's. */
  exists?: (absolutePath: string) => boolean;
  /**
   * Images the operator attached explicitly (/attach). They are always a
   * vision request — the wording no longer has to mention the picture —
   * but a build-from-image request still keeps its coding route.
   */
  explicitPaths?: readonly string[];
}

interface Token {
  text: string;
  start: number;
  end: number;
}

/**
 * Split on whitespace, honouring single and double quotes so a Windows
 * path with spaces ("C:\Users\me\Screenshot 2026-12-10.png") is one
 * token. Quotes are removed from the token text but the range still
 * covers them, so removing the token removes its quoting too.
 */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) {
      i += 1;
      continue;
    }
    const start = i;
    const quote = input[i] === '"' || input[i] === "'" ? input[i] : null;
    if (quote) {
      i += 1;
      let text = "";
      while (i < input.length && input[i] !== quote) text += input[i++];
      if (i < input.length) i += 1;
      tokens.push({ text, start, end: i });
      continue;
    }
    let text = "";
    while (i < input.length && !/\s/.test(input[i])) text += input[i++];
    tokens.push({ text, start, end: i });
  }
  return tokens;
}

/** Strip attachment sigils and sentence punctuation from a token. */
function barePathOf(token: string): string | null {
  let candidate = token.trim();
  if (!candidate) return null;
  if (candidate.startsWith("@")) candidate = candidate.slice(1);
  if (candidate.toLowerCase().startsWith("file://")) candidate = candidate.slice(7);
  candidate = candidate.replace(/[.,;:!?\]]+$/, "");
  return candidate || null;
}

/** Resolve a candidate to an absolute path, or null when it cannot be one. */
function absolutePathOf(candidate: string, cwd: string): string | null {
  try {
    if (/^file:\/\//i.test(candidate)) return fileURLToPath(candidate);
    // Windows drive / UNC paths are already absolute.
    if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\")) {
      return path.normalize(candidate);
    }
    // A leading slash is kept verbatim: on Windows it is a Git Bash /
    // Android shared-storage path, and rewriting it to a drive letter
    // would point at a different file than the operator named.
    if (candidate.startsWith("/")) return candidate;
    // A bare filename is only an attachment when it is relative to the
    // workspace and actually names a file — handled by the existence check.
    return path.resolve(cwd, candidate);
  } catch {
    return null;
  }
}

/**
 * Find the images a request references, or return null when this is not a
 * vision request.
 *
 * Deliberately hard to trigger, mirroring the utility lane:
 *   - a token must END in an image extension, so source files, symbols and
 *     ordinary prose never match;
 *   - a request that asks to LOOK at, read, describe or debug the image
 *     always qualifies;
 *   - a bare attachment (just the path, or path + "?") qualifies;
 *   - a request that merely names an image file (e.g. "use logo.png in the
 *     header") does NOT qualify — that is a build request, not a vision
 *     one, and it keeps its existing model routing.
 *
 * Missing files are still reported as references so the caller can say
 * "that file does not exist" instead of silently dropping it — but only
 * when the wording asked for vision work.
 */
export function parseVisionRequest(
  input: string,
  options: ParseVisionOptions,
): VisionRequest | null {
  const exists = options.exists ?? existsSync;
  const tokens = tokenize(input);
  const references: VisionReference[] = [];
  const removals: Token[] = [];

  for (const token of tokens) {
    const candidate = barePathOf(token.text);
    if (!candidate || !IMAGE_EXTENSION.test(candidate)) continue;
    const absolute = absolutePathOf(candidate, options.cwd);
    if (!absolute) continue;
    references.push({ raw: token.text, path: absolute, exists: exists(absolute) });
    removals.push(token);
  }

  // Explicitly attached images are references even when they were not
  // typed into the request (the /attach tray carries them separately).
  for (const explicit of options.explicitPaths ?? []) {
    if (references.some((r) => r.path === explicit)) continue;
    references.push({ raw: explicit, path: explicit, exists: exists(explicit) });
  }
  if (references.length === 0) return null;

  let question = input;
  for (const token of removals.sort((a, b) => b.start - a.start)) {
    question = `${question.slice(0, token.start)} ${question.slice(token.end)}`;
  }
  question = question.replace(/\s+/g, " ").replace(/^[\s:,-]+|[\s:,-]+$/g, "").trim();

  // Implementation requests keep their existing coding route. "Implement
  // this mockup" needs the mission lane (files, tests), not a description
  // of the picture — routing it here would answer a different request.
  if (IMPLEMENT_INTENT.test(input)) return null;

  const signal = VISION_SIGNAL.test(input);
  const existingCount = references.filter((r) => r.exists).length;
  // "shot.png" or "shot.png?" — the attachment IS the request.
  const bareAttachment = question.replace(/[\s?!.,]+$/, "").length === 0;
  // An EXISTING image named in a question is an image request even when
  // the wording uses none of VISION_SIGNAL's words. Measured live
  // 2026-12-11: "What does the first English paragraph say in
  // .litt/browser/direct-check.png?" fell through to the file-read lane,
  // which sent 48 KB of PNG bytes to the coding model as text. The file's
  // real type is stronger evidence than a keyword list.
  const asksAboutFile =
    /\?/.test(input) ||
    /^\s*(?:what|which|who|where|when|why|how|describe|read|show|tell|extract|transcribe|summari[sz]e|analy[sz]e)\b/i.test(input);
  const explicit = (options.explicitPaths ?? []).length > 0;
  if (!explicit) {
    if (existingCount === 0 && !signal) return null;
    if (existingCount > 0 && !signal && !bareAttachment && !asksAboutFile) return null;
  }

  return { question, references, task: classifyVisionTask(input) };
}

// ─── Loading ───────────────────────────────────────────────────────

export interface VisionImage {
  path: string;
  name: string;
  bytes: number;
  mime: VisionMime;
  base64: string;
}

export interface VisionAttachmentFailure {
  path: string;
  reason: string;
}

export interface LoadedVisionImages {
  images: VisionImage[];
  failures: VisionAttachmentFailure[];
}

/** Sniff the format from the file's own bytes, never from its name. */
export function sniffImageMime(buffer: Uint8Array): VisionMime | null {
  const b = buffer;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Human label for a format the lane refuses, e.g. "bmp". */
function extensionOf(filePath: string): string {
  return path.extname(filePath).replace(/^\./, "").toLowerCase() || "unknown";
}

export interface LoadVisionImagesOptions {
  /** Injected reader, for tests. */
  readFile?: (filePath: string) => Promise<Uint8Array>;
}

/**
 * Read and validate the referenced images.
 *
 * Never throws: every unreadable file becomes a failure with a reason the
 * operator can act on. Duplicate paths are read once. The count and size
 * caps are reported, not silently applied.
 */
export async function loadVisionImages(
  references: readonly VisionReference[],
  options: LoadVisionImagesOptions = {},
): Promise<LoadedVisionImages> {
  const readFile = options.readFile ?? ((p: string) => readFileAsync(p));
  const images: VisionImage[] = [];
  const failures: VisionAttachmentFailure[] = [];
  const seen = new Set<string>();

  for (const reference of references) {
    if (seen.has(reference.path)) continue;
    seen.add(reference.path);

    if (images.length >= MAX_IMAGES) {
      failures.push({
        path: reference.path,
        reason: `attachment limit reached (${MAX_IMAGES} images per request)`,
      });
      continue;
    }
    if (!reference.exists) {
      failures.push({ path: reference.path, reason: "file not found" });
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = await readFile(reference.path);
    } catch (err) {
      failures.push({
        path: reference.path,
        reason: `cannot read file (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }
    if (bytes.length === 0) {
      failures.push({ path: reference.path, reason: "file is empty" });
      continue;
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      failures.push({
        path: reference.path,
        reason: `file is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB — the limit is ${MAX_IMAGE_BYTES / (1024 * 1024)} MB`,
      });
      continue;
    }

    const mime = sniffImageMime(bytes);
    if (!mime) {
      const ext = extensionOf(reference.path);
      failures.push({
        path: reference.path,
        reason: ext === "bmp"
          ? "BMP is not accepted by the vision runtime — convert to PNG or JPEG"
          : `not a supported image format (PNG, JPEG, WebP, GIF). Content did not match any image signature`,
      });
      continue;
    }

    images.push({
      path: reference.path,
      name: path.basename(reference.path),
      bytes: bytes.length,
      mime,
      base64: Buffer.from(bytes).toString("base64"),
    });
  }

  return { images, failures };
}

// ─── Lane resolution ───────────────────────────────────────────────

/** Where inference actually runs for this request. */
export type VisionLocus = "LOCAL" | "PC-ASSISTED";

export interface VisionTarget {
  /** Installed daemon tag, e.g. "qwen3-vl:2b". */
  tag: string;
  /** Lane id shown to the operator, e.g. "litt-vision:4k". */
  laneId: string;
  endpoint: string;
  locus: VisionLocus;
  contextWindow: number;
}

export type VisionTargetResolution =
  | { ok: true; target: VisionTarget; notes: string[] }
  | { ok: false; error: string };

/** Installed tags the lane will use, strongest preference first. */
export const VISION_TAG_PREFERENCE = [
  VISION_LANE_ID,
  "litt-vision",
  VISION_BASE_MODEL,
  "qwen3-vl",
] as const;

export interface ResolveVisionTargetOptions {
  /** Env accessor, for tests. Defaults to process.env. */
  env?: (key: string) => string | undefined;
  /** Context override (benchmarks). Defaults to VISION_NUM_CTX. */
  numCtx?: number;
}

function matchesTag(installed: readonly string[], wanted: string): string | null {
  const exact = installed.find((m) => m === wanted);
  if (exact) return exact;
  if (wanted.includes(":")) return null;
  return installed.find((m) => m.startsWith(`${wanted}:`)) ?? null;
}

/**
 * Does the daemon's own /api/show data say this model can see images?
 *
 * Unknown stays unknown: an older daemon that reports no capability list
 * must not be treated as "definitely no vision", so the model stays
 * eligible. A model that reports capabilities WITHOUT "vision" is
 * refused — that is a fact, and sending it an image would silently drop
 * the picture.
 */
function visionCapability(
  tag: string,
  modelInfo: ReadonlyMap<string, OllamaModelInfo> | undefined,
): "yes" | "no" | "unknown" {
  const caps = modelInfo?.get(tag)?.capabilities;
  if (!caps || caps.length === 0) return "unknown";
  return caps.includes("vision") ? "yes" : "no";
}

/**
 * Pick the installed model that serves the vision lane.
 *
 * Precedence: LITT_VISION_MODEL → litt-vision:4k → litt-vision →
 * qwen3-vl:2b → any installed tag adverised as vision-capable.
 *
 * Returns a refusal (never a fallback to a text-only model) when nothing
 * installed can see images. On Android the endpoint is the PC's, so the
 * error names the PC — the phone must not download anything.
 */
export function resolveVisionTarget(
  lane: LocalLaneStatus,
  modelInfo?: ReadonlyMap<string, OllamaModelInfo>,
  options: ResolveVisionTargetOptions = {},
): VisionTargetResolution {
  const env = options.env ?? ((key: string) => process.env[key]);
  const numCtx = options.numCtx ?? VISION_NUM_CTX;

  if (!lane.available) {
    return {
      ok: false,
      error:
        `No local vision model available: ${lane.reason ?? "the local model daemon is not reachable"}. ` +
        `The vision lane runs only on your own hardware — no cloud fallback.`,
    };
  }

  const locus: VisionLocus =
    lane.route === "lan" || lane.route === "tailscale" ? "PC-ASSISTED" : "LOCAL";
  const notes: string[] = [];
  if (locus === "PC-ASSISTED") {
    notes.push(
      `PC-assisted inference over ${lane.route === "tailscale" ? "Tailscale" : "the LAN"} — this device runs no vision model itself`,
    );
  }

  const explicit = env("LITT_VISION_MODEL")?.trim();
  let tag: string | null = null;
  let laneId = VISION_LANE_ID;
  // Installed tags the daemon itself says cannot see images. Tracked so
  // the refusal names the real problem instead of "nothing installed".
  const refused: string[] = [];

  if (explicit) {
    tag = matchesTag(lane.models, explicit);
    if (!tag) {
      return {
        ok: false,
        error:
          `LITT_VISION_MODEL="${explicit}" is not installed at ${lane.endpoint}. ` +
          `Installed: ${lane.models.join(", ") || "(none)"}.`,
      };
    }
    laneId = explicit;
  } else {
    for (const candidate of VISION_TAG_PREFERENCE) {
      const hit = matchesTag(lane.models, candidate);
      if (!hit) continue;
      if (visionCapability(hit, modelInfo) === "no") {
        refused.push(hit);
        continue;
      }
      tag = hit;
      if (hit === VISION_LANE_ID || hit.startsWith("litt-vision")) laneId = hit;
      break;
    }
  }

  if (!tag) {
    // Any installed model the daemon itself advertises as vision-capable.
    tag = lane.models.find(
      (m) => visionCapability(m, modelInfo) === "yes" && !/^litt-(?:coder|builder|tools|fast|hermes|opencode)/.test(m),
    ) ?? null;
    if (tag) laneId = tag;
  }

  if (!tag && refused.length > 0) {
    return {
      ok: false,
      error:
        `Installed model "${refused[0]}" does not report the vision capability, so it cannot see images. ` +
        `Install ${VISION_BASE_MODEL} (\`ollama pull ${VISION_BASE_MODEL}\`) or set LITT_VISION_MODEL to a vision-capable tag.`,
    };
  }

  if (!tag) {
    const installed = lane.models.join(", ") || "(none)";
    const where = locus === "PC-ASSISTED"
      ? `the PC serving inference (${lane.endpoint})`
      : `this machine (${lane.endpoint})`;
    return {
      ok: false,
      error:
        `No local vision model installed on ${where}. ` +
        `LiTT's vision lane needs ${VISION_BASE_MODEL} (shown as ${VISION_LANE_ID}). ` +
        (locus === "PC-ASSISTED"
          ? `Install it once on that PC with \`ollama pull ${VISION_BASE_MODEL}\` — this device does not download models. `
          : `Install it once with \`ollama pull ${VISION_BASE_MODEL}\`. `) +
        `Installed there: ${installed}. No paid API or cloud fallback is used.`,
    };
  }

  const capability = visionCapability(tag, modelInfo);
  if (capability === "no") {
    return {
      ok: false,
      error:
        `Installed model "${tag}" does not report the vision capability, so it cannot see images. ` +
        `Install ${VISION_BASE_MODEL} (\`ollama pull ${VISION_BASE_MODEL}\`) or set LITT_VISION_MODEL to a vision-capable tag.`,
    };
  }
  if (capability === "unknown") {
    notes.push(`daemon did not report capabilities for ${tag} — image support unverified until the first request`);
  }

  return {
    ok: true,
    target: { tag, laneId, endpoint: lane.endpoint, locus, contextWindow: numCtx },
    notes,
  };
}

// ─── Prompting ─────────────────────────────────────────────────────

const VISION_SYSTEM_PROMPT = [
  "You are LiTT's vision lane. You see the images the user attached and answer from them.",
  "",
  "Rules:",
  "- Describe ONLY what is visible in the image. Never invent text, UI elements, errors, or document content.",
  "- Quote text exactly as it appears. Do not invent or 'correct' characters. If the image contains no readable text, say that plainly instead of guessing.",
  "- If the image does not contain the answer, say what is missing rather than answering from general knowledge.",
  "- Be concise and concrete: name positions, labels, colours and wording that you can actually see.",
  "- Answer directly. Do not write out a reasoning trace; the final answer is the only output.",
].join("\n");

/**
 * Qwen3's documented soft switch. The installed litt-vision build uses the
 * `qwen3-vl-thinking` renderer, which ignores the API `think` flag
 * (ollama/ollama#13353), so this token is the only in-request control that
 * shortens its reasoning. Other models treat it as ordinary text.
 */
const NO_THINK = "/no_think";

/**
 * Generation cap for the answer-only retry. Large enough for a short
 * description, small enough that a model which only reasons still ends the
 * request promptly instead of filling the whole context.
 */
// Measured on litt-vision:4k: the reasoning run needed 530 tokens before
// the answer began; 400 truncated it and returned nothing.
const VISION_RETRY_NUM_PREDICT = 900;

/**
 * How long the first pass may spend reasoning before the lane asks again
 * for the answer alone. Measured on litt-vision:4k: an open question over
 * the multilingual example page reasoned past 220 s with no answer, while
 * the bounded answer-only turn replied in 7–16 s. The first pass is
 * cancelled, not returned — reasoning is never an interpretation.
 */
const VISION_FIRST_ANSWER_MS = 45_000;

const TASK_INSTRUCTIONS: Record<VisionTask, string> = {
  // Measured on litt-vision:4k (2026-12-10): this exact wording reads a
  // rendered "LITT 4096" correctly. A more elaborate instruction that
  // asked for [illegible] markers made the model replace a readable
  // character with a placeholder, so the plain phrasing is kept.
  text: "Extract all text from this image verbatim. Output only the text you can see, nothing else.",
  ui:
    "Review this interface visually. Describe the layout and hierarchy, then name concrete issues you can see " +
    "(spacing, alignment, contrast, truncation, overlapping or inconsistent elements) and where each appears.",
  diagnose:
    "Troubleshoot what the image shows. Identify the visible failure, quote any exact error text, and state the most " +
    "likely cause supported by what is visible. If the image does not show enough to decide, say what evidence is missing.",
  describe:
    "Describe what the image shows, focusing on what the user asked about.",
};

/** The user turn: the operator's question plus the task instruction. */
export function buildVisionPrompt(request: VisionRequest, imageCount: number): string {
  const asked = request.question.trim();
  // A specific question does NOT also ask for a full transcription. Adding
  // the generic "extract ALL text" instruction after "what does the first
  // paragraph say?" made the model reason over every language line on the
  // page (measured: >220 s with no answer). Answer what was asked.
  const instruction =
    request.task === "text" && asked
      ? "Answer using only the text visible in the image. Quote it exactly."
      : TASK_INSTRUCTIONS[request.task];
  const defaultAsk: Record<VisionTask, string> = {
    text: "What text does this image contain?",
    ui: "Review this interface and point out what should change.",
    diagnose: "What is wrong here, and why?",
    describe: "What does this image show?",
  };
  const lines = [
    imageCount > 1 ? `${imageCount} images are attached.` : "The image is attached.",
    asked || defaultAsk[request.task],
    "",
    instruction,
    NO_THINK,
  ];
  return lines.join("\n");
}

/**
 * Second, answer-only turn used when the model reasoned without emitting an
 * answer. Deliberately short: measured on litt-vision:4k, a bounded
 * "answer in one or two sentences" request returns content in ~15 s where the
 * open-ended extraction request can spend the entire context reasoning.
 */
export function buildVisionRetryPrompt(_request: VisionRequest, imageCount: number): string {
  // Measured on litt-vision:4k over the multilingual example screenshot:
  // open-ended task wordings (even short ones) made it reason for 1,600–4,100
  // characters without answering. This exact, concrete shape answered in
  // 530 tokens. Keeping the operator's wording here re-triggered the
  // reasoning loop, so the fallback is deliberately generic and describes
  // what is actually visible.
  return [
    imageCount > 1 ? `${imageCount} images are attached.` : "The image is attached.",
    "Describe this screenshot in two sentences, naming its visible layout and languages.",
    NO_THINK,
  ].join("\n");
}

// ─── Native Ollama image transport ─────────────────────────────────

export interface VisionRunTiming {
  /** Client-measured time to the first streamed token. */
  ttftMs: number;
  /** Daemon-reported generation time (falls back to client elapsed). */
  generationMs: number;
  totalMs: number;
}

export interface VisionRunUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  /** Daemon-reported eval_count / eval_duration. Null when not reported. */
  tokensPerSecond: number | null;
}

export interface VisionRunResult {
  text: string;
  tag: string;
  laneId: string;
  timing: VisionRunTiming;
  usage: VisionRunUsage;
}

export interface VisionRunOptions {
  target: Pick<VisionTarget, "endpoint" | "tag" | "laneId" | "contextWindow">;
  request: VisionRequest;
  images: readonly VisionImage[];
  numCtx?: number;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  fetchImpl?: typeof fetch;
  /** Internal: the bounded answer-only retry after a reasoning-only turn. */
  answerOnly?: boolean;
  /** Override the first-answer deadline (tests / benchmarks). */
  firstAnswerMs?: number;
}

/**
 * One vision request over Ollama's native /api/chat.
 *
 * Streaming NDJSON: every line is a JSON object; `message.content` is the
 * delta and the final object carries eval_* counters. Those counters are
 * the ONLY speed figure reported — no chars-per-token approximation here,
 * because this payload is an image prompt where that estimate is wrong.
 */
export async function runVisionAnalysis(options: VisionRunOptions): Promise<VisionRunResult> {
  const { target, request, images } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const numCtx = options.numCtx ?? target.contextWindow ?? VISION_NUM_CTX;
  const startedAt = Date.now();

  const abort = new AbortController();
  const abortFromExternal = () => {
    if (!abort.signal.aborted) abort.abort();
  };
  if (options.signal?.aborted) abortFromExternal();
  options.signal?.addEventListener("abort", abortFromExternal, { once: true });

  try {
    const response = await fetchImpl(`${target.endpoint}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: target.tag,
        messages: [
          { role: "system", content: VISION_SYSTEM_PROMPT },
          {
            role: "user",
            content: options.answerOnly
              ? buildVisionRetryPrompt(request, images.length)
              : buildVisionPrompt(request, images.length),
            images: images.map((image) => image.base64),
          },
        ],
        stream: true,
        // ignored by the qwen3-vl-thinking renderer (ollama#13353), honoured
        // by daemons/models whose renderer supports it.
        think: false,
        options: {
          num_ctx: numCtx,
          ...(options.answerOnly ? { num_predict: VISION_RETRY_NUM_PREDICT } : {}),
        },
      }),
      signal: abort.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "unknown error");
      throw new Error(`vision lane error ${response.status}: ${detail.slice(0, 500)}`);
    }
    if (!response.body) throw new Error("vision lane returned no response body");

    let text = "";
    let reasoningChars = 0;
    let ttftMs: number | null = null;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let evalDurationNs: number | null = null;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return; // partial/keepalive line — NDJSON framing handles the rest
      }
      const obj = parsed as {
        error?: string;
        message?: { content?: string; thinking?: string };
        done?: boolean;
        prompt_eval_count?: number;
        eval_count?: number;
        eval_duration?: number;
      };
      if (obj.error) throw new Error(`vision lane stream error: ${obj.error}`);
      if (obj.message?.thinking) reasoningChars += obj.message.thinking.length;
      const piece = obj.message?.content;
      if (piece) {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        text += piece;
        options.onDelta?.(piece);
      }
      if (typeof obj.prompt_eval_count === "number") promptTokens = obj.prompt_eval_count;
      if (typeof obj.eval_count === "number") completionTokens = obj.eval_count;
      if (typeof obj.eval_duration === "number" && obj.eval_duration > 0) {
        evalDurationNs = obj.eval_duration;
      }
    };

    const firstAnswerMs = options.firstAnswerMs ?? VISION_FIRST_ANSWER_MS;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Reasoning is streaming but no answer has started. Stop paying for
      // it and let the answer-only retry below ask a bounded question.
      if (!options.answerOnly && !text && Date.now() - startedAt > firstAnswerMs) {
        await reader.cancel().catch(() => {});
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);

    const totalMs = Date.now() - startedAt;
    const trimmed = text.trim();
    if (!trimmed) {
      // The thinking build can spend its whole budget reasoning and never
      // emit an answer. One bounded, answer-only retry recovers the common
      // case; reasoning text itself is NEVER returned as an interpretation.
      if (!options.answerOnly) {
        const retry = await runVisionAnalysis({
          ...options,
          answerOnly: true,
          onDelta: undefined,
        });
        return {
          ...retry,
          timing: { ...retry.timing, totalMs: Date.now() - startedAt },
        };
      }
      throw new Error(
        `vision lane returned no answer — ${target.tag} produced ` +
          `${reasoningChars > 0 ? `${reasoningChars} characters of reasoning` : "only reasoning"} ` +
          `but no final text. The installed model is a thinking build; its reasoning is not ` +
          `an image interpretation and is not shown. Ask a narrower visual question or install ` +
          `a non-thinking vision model.`,
      );
    }

    return {
      text: trimmed,
      tag: target.tag,
      laneId: target.laneId,
      timing: {
        ttftMs: ttftMs ?? totalMs,
        generationMs: evalDurationNs !== null ? evalDurationNs / 1e6 : totalMs,
        totalMs,
      },
      usage: {
        promptTokens,
        completionTokens,
        tokensPerSecond:
          evalDurationNs !== null && completionTokens !== null && evalDurationNs > 0
            ? completionTokens / (evalDurationNs / 1e9)
            : null,
      },
    };
  } finally {
    options.signal?.removeEventListener("abort", abortFromExternal);
  }
}

// ─── Orchestration (the shared entry point for every surface) ──────

export interface VisionLaneOptions {
  cwd: string;
  /** Images attached explicitly (/attach) — always part of this request. */
  explicitPaths?: readonly string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  onStatus?: (text: string) => void;
  env?: (key: string) => string | undefined;
  exists?: (absolutePath: string) => boolean;
  readFile?: (filePath: string) => Promise<Uint8Array>;
  numCtx?: number;
  /** Injected lane probe / model facts, for tests. */
  probe?: () => Promise<LocalLaneStatus>;
  modelInfo?: ReadonlyMap<string, OllamaModelInfo>;
}

export type VisionLaneOutcome =
  | { kind: "not-vision" }
  | {
      kind: "failed";
      message: string;
      request: VisionRequest;
      loaded: LoadedVisionImages | null;
    }
  | {
      kind: "completed";
      request: VisionRequest;
      loaded: LoadedVisionImages;
      target: VisionTarget;
      result: VisionRunResult;
      notes: string[];
    };

/**
 * Parse → read → resolve → run.
 *
 * Shared by `litt ask` and the cockpit so both surfaces obey the same
 * scoping, the same lane and the same honesty rules. Never throws: every
 * outcome is a value the caller renders.
 */
export async function runVisionLane(
  input: string,
  options: VisionLaneOptions,
): Promise<VisionLaneOutcome> {
  const request = parseVisionRequest(input, {
    cwd: options.cwd,
    exists: options.exists,
    explicitPaths: options.explicitPaths,
  });
  if (!request) return { kind: "not-vision" };

  const loaded = await loadVisionImages(request.references, { readFile: options.readFile });
  const failuresText = loaded.failures
    .map((f) => `  ${f.path} — ${f.reason}`)
    .join("\n");

  if (loaded.images.length === 0) {
    return {
      kind: "failed",
      request,
      loaded,
      message: `Cannot analyse the image(s):\n${failuresText}`,
    };
  }

  options.onStatus?.(`vision lane — loading ${loaded.images.length} image(s)`);
  const lane = await (options.probe ?? (() => probeLocalLane()))();
  const modelInfo = options.modelInfo ?? (await probeLocalModelInfo(lane));
  const resolution = resolveVisionTarget(lane, modelInfo, {
    env: options.env,
    numCtx: options.numCtx,
  });
  if (!resolution.ok) {
    return { kind: "failed", request, loaded, message: resolution.error };
  }

  const notes = [...resolution.notes];
  if (failuresText) notes.push(`Skipped unreadable attachment(s):\n${failuresText}`);

  try {
    options.onStatus?.(
      `${resolution.target.laneId} · ${resolution.target.locus} · ${resolution.target.contextWindow} ctx`,
    );
    const result = await runVisionAnalysis({
      target: resolution.target,
      request,
      images: loaded.images,
      numCtx: options.numCtx,
      signal: options.signal,
      onDelta: options.onDelta,
      fetchImpl: options.fetchImpl,
    });
    return {
      kind: "completed",
      request,
      loaded,
      target: resolution.target,
      result,
      notes,
    };
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { kind: "failed", request, loaded, message: "Vision request cancelled." };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      kind: "failed",
      request,
      loaded,
      message:
        `${message}\n` +
        `Lane: ${resolution.target.laneId} (${resolution.target.tag}) at ${resolution.target.endpoint} — ${resolution.target.locus}.`,
    };
  }
}

/** One-line receipt for the CLI footer. */
export function formatVisionReceipt(
  outcome: Extract<VisionLaneOutcome, { kind: "completed" }>,
): string {
  const { target, result, loaded } = outcome;
  const speed = result.usage.tokensPerSecond;
  const parts = [
    `${target.laneId} (${target.tag})`,
    `${target.locus}${target.locus === "PC-ASSISTED" ? ` · ${target.endpoint}` : ""}`,
    `${target.contextWindow} ctx`,
    `${loaded.images.length} image${loaded.images.length === 1 ? "" : "s"}`,
    `${(result.timing.totalMs / 1000).toFixed(1)}s`,
  ];
  if (speed !== null) parts.push(`${speed.toFixed(1)} tok/s`);
  return parts.join(" · ");
}
