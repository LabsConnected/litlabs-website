/**
 * Document understanding tests.
 *
 * These run against REAL files built inside the test (a minimal PDF, a
 * stored-entry DOCX zip, plain text), not fixtures of extracted strings —
 * the point is that the extractor works, not that it can format input.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  attachmentKindOf,
  describeAttachment,
  docxXmlToText,
  encodeRgbaPng,
  extractAttachmentPaths,
  extractDocument,
  extractDocx,
  prepareAttachments,
  readZipEntry,
  splitIntoSegments,
  tokenizePaths,
} from "../lib/documents.js";

// ─── Fixtures ──────────────────────────────────────────────────────

let dir: string;

function writeFixture(name: string, data: string | Buffer): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, data);
  return target;
}

/** Minimal single-page PDF with a Helvetica text run. */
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

/** Zip archive with STORED entries — enough for a DOCX container. */
function buildZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, file.data]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(localRecord);
    centrals.push(Buffer.concat([central, name]));
    offset += localRecord.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, eocd]);
}

const DOCX_XML = `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:body>
  <w:p><w:r><w:t>Invoice 4096</w:t></w:r></w:p>
  <w:p><w:r><w:t xml:space="preserve">Total: </w:t></w:r><w:r><w:t>$12 &amp; fees</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Qty</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
 </w:body>
</w:document>`;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-doc-test-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── Attachment detection ──────────────────────────────────────────

describe("attachment path parsing", () => {
  it("classifies by extension", () => {
    expect(attachmentKindOf("a/b/shot.PNG")).toBe("image");
    expect(attachmentKindOf("spec.pdf")).toBe("pdf");
    expect(attachmentKindOf("notes.md")).toBe("markdown");
    expect(attachmentKindOf("data.csv")).toBe("csv");
    expect(attachmentKindOf("report.docx")).toBe("docx");
    expect(attachmentKindOf("app.ts")).toBe("unsupported");
  });

  it("keeps quoted paths with spaces together", () => {
    const tokens = tokenizePaths(`"C:\\Users\\me\\My Docs\\spec.pdf" and more`);
    expect(tokens[0]?.text).toBe("C:\\Users\\me\\My Docs\\spec.pdf");
  });

  it("extracts only files that exist, and strips them from the question", () => {
    const pdf = writeFixture("brief.pdf", buildPdf("Hello"));
    const result = extractAttachmentPaths(`summarise "${pdf}" for me`, {
      cwd: dir,
      exists: (p) => fs.existsSync(p),
    });
    expect(result.paths).toEqual([pdf]);
    expect(result.rest).toBe("summarise for me");
  });

  it("ignores source files and missing paths", () => {
    expect(
      extractAttachmentPaths("fix src/app.ts and missing.pdf", {
        cwd: dir,
        exists: () => false,
      }).paths,
    ).toEqual([]);
  });

  it("requireMarker leaves an unmarked mention of a real file in the request", () => {
    writeFixture("package.json", "{}");
    const request = "read package.json and list the scripts";
    const result = extractAttachmentPaths(request, {
      cwd: dir,
      exists: (p) => fs.existsSync(p),
      requireMarker: true,
    });
    expect(result.paths).toEqual([]);
    expect(result.rest).toBe(request);

    const marked = extractAttachmentPaths("summarise @package.json", {
      cwd: dir,
      exists: (p) => fs.existsSync(p),
      requireMarker: true,
    });
    expect(marked.paths).toEqual([path.join(dir, "package.json")]);
  });

  it("describes a file without reading its contents", () => {
    const p = writeFixture("small.txt", "hello");
    const d = describeAttachment(p);
    expect(d.kind).toBe("text");
    expect(d.detail).toMatch(/\d+ B/);
    expect(describeAttachment(path.join(dir, "nope.pdf")).detail).toBe("not found");
  });
});

// ─── DOCX ──────────────────────────────────────────────────────────

describe("DOCX extraction", () => {
  it("reads text runs, entities and tables out of the OOXML body", () => {
    const text = docxXmlToText(DOCX_XML);
    expect(text).toContain("Invoice 4096");
    expect(text).toContain("Total: $12 & fees");
    expect(text).toContain("Item\tQty");
  });

  it("reads a real zip container", () => {
    const zip = buildZip([{ name: "word/document.xml", data: Buffer.from(DOCX_XML) }]);
    const entry = readZipEntry(zip, "word/document.xml");
    expect(entry?.toString("utf8")).toContain("Invoice 4096");
  });

  it("extracts a .docx file end to end", () => {
    const zip = buildZip([{ name: "word/document.xml", data: Buffer.from(DOCX_XML) }]);
    const file = writeFixture("invoice.docx", zip);
    const extraction = extractDocx(file, zip);
    expect(extraction.kind).toBe("docx");
    expect(extraction.totalChars).toBeGreaterThan(20);
    expect(extraction.segments[0]?.text).toContain("Invoice 4096");
  });

  it("refuses a container without a document body", () => {
    const zip = buildZip([{ name: "other.xml", data: Buffer.from("<x/>") }]);
    expect(() => extractDocx("broken.docx", zip)).toThrow(/word\/document\.xml/);
  });
});

// ─── Text formats ──────────────────────────────────────────────────

describe("text document extraction", () => {
  it("extracts markdown with page-free segments", async () => {
    const file = writeFixture("notes.md", "# Title\n\nBody text");
    const { extraction } = await extractDocument(file);
    expect(extraction.kind).toBe("markdown");
    expect(extraction.segments[0]?.text).toContain("Body text");
  });

  it("pretty-prints valid JSON and reports invalid JSON", async () => {
    const good = writeFixture("data.json", '{"a":1}');
    const goodResult = await extractDocument(good);
    expect(goodResult.extraction.segments[0]?.text).toBe('{\n  "a": 1\n}');

    const bad = writeFixture("bad.json", "{not json");
    const badResult = await extractDocument(bad);
    expect(badResult.extraction.notes.join(" ")).toMatch(/did not parse/i);
    expect(badResult.extraction.segments[0]?.text).toBe("{not json");
  });

  it("counts CSV rows and refuses binary content", async () => {
    const csv = writeFixture("rows.csv", "a,b\n1,2\n3,4\n");
    const { extraction } = await extractDocument(csv);
    expect(extraction.notes.join(" ")).toMatch(/3 rows/i);

    const binary = writeFixture("binary.txt", Buffer.from([0x00, 0x01, 0x02, 0x00]));
    await expect(extractDocument(binary)).rejects.toThrow(/binary/i);
  });

  it("splits long text into bounded, referenced segments", () => {
    const segments = splitIntoSegments("x".repeat(4000), "log.txt", 1800);
    expect(segments).toHaveLength(3);
    expect(segments[1]?.ref).toBe("log.txt part 2/3");
    expect(segments.every((s) => s.text.length <= 1800)).toBe(true);
  });
});

// ─── PDF ───────────────────────────────────────────────────────────

describe("PDF extraction", () => {
  it("extracts per-page text with page references", async () => {
    const file = writeFixture("page.pdf", buildPdf("Hello LITT 4096"));
    const { extraction, pageImages } = await extractDocument(file);
    expect(extraction.kind).toBe("pdf");
    expect(extraction.scannedPages).toEqual([]);
    expect(pageImages).toEqual([]);
    expect(extraction.segments[0]?.ref).toBe("page 1");
    expect(extraction.segments[0]?.text).toContain("Hello LITT 4096");
  }, 30_000);
});

// ─── Bounded context ───────────────────────────────────────────────

describe("prepareAttachments", () => {
  it("builds bounded prompt context and keeps images as paths", async () => {
    const text = writeFixture("long.txt", "A".repeat(5000));
    const png = writeFixture("shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    const prepared = await prepareAttachments([text, png], { maxChars: 1200 });

    expect(prepared.imagePaths).toEqual([png]);
    expect(prepared.context).toContain('<attached-document name="long.txt"');
    expect(prepared.context).toContain("[… truncated]");
    expect(prepared.context.length).toBeLessThan(1500);
    expect(prepared.notes.join(" ")).toMatch(/truncated/);
  });

  it("reports unsupported and missing files instead of dropping them", async () => {
    const prepared = await prepareAttachments([
      path.join(dir, "missing.pdf"),
      writeFixture("app.ts", "const x = 1;"),
    ]);
    expect(prepared.failures).toHaveLength(2);
    expect(prepared.failures[0]?.reason).toMatch(/not found/);
    expect(prepared.failures[1]?.reason).toMatch(/unsupported format/);
  });

  it("routes scanned PDF pages to the vision lane when the extractor supplies them", async () => {
    const pdf = writeFixture("scan.pdf", buildPdf("x"));
    const prepared = await prepareAttachments([pdf], {
      extract: async () => ({
        extraction: {
          path: pdf,
          name: "scan.pdf",
          kind: "pdf",
          segments: [],
          totalChars: 0,
          scannedPages: [1],
          notes: ["page 1 has no text layer"],
        },
        pageImages: [path.join(dir, "scan-page-1.png")],
      }),
    });
    expect(prepared.imagePaths).toHaveLength(1);
    expect(prepared.notes.join(" ")).toMatch(/no text layer/);
  });

  it("encodes RGBA pixels as a PNG", () => {
    const png = encodeRgbaPng(2, 1, Uint8Array.from([255, 0, 0, 255, 0, 0, 255, 128]));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(2); // width
    expect(png.readUInt32BE(20)).toBe(1); // height
  });
});
