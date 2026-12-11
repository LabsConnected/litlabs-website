import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { downloadPdf, extractPdfUrls, isPdfBytes } from "../lib/url-pdf.js";
import type { safeFetch } from "@litt/agent-core";

const PDF = new Uint8Array(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF"));

function fakeFetch(result: Partial<Awaited<ReturnType<typeof safeFetch>>>) {
  return (async () => ({
    url: "https://example.com/doc.pdf",
    status: 200,
    ok: true,
    contentType: "application/pdf",
    content: "",
    raw: PDF,
    bytes: PDF.byteLength,
    truncated: false,
    ...result,
  })) as unknown as typeof safeFetch;
}

describe("extractPdfUrls", () => {
  it("finds PDF URLs and deduplicates them", () => {
    const urls = extractPdfUrls(
      "read https://example.com/a.pdf and https://example.com/a.pdf plus https://example.com/b.pdf?x=1",
    );
    expect(urls).toEqual([
      "https://example.com/a.pdf",
      "https://example.com/b.pdf?x=1",
    ]);
  });

  it("ignores non-PDF URLs", () => {
    expect(extractPdfUrls("open https://example.com/page.html")).toEqual([]);
  });
});

describe("isPdfBytes", () => {
  it("checks the magic signature, not the file name", () => {
    expect(isPdfBytes(PDF)).toBe(true);
    expect(isPdfBytes(new Uint8Array(Buffer.from("<html>")))).toBe(false);
  });
});

describe("downloadPdf", () => {
  it("writes the real bytes into .litt/attachments", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "litt-pdf-"));
    try {
      const res = await downloadPdf("https://example.com/doc.pdf", {
        cwd,
        fetchImpl: fakeFetch({}),
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.bytes).toBe(PDF.byteLength);
      expect(readFileSync(res.path)).toEqual(Buffer.from(PDF));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses a non-PDF body and an HTTP error", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "litt-pdf-"));
    try {
      const html = await downloadPdf("https://example.com/doc.pdf", {
        cwd,
        fetchImpl: fakeFetch({
          raw: new Uint8Array(Buffer.from("<html></html>")),
          contentType: "text/html",
        }),
      });
      expect(html.ok).toBe(false);
      const missing = await downloadPdf("https://example.com/doc.pdf", {
        cwd,
        fetchImpl: fakeFetch({ status: 404, ok: false }),
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.error).toContain("404");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
