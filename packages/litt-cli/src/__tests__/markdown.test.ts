/**
 * Terminal-safe markdown — dogfood P1 regression.
 *
 * Raw `**feat/litt-final-integration**` must never render literally in
 * the transcript. The renderer is pure + per-line so it is testable.
 */

import { describe, it, expect } from "vitest";
import { markdownLine, inlineSegments, highlightCodeLine } from "../lib/markdown.js";

describe("markdownLine", () => {
  it("renders **bold** as a bold segment (no literal asterisks)", () => {
    const { segments, inCode } = markdownLine("**feat/litt-final-integration**", false);
    expect(segments).toEqual([{ text: "feat/litt-final-integration", bold: true }]);
    expect(inCode).toBe(false);
  });

  it("the exact observed dogfood line never contains literal **", () => {
    const { segments } = markdownLine("**29 changes**", false);
    const joined = segments.map((s) => s.text).join("");
    expect(joined).toBe("29 changes");
    expect(joined).not.toContain("**");
  });

  it("renders `inline code` as a dim segment", () => {
    const { segments } = markdownLine("Run `pnpm test` now", false);
    expect(segments).toContainEqual({ text: "pnpm test", dim: true });
    expect(segments.map((s) => s.text).join("")).toBe("Run pnpm test now");
  });

  it("mixes bold and code spans in one line", () => {
    const { segments } = markdownLine("**Status:** `clean`", false);
    expect(segments).toEqual([
      { text: "Status:", bold: true },
      { text: " ", },
      { text: "clean", dim: true },
    ]);
  });

  it("headers render bold without the #", () => {
    const { segments } = markdownLine("## Results", false);
    expect(segments).toEqual([{ text: "Results", bold: true }]);
  });

  it("blockquotes render dim", () => {
    const { segments } = markdownLine("> note here", false);
    expect(segments).toEqual([{ text: "> note here", dim: true }]);
  });

  it("code fences toggle state and hide the fence lines", () => {
    const open = markdownLine("```ts", false);
    expect(open.segments).toEqual([]);
    expect(open.inCode).toBe(true);

    const inside = markdownLine("const x = 1;", true);
    expect(inside.segments).toEqual([{ text: "const x = 1;", dim: true }]);
    expect(inside.inCode).toBe(true);

    const close = markdownLine("```", true);
    expect(close.segments).toEqual([]);
    expect(close.inCode).toBe(false);
  });

  it("plain prose passes through untouched", () => {
    const { segments } = markdownLine("Chrome is using the most memory right now.", false);
    expect(segments).toEqual([{ text: "Chrome is using the most memory right now.", }]);
  });

  it("lists are preserved as plain text", () => {
    const { segments } = markdownLine("- first item", false);
    expect(segments).toEqual([{ text: "- first item", }]);
  });

  it("a bare fence (no language) keeps the original flat-dim block — unchanged behavior", () => {
    const open = markdownLine("```", false);
    expect(open.lang).toBeUndefined();
    const inside = markdownLine("const x = 1;", true, open.lang);
    expect(inside.segments).toEqual([{ text: "const x = 1;", dim: true }]);
  });

  it("fence delimiter lines are flagged as boundaries, never rendered as a blank row", () => {
    const open = markdownLine("```ts", false);
    expect(open.segments).toEqual([]);
    expect(open.isFence).toBe(true);
    expect(open.lang).toBe("ts");

    const inside = markdownLine("const x = 1;", open.inCode, open.lang);
    expect(inside.isFence).toBeUndefined();

    const close = markdownLine("```", inside.inCode, inside.lang);
    expect(close.segments).toEqual([]);
    expect(close.isFence).toBe(true);
    expect(close.lang).toBeUndefined();
  });

  it("a fence with a known language carries it, and the closing fence clears it", () => {
    const open = markdownLine("```ts", false);
    expect(open.lang).toBe("ts");
    const inside = markdownLine("return x;", open.inCode, open.lang);
    expect(inside.lang).toBe("ts");
    const close = markdownLine("```", inside.inCode, inside.lang);
    expect(close.inCode).toBe(false);
    expect(close.lang).toBeUndefined();
  });

  it("tokenizes a ts code line end to end through markdownLine", () => {
    const open = markdownLine("```ts", false);
    const { segments } = markdownLine('const greeting = "hi";', open.inCode, open.lang);
    expect(segments).toEqual([
      { text: "const", codeToken: "keyword" },
      { text: " " },
      { text: "greeting" },
      { text: " = " },
      { text: '"hi"', codeToken: "string" },
      { text: ";" },
    ]);
  });
});

describe("highlightCodeLine", () => {
  it("an unsupported language falls back to a single flat dim segment", () => {
    expect(highlightCodeLine("whatever", "cobol")).toEqual([{ text: "whatever", dim: true }]);
  });

  it("highlights ts keywords and a string, leaving identifiers plain", () => {
    const segments = highlightCodeLine('const name = "LiTT";', "ts");
    expect(segments).toEqual([
      { text: "const", codeToken: "keyword" },
      { text: " " },
      { text: "name" },
      { text: " = " },
      { text: '"LiTT"', codeToken: "string" },
      { text: ";" },
    ]);
  });

  it("a // comment consumes the rest of the line, even past a quote", () => {
    const segments = highlightCodeLine('return 1; // skip "this"', "ts");
    expect(segments).toEqual([
      { text: "return", codeToken: "keyword" },
      { text: " 1; " },
      { text: '// skip "this"', dim: true },
    ]);
  });

  it("python uses # comments and its own keyword set", () => {
    const segments = highlightCodeLine("def run():  # entry point", "py");
    expect(segments).toEqual([
      { text: "def", codeToken: "keyword" },
      { text: " " },
      { text: "run" },
      { text: "():  " },
      { text: "# entry point", dim: true },
    ]);
  });

  it("js/jsx/tsx alias to the same ts keyword set", () => {
    expect(highlightCodeLine("return true;", "js")).toEqual(highlightCodeLine("return true;", "ts"));
  });

  it("a string with an escaped quote stays one token", () => {
    const segments = highlightCodeLine('const s = "a\\"b";', "ts");
    expect(segments).toContainEqual({ text: '"a\\"b"', codeToken: "string" });
  });

  it("json has no keywords beyond true/false/null and no comments", () => {
    const segments = highlightCodeLine('{"ready": true} // not a comment in JSON', "json");
    expect(segments.some((s) => s.codeToken === "keyword" && s.text === "true")).toBe(true);
    expect(segments.some((s) => s.dim)).toBe(false);
  });
});

describe("inlineSegments", () => {
  it("empty text yields one empty segment", () => {
    expect(inlineSegments("")).toEqual([{ text: "" }]);
  });

  it("no spans yields a single plain segment", () => {
    expect(inlineSegments("plain")).toEqual([{ text: "plain" }]);
  });

  it("unmatched asterisks stay literal (do not invent markdown)", () => {
    const segments = inlineSegments("2 * 3 = 6");
    expect(segments.map((s) => s.text).join("")).toBe("2 * 3 = 6");
  });
});
