/**
 * Document understanding — attachments that are not single images.
 *
 * The vision lane reads pixels. A PDF, a DOCX, a CSV or a log file is not
 * pixels: it is text, and sending it to a 2B vision model would waste
 * context and produce guesses. This module turns each supported file into
 * one of two things the existing lanes already understand:
 *
 *   text context   → bounded, page-referenced blocks injected into the
 *                    model prompt (CHAT/MISSION keep their own model)
 *   image paths    → scanned pages, handed to the VISION lane
 *
 * Formats:
 *   PDF      text per page via `unpdf` (bundled pdf.js — pure JS, works on
 *            Windows, Linux and Termux; no native canvas, no poppler).
 *            A page with no extractable text is treated as scanned: its
 *            embedded page image is decoded to a PNG and routed to the
 *            vision lane. Vector-only pages with no image fall back to
 *            `pdftoppm` when that binary exists, and otherwise report the
 *            limitation instead of describing content it never saw.
 *   DOCX     the OOXML body is read straight out of the zip container with
 *            node's zlib — no dependency, no XML parser, only the text
 *            runs (`w:t`), tabs, breaks and table cells.
 *   TXT/MD   UTF-8 text, BOM stripped, binary files refused.
 *   JSON     parsed and pretty-printed when small; raw text when not, so a
 *            malformed file is still readable rather than rejected.
 *   CSV      text with a row count so the model knows the shape.
 *
 * Bounding: nothing is sent whole. Segments (one per PDF page, one per
 * ~1,800-character slice otherwise) are packed up to a character budget
 * and the receipt always states what was included and what was left out.
 */

import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync, inflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ─── Kinds and descriptors ─────────────────────────────────────────

export type AttachmentKind =
  | "image"
  | "pdf"
  | "docx"
  | "text"
  | "markdown"
  | "json"
  | "csv"
  | "unsupported";

export interface AttachmentDescriptor {
  path: string;
  name: string;
  kind: AttachmentKind;
  bytes: number;
  /** Short human detail for the indicator: "412 KB", "pdf · 8 pages". */
  detail: string;
}

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp)$/i;
export const DOCUMENT_EXTENSIONS = /\.(pdf|docx|txt|md|markdown|json|csv|log|tsv)$/i;

/** Every file the attachment pipeline can accept by path. */
export const ATTACHABLE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp|pdf|docx|txt|md|markdown|json|csv|log|tsv)$/i;

export function attachmentKindOf(filePath: string): AttachmentKind {
  const ext = path.extname(filePath).toLowerCase();
  if (/^\.(png|jpe?g|webp|gif|bmp)$/.test(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".txt" || ext === ".log") return "text";
  return "unsupported";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Describe a file for the attachment tray. Reads metadata only — the
 * content is not loaded until the request is submitted, so attaching a
 * 200-page PDF is instant.
 */
export function describeAttachment(absolutePath: string): AttachmentDescriptor {
  const name = path.basename(absolutePath);
  const kind = attachmentKindOf(absolutePath);
  let bytes = 0;
  let exists = false;
  try {
    const stat = statSync(absolutePath);
    exists = stat.isFile();
    bytes = stat.size;
  } catch {
    exists = false;
  }
  const detail = !exists
    ? "not found"
    : kind === "unsupported"
      ? "unsupported format"
      : formatBytes(bytes);
  return { path: absolutePath, name, kind, bytes, detail };
}

// ─── Attachment path parsing ───────────────────────────────────────

interface Token {
  text: string;
  start: number;
  end: number;
  /** The operator quoted it — an explicit "this is a path" signal. */
  quoted: boolean;
}

/** Whitespace-splitting that keeps quoted paths ("..."/'...') together. */
export function tokenizePaths(input: string): Token[] {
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
      tokens.push({ text, start, end: i, quoted: true });
      continue;
    }
    let text = "";
    while (i < input.length && !/\s/.test(input[i])) text += input[i++];
    tokens.push({ text, start, end: i, quoted: false });
  }
  return tokens;
}

/** Turn a token into a filesystem path candidate, or null. */
export function pathCandidateOf(token: string, cwd: string): string | null {
  let candidate = token.trim();
  if (!candidate) return null;
  if (candidate.startsWith("@")) candidate = candidate.slice(1);
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }
  candidate = candidate.replace(/[.,;!?\]]+$/, "");
  if (!candidate) return null;
  if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\")) {
    return path.normalize(candidate);
  }
  // A leading slash is kept verbatim: on Windows it is a Git Bash /
  // Android shared-storage path, and rewriting it to a drive letter
  // would name a different file than the operator did.
  if (candidate.startsWith("/")) return candidate;
  return path.resolve(cwd, candidate);
}

/**
 * Pull attachable file paths out of a request.
 *
 * Only tokens that END in a supported extension and EXIST are returned;
 * everything else is left in the text. `rest` is the input with the
 * matched tokens removed, so the model does not receive a bare filename
 * as part of the question.
 *
 * `requireMarker` restricts matching to tokens the operator explicitly
 * marked — quoted, `@path`, or `file://` — which is what an inline
 * mention needs. Without it, a perfectly ordinary request like "read
 * package.json and list the scripts" would be rewritten into a document
 * attachment, losing the instruction and the intent with it. The explicit
 * /attach command passes raw paths and does not need the marker.
 */
export function extractAttachmentPaths(
  input: string,
  options: { cwd: string; exists?: (p: string) => boolean; requireMarker?: boolean },
): { paths: string[]; rest: string } {
  const exists = options.exists ?? existsSync;
  const tokens = tokenizePaths(input);
  const paths: string[] = [];
  const removals: Token[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const raw = token.text.trim();
    const marked = token.quoted || raw.startsWith("@") || /^file:\/\//i.test(raw);
    if (options.requireMarker && !marked) continue;
    const candidate = pathCandidateOf(token.text, options.cwd);
    if (!candidate || !ATTACHABLE_EXTENSIONS.test(candidate)) continue;
    if (!exists(candidate)) continue;
    removals.push(token);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    paths.push(candidate);
  }
  let rest = input;
  for (const token of removals.sort((a, b) => b.start - a.start)) {
    rest = `${rest.slice(0, token.start)} ${rest.slice(token.end)}`;
  }
  rest = rest.replace(/\s+/g, " ").trim();
  return { paths, rest };
}

// ─── Extraction types ──────────────────────────────────────────────

export interface DocumentSegment {
  /** Page reference shown to the model, e.g. "page 3" or "spec.md part 2". */
  ref: string;
  text: string;
}

export interface DocumentExtraction {
  path: string;
  name: string;
  kind: Exclude<AttachmentKind, "image" | "unsupported">;
  segments: DocumentSegment[];
  /** Total characters available across all segments (before bounding). */
  totalChars: number;
  /** PDF pages with no extractable text (candidates for the vision lane). */
  scannedPages: number[];
  notes: string[];
}

// ─── Text formats ──────────────────────────────────────────────────

function decodeText(buffer: Buffer): string {
  // A NUL byte in the first 8 KB is the practical signature of a binary
  // file; decoding it as UTF-8 would produce pages of mojibake that the
  // model would then try to explain.
  const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (probe.includes(0)) {
    throw new Error("file looks binary (contains NUL bytes) — not a text document");
  }
  const text = buffer.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Split long text into bounded segments that keep an honest reference. */
export function splitIntoSegments(
  text: string,
  label: string,
  chunkChars = 1800,
): DocumentSegment[] {
  if (text.length <= chunkChars) return [{ ref: label, text }];
  const segments: DocumentSegment[] = [];
  const total = Math.ceil(text.length / chunkChars);
  for (let i = 0; i < total; i += 1) {
    segments.push({
      ref: `${label} part ${i + 1}/${total}`,
      text: text.slice(i * chunkChars, (i + 1) * chunkChars),
    });
  }
  return segments;
}

function extractPlainText(filePath: string, buffer: Buffer, kind: "text" | "markdown" | "json" | "csv"): DocumentExtraction {
  const name = path.basename(filePath);
  const text = decodeText(buffer);
  const notes: string[] = [];
  let body = text;
  if (kind === "json") {
    try {
      body = JSON.stringify(JSON.parse(text), null, 2);
      notes.push("JSON parsed and re-indented");
    } catch {
      notes.push("JSON did not parse — raw text attached unchanged");
    }
  } else if (kind === "csv") {
    const rows = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    notes.push(`CSV · ${rows.length} row${rows.length === 1 ? "" : "s"} · ${(text.split(/\r?\n/)[0] ?? "").split(",").length} columns in the header`);
  }
  return {
    path: filePath,
    name,
    kind,
    segments: splitIntoSegments(body, name),
    totalChars: body.length,
    scannedPages: [],
    notes,
  };
}

// ─── DOCX (zip + OOXML, no dependency) ─────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Read one file out of a zip archive (support store + deflate). */
export function readZipEntry(archive: Buffer, wanted: string): Buffer | null {
  // End of central directory: scan backwards over the optional comment.
  let eocd = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 22 - 0xffff); i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);

  for (let n = 0; n < entries; n += 1) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");

    if (name === wanted) {
      if (archive.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const localNameLength = archive.readUInt16LE(localOffset + 26);
      const localExtraLength = archive.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const data = archive.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      return null;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

/** Convert `word/document.xml` into readable text. */
export function docxXmlToText(xml: string): string {
  const paragraphs = xml.split(/<\/w:p>/);
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    const runs: string[] = [];
    const pattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:tc[ >]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(paragraph)) !== null) {
      if (match[1] !== undefined) runs.push(decodeXmlEntities(match[1]));
      else if (match[0].startsWith("<w:tc")) runs.push("\t");
      else if (match[0].startsWith("<w:tab")) runs.push("\t");
      else runs.push("\n");
    }
    const line = runs.join("").replace(/[ \t]+$/g, "");
    if (line.trim().length === 0) continue;
    // Table cells arrive tab-prefixed; fold them onto the current row so
    // a two-column table reads "Item\tQty" instead of two lines.
    if (line.startsWith("\t") && lines.length > 0) lines[lines.length - 1] += line;
    else lines.push(line);
  }
  return lines.join("\n");
}

export function extractDocx(filePath: string, buffer: Buffer): DocumentExtraction {
  const name = path.basename(filePath);
  const entry = readZipEntry(buffer, "word/document.xml");
  if (!entry) {
    throw new Error("DOCX container has no word/document.xml — the file may be a .doc renamed to .docx");
  }
  const text = docxXmlToText(entry.toString("utf8"));
  if (!text.trim()) {
    throw new Error("DOCX contains no extractable text (it may be an image-only document)");
  }
  return {
    path: filePath,
    name,
    kind: "docx",
    segments: splitIntoSegments(text, name),
    totalChars: text.length,
    scannedPages: [],
    notes: ["DOCX text extracted from the document body (tables flattened with tabs)"],
  };
}

// ─── PNG encoder (scanned page images) ─────────────────────────────

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** Encode RGBA pixels as a PNG, compositing transparent pixels onto white. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const a = rgba[src + 3] / 255;
      const dst = rowStart + 1 + x * 3;
      raw[dst] = Math.round(rgba[src] * a + 255 * (1 - a));
      raw[dst + 1] = Math.round(rgba[src + 1] * a + 255 * (1 - a));
      raw[dst + 2] = Math.round(rgba[src + 2] * a + 255 * (1 - a));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ─── Temp files for scanned pages ──────────────────────────────────

let tempDir: string | null = null;

function attachmentsTempDir(): string {
  if (tempDir) return tempDir;
  tempDir = path.join(os.tmpdir(), "litt-attachments", `${process.pid}-${Date.now().toString(36)}`);
  mkdirSync(tempDir, { recursive: true });
  // Best-effort cleanup: these files exist only to feed the vision lane in
  // this process. Nothing outside the OS temp directory is touched.
  process.once("exit", () => {
    try {
      rmSync(tempDir as string, { recursive: true, force: true });
    } catch { /* ignore */ }
  });
  return tempDir;
}

// ─── PDF ───────────────────────────────────────────────────────────

interface PdfPageImage {
  data: Uint8Array;
  width: number;
  height: number;
}

type PdfModule = {
  getDocumentProxy: (data: Uint8Array) => Promise<unknown>;
  extractText: (doc: unknown, opts: { mergePages: false }) => Promise<{ totalPages: number; text: string[] }>;
  extractImages: (doc: unknown, page: number) => Promise<PdfPageImage[]>;
};

async function loadPdfModule(): Promise<PdfModule> {
  // Dynamic import: a text-only session never pays pdf.js startup.
  const mod = (await import("unpdf")) as unknown as PdfModule;
  return mod;
}

/** `pdftoppm` is only used when a scanned page embeds no image at all. */
function hasPdftoppm(): boolean {
  try {
    const probe = spawnSync("pdftoppm", ["-v"], { encoding: "utf8", timeout: 3000 });
    return probe.status === 0 || `${probe.stdout ?? ""}${probe.stderr ?? ""}`.toLowerCase().includes("pdftoppm");
  } catch {
    return false;
  }
}

function renderPageWithPdftoppm(filePath: string, page: number): string | null {
  try {
    const outBase = path.join(attachmentsTempDir(), `poppler-${Date.now().toString(36)}-p${page}`);
    const result = spawnSync(
      "pdftoppm",
      ["-png", "-r", "150", "-f", String(page), "-l", String(page), "-singlefile", filePath, outBase],
      { timeout: 60_000 },
    );
    const output = `${outBase}.png`;
    if (result.status === 0 && existsSync(output)) return output;
    return null;
  } catch {
    return null;
  }
}

export interface ExtractPdfOptions {
  /** Render at most this many scanned pages for the vision lane. */
  maxScannedPages?: number;
}

/**
 * Extract text page by page, and surface scanned pages as images.
 *
 * `scannedPages` are pages whose text layer is empty. For each (bounded)
 * page the largest embedded image is decoded into a PNG the vision lane
 * can read. A page with no text AND no image needs a rasterizer; that is
 * reported, never guessed at.
 */
export async function extractPdf(
  filePath: string,
  buffer: Buffer,
  options: ExtractPdfOptions = {},
): Promise<{ extraction: DocumentExtraction; pageImages: string[] }> {
  const name = path.basename(filePath);
  const maxScanned = options.maxScannedPages ?? 3;
  const notes: string[] = [];

  let pdf: PdfModule;
  try {
    pdf = await loadPdfModule();
  } catch (err) {
    throw new Error(
      `PDF support is unavailable (${err instanceof Error ? err.message : String(err)}). ` +
      `Reinstall @litlabs1/litt-cli to restore the bundled extractor.`,
    );
  }

  const doc = await pdf.getDocumentProxy(new Uint8Array(buffer));
  const { totalPages, text } = await pdf.extractText(doc, { mergePages: false });

  const segments: DocumentSegment[] = [];
  const scannedPages: number[] = [];
  const pageImages: string[] = [];
  let totalChars = 0;

  for (let i = 0; i < text.length; i += 1) {
    const pageNumber = i + 1;
    const body = (text[i] ?? "").trim();
    if (body.length > 0) {
      totalChars += body.length;
      segments.push({ ref: `page ${pageNumber}`, text: body });
      continue;
    }
    scannedPages.push(pageNumber);
    if (pageImages.length >= maxScanned) continue;

    // Scanned page 1: the page image is embedded in the PDF (a scanner
    // writes one). Decoding it needs no canvas and no external binary.
    let written: string | null = null;
    try {
      const images = await pdf.extractImages(doc, pageNumber);
      const largest = images
        .filter((img) => img.width > 64 && img.height > 64)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0];
      if (largest) {
        const png = encodeRgbaPng(largest.width, largest.height, largest.data);
        const target = path.join(
          attachmentsTempDir(),
          `${name.replace(/[^\w.-]+/g, "_")}-page-${pageNumber}.png`,
        );
        writeFileSync(target, png);
        written = target;
        notes.push(`page ${pageNumber} has no text layer — its embedded image is routed to the vision lane`);
      }
    } catch {
      /* fall through to poppler / honest note */
    }

    if (!written && hasPdftoppm()) {
      const rendered = renderPageWithPdftoppm(filePath, pageNumber);
      if (rendered) {
        written = rendered;
        notes.push(`page ${pageNumber} rendered with pdftoppm at 150 dpi for the vision lane`);
      }
    }

    if (written) pageImages.push(written);
    else notes.push(`page ${pageNumber} has no text layer and no embedded image — install poppler (pdftoppm) to render it`);
  }

  if (segments.length === 0) {
    notes.push(`no extractable text in ${totalPages} page${totalPages === 1 ? "" : "s"} (likely a scanned document)`);
  } else {
    notes.push(`${totalPages} page${totalPages === 1 ? "" : "s"} · text extracted for ${segments.length}`);
  }

  return {
    extraction: {
      path: filePath,
      name,
      kind: "pdf",
      segments,
      totalChars,
      scannedPages,
      notes,
    },
    pageImages,
  };
}

// ─── The single entry: file → extraction ───────────────────────────

export interface ExtractDocumentResult {
  extraction: DocumentExtraction;
  /** Temp PNGs of scanned pages, ready for the vision lane. */
  pageImages: string[];
}

export async function extractDocument(
  filePath: string,
  options: ExtractPdfOptions = {},
): Promise<ExtractDocumentResult> {
  const kind = attachmentKindOf(filePath);
  if (kind === "unsupported" || kind === "image") {
    throw new Error(`"${path.basename(filePath)}" is not a document this lane can read (PDF, DOCX, TXT, MD, JSON, CSV)`);
  }
  const buffer = await readFile(filePath);
  if (buffer.length === 0) throw new Error(`"${path.basename(filePath)}" is empty`);
  if (kind === "pdf") return extractPdf(filePath, buffer, options);
  if (kind === "docx") return { extraction: extractDocx(filePath, buffer), pageImages: [] };
  return { extraction: extractPlainText(filePath, buffer, kind), pageImages: [] };
}

// ─── Bounded prompt context ────────────────────────────────────────

export interface PreparedAttachment {
  descriptor: AttachmentDescriptor;
  extraction: DocumentExtraction | null;
  includedSegments: number;
  truncated: boolean;
  error: string | null;
}

export interface PreparedAttachments {
  /** Prompt block for the text model. Empty when nothing was readable. */
  context: string;
  /** Image files (attached images + scanned PDF pages) for the vision lane. */
  imagePaths: string[];
  /** One-line receipts, safe to show the operator. */
  notes: string[];
  /** Attachments that could not be read, with the reason. */
  failures: Array<{ path: string; reason: string }>;
  documents: PreparedAttachment[];
}

export interface PrepareAttachmentsOptions {
  /** Total characters of document text allowed in the prompt. */
  maxChars?: number;
  /** Images to keep (the vision lane also caps at 6). */
  maxImages?: number;
  /** Injected for tests. */
  extract?: (filePath: string) => Promise<ExtractDocumentResult>;
}

/**
 * Turn attachment paths into (a) bounded prompt context and (b) image
 * paths for the vision lane.
 *
 * Never throws: a file that cannot be read becomes a failure entry with
 * the reason, and the caller decides how to surface it.
 */
export async function prepareAttachments(
  paths: readonly string[],
  options: PrepareAttachmentsOptions = {},
): Promise<PreparedAttachments> {
  const maxChars = options.maxChars ?? 8_000;
  const maxImages = options.maxImages ?? 6;
  const extract = options.extract ?? ((filePath: string) => extractDocument(filePath));
  const out: PreparedAttachments = {
    context: "",
    imagePaths: [],
    notes: [],
    failures: [],
    documents: [],
  };
  const blocks: string[] = [];
  let remaining = maxChars;
  const seen = new Set<string>();

  for (const filePath of paths) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    const descriptor = describeAttachment(filePath);

    if (descriptor.kind === "image") {
      if (out.imagePaths.length >= maxImages) {
        out.failures.push({ path: filePath, reason: `image limit reached (${maxImages} per request)` });
        continue;
      }
      if (!existsSync(filePath)) {
        out.failures.push({ path: filePath, reason: "file not found" });
        continue;
      }
      out.imagePaths.push(filePath);
      out.notes.push(`${descriptor.name} · image · ${descriptor.detail}`);
      continue;
    }
    if (existsSync(filePath) === false) {
      out.failures.push({ path: filePath, reason: "file not found" });
      continue;
    }
    if (descriptor.kind === "unsupported") {
      out.failures.push({
        path: filePath,
        reason: "unsupported format — supported: PNG, JPEG, WebP, GIF, PDF, DOCX, TXT, MD, JSON, CSV",
      });
      continue;
    }

    try {
      const { extraction, pageImages } = await extract(filePath);
      for (const image of pageImages) {
        if (out.imagePaths.length >= maxImages) break;
        out.imagePaths.push(image);
      }

      let used = 0;
      let truncated = false;
      const included: string[] = [];
      for (const segment of extraction.segments) {
        const block = `[${segment.ref}]\n${segment.text}`;
        if (block.length > remaining) {
          if (remaining > 200) {
            included.push(`${block.slice(0, remaining)}\n[… truncated]`);
            remaining = 0;
            used += 1;
          }
          truncated = true;
          break;
        }
        included.push(block);
        remaining -= block.length;
        used += 1;
      }

      if (included.length > 0) {
        const header =
          `<attached-document name="${extraction.name}" kind="${extraction.kind}" ` +
          `segments="${included.length}/${extraction.segments.length}" chars="${extraction.totalChars}">`;
        blocks.push(`${header}\n${included.join("\n\n")}\n</attached-document>`);
      }

      out.documents.push({
        descriptor,
        extraction,
        includedSegments: used,
        truncated,
        error: null,
      });
      out.notes.push(
        `${descriptor.name} · ${extraction.kind} · ${included.length}/${extraction.segments.length} segments` +
        (truncated ? " · truncated to fit the context budget" : ""),
      );
      for (const note of extraction.notes) out.notes.push(`${descriptor.name}: ${note}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      out.documents.push({ descriptor, extraction: null, includedSegments: 0, truncated: false, error: reason });
      out.failures.push({ path: filePath, reason });
    }
  }

  out.context = blocks.join("\n\n");
  return out;
}
