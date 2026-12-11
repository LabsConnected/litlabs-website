/**
 * URL → PDF attachment.
 *
 * `web.fetch` returns decoded text, which corrupts a PDF. This module
 * downloads a public PDF through the SAME SSRF-safe fetch used by
 * `web.fetch`, verifies the file signature, and stores it under the
 * workspace so the existing document extractor can read it.
 *
 * No new network path and no new parser: the bytes go through
 * `unpdf` exactly like a local attachment.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { safeFetch } from "@litt/agent-core";

/** PDF URLs in a request (query string allowed; fragments are ignored). */
export function extractPdfUrls(input: string): string[] {
  const matches = input.match(/https?:\/\/[^\s"'<>)]+\.pdf(?:\?[^\s"'<>)]*)?/gi) ?? [];
  return [...new Set(matches)];
}

export type DownloadPdfResult =
  | { ok: true; path: string; sourceUrl: string; bytes: number }
  | { ok: false; error: string };

/** Reject anything that is not actually a PDF, whatever the URL says. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

function safeFileName(url: string): string {
  let base = "document.pdf";
  try {
    base = path.basename(new URL(url).pathname) || base;
  } catch {
    // fall through to the default name
  }
  base = base.replace(/[^\w.-]+/g, "-").slice(-80);
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

export interface DownloadPdfOptions {
  cwd: string;
  /** Injected fetch, for tests. Defaults to the shared safeFetch. */
  fetchImpl?: typeof safeFetch;
  maxBytes?: number;
}

/**
 * Download one public PDF into `.litt/attachments/`.
 * Never throws: every failure is a value the caller can report.
 */
export async function downloadPdf(
  url: string,
  options: DownloadPdfOptions,
): Promise<DownloadPdfResult> {
  const fetchImpl = options.fetchImpl ?? safeFetch;
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  try {
    const res = await fetchImpl(url, { maxBytes });
    if (res.status >= 400) {
      return { ok: false, error: `HTTP ${res.status} from ${url}` };
    }
    if (res.truncated) {
      return { ok: false, error: `${url} is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit` };
    }
    if (!isPdfBytes(res.raw)) {
      return { ok: false, error: `${url} did not return a PDF (content-type ${res.contentType})` };
    }
    const dir = path.join(options.cwd, ".litt", "attachments");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `pdf-${Date.now().toString(36)}-${safeFileName(url)}`);
    writeFileSync(file, res.raw);
    return { ok: true, path: file, sourceUrl: url, bytes: res.raw.byteLength };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
