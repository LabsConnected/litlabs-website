/**
 * File-read grounding — a read answer must match the bytes the GATED read
 * returned, and nothing here may read the filesystem itself.
 *
 * Physical Android acceptance produced responses that described repository
 * files whose contents they had not read. These tests pin both halves of
 * the guarantee:
 *   - quoted content must appear in the evidence the tool returned;
 *   - with no evidence the verifier reports the file as unread and returns
 *     NO file bytes — the fallback read belongs to the caller and must run
 *     through the ExecutionGateway, so workspace confinement and secret
 *     redaction are never bypassed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  contentClaims,
  isFileContentQuestion,
  missingReadPaths,
  unverifiedClaims,
  verifyRepositoryFileRead,
  type FileReadEvidence,
} from "../lib/file-read-evidence.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "litt-read-grounding-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

const NOTES = "seed line: cedar-4417\nsecond line\n";
const evidenceFor = (rel: string, content: string): FileReadEvidence[] => [{ path: rel, content }];

describe("isFileContentQuestion", () => {
  it("recognizes read-content questions about a named file", () => {
    expect(isFileContentQuestion("read notes.md and tell me what it says")).toBe(true);
    expect(isFileContentQuestion("what's in notes.md?")).toBe(true);
    expect(isFileContentQuestion("what does notes.md contain?")).toBe(true);
    expect(isFileContentQuestion("show me app.js")).toBe(true);
  });

  it("does not claim questions that merely name a file", () => {
    expect(isFileContentQuestion("fix app.js")).toBe(false);
    expect(isFileContentQuestion("explain how app.js handles errors")).toBe(false);
    expect(isFileContentQuestion("read this and tell me what it says")).toBe(false);
  });
});

describe("contentClaims", () => {
  it("takes fenced blocks and introduced inline spans", () => {
    const answer = [
      "The file says `seed line: cedar-4417`.",
      "```",
      "second line",
      "```",
    ].join("\n");
    expect(contentClaims(answer)).toEqual(["second line", "seed line: cedar-4417"]);
  });

  it("does not treat filenames or symbols in prose as content claims", () => {
    expect(contentClaims("See `notes.md` and the `handleRead` helper.")).toEqual([]);
  });
});

describe("missingReadPaths", () => {
  it("lists named files without gated evidence", () => {
    expect(missingReadPaths("read notes.md and app.js", evidenceFor("notes.md", NOTES), root))
      .toEqual(["app.js"]);
  });

  it("resolves path spellings against the workspace root", () => {
    expect(missingReadPaths("read ./notes.md", evidenceFor("notes.md", NOTES), root)).toEqual([]);
  });
});

describe("verifyRepositoryFileRead", () => {
  it("accepts an answer whose quoted content is in the gated bytes", () => {
    const answer = "notes.md contains the line:\n\n```\nseed line: cedar-4417\n```";
    const verdict = verifyRepositoryFileRead({
      question: "what's in notes.md?",
      answer,
      evidence: evidenceFor("notes.md", NOTES),
      root,
      readOnly: true,
    });
    expect(verdict.checked).toBe(true);
    expect(verdict.verified).toBe(true);
    expect(verdict.content).toBe(answer);
  });

  it("rejects invented quoted content and substitutes the real bytes", () => {
    const answer = "The file says:\n\n```\nseed line: invented-0000\n```";
    const verdict = verifyRepositoryFileRead({
      question: "read notes.md",
      answer,
      evidence: evidenceFor("notes.md", NOTES),
      root,
      readOnly: true,
    });
    expect(verdict.checked).toBe(true);
    expect(verdict.verified).toBe(false);
    expect(verdict.content).not.toContain("invented-0000");
    expect(verdict.content).toContain("seed line: cedar-4417");
    expect(verdict.content).toContain("is not in the file");
    expect(verdict.content).toContain("read via project.read_file");
  });

  it("does NOT read the disk when the run produced no evidence", () => {
    // The file exists and is readable here — if the verifier read it
    // directly, its bytes would leak into the answer and the gateway's
    // confinement/redaction would be bypassed.
    writeFile("notes.md", NOTES);
    const verdict = verifyRepositoryFileRead({
      question: "read notes.md",
      answer: "It says `invented-0000`.",
      evidence: [],
      root,
      readOnly: true,
    });
    expect(verdict.checked).toBe(true);
    expect(verdict.verified).toBe(false);
    expect(verdict.content).toContain("No verified read of notes.md");
    expect(verdict.content).toContain("Nothing was reconstructed");
    expect(verdict.content).not.toContain("cedar-4417");
    expect(verdict.content).not.toContain("invented-0000");
  });

  it("leaves mutating runs alone — a fix may quote code not yet in the file", () => {
    const answer = "Change it to:\n\n```\nconsole.log(2);\n```";
    const verdict = verifyRepositoryFileRead({
      question: "read app.js and fix it",
      answer,
      evidence: evidenceFor("app.js", "console.log(1);\n"),
      root,
      readOnly: false,
    });
    expect(verdict.checked).toBe(false);
    expect(verdict.verified).toBe(true);
    expect(verdict.content).toBe(answer);
  });

  it("does not verify a question that is not about file contents", () => {
    const answer = "The entry point is small.";
    const verdict = verifyRepositoryFileRead({
      question: "explain how app.js is structured",
      answer,
      evidence: [],
      root,
      readOnly: true,
    });
    expect(verdict.checked).toBe(false);
    expect(verdict.content).toBe(answer);
  });
});

describe("unverifiedClaims", () => {
  it("returns only the claims absent from the file", () => {
    const answer = "It contains `cedar-4417` and `ghost-value-77`.";
    expect(unverifiedClaims(answer, NOTES)).toEqual(["ghost-value-77"]);
  });
});
