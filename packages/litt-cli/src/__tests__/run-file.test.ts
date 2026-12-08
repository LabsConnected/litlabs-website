/**
 * Deterministic create-and-run helpers: pronoun detection, extension →
 * runtime mapping, PATH resolution, and on-disk file verification.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executableOnPath,
  firstAvailableRuntime,
  isPronounRunClause,
  lastWrittenPath,
  resolveRunnableFile,
  runtimeCandidatesForPath,
} from "../lib/run-file.js";
import type { AgentToolCallRecord } from "@litt/agent-core";

describe("isPronounRunClause", () => {
  it("matches bare pronoun execution clauses", () => {
    for (const s of [
      "run it",
      "then run it",
      "and execute this",
      "run the file",
      "execute the script",
      "run the program?",
      // "run it again" is the natural edit-then-re-run clause. Rejected as
      // a pronoun before, it fell to the model, which burned 14 rounds
      // and never executed the file (measured live, 2026-12-06).
      "run it again",
      "then run it again",
      "run it once more",
      "then run it with node",
    ]) {
      expect(isPronounRunClause(s), s).toBe(true);
    }
  });
  it("rejects qualified or literal commands", () => {
    for (const s of [
      "run it now",
      "run node calc.js",
      "run the tests",
      "test it",
      "run a command that prints hi",
    ]) {
      expect(isPronounRunClause(s), s).toBe(false);
    }
  });
});

describe("runtimeCandidatesForPath", () => {
  it("maps JavaScript extensions to node", () => {
    for (const f of ["a.js", "a.mjs", "a.cjs", "dir/a.JS"]) {
      expect(runtimeCandidatesForPath(f), f).toEqual([["node"]]);
    }
  });
  it("maps python to platform-appropriate interpreters", () => {
    const c = runtimeCandidatesForPath("calc.py");
    expect(c).not.toBeNull();
    const flat = c!.flat();
    expect(flat).toContain("python");
    if (process.platform === "win32") {
      expect(c![0][0]).toBe("python");
    } else {
      expect(c![0][0]).toBe("python3");
    }
  });
  it("returns null for unknown or non-executable extensions", () => {
    for (const f of ["a.txt", "a.md", "a.csv", "Makefile", "a.ts", "a.json"]) {
      expect(runtimeCandidatesForPath(f), f).toBeNull();
    }
  });
  it("maps shell scripts only on POSIX", () => {
    const c = runtimeCandidatesForPath("run.sh");
    if (process.platform === "win32") expect(c).toBeNull();
    else expect(c).toEqual([["sh"]]);
  });
});

describe("firstAvailableRuntime / executableOnPath", () => {
  it("finds node on PATH", () => {
    expect(executableOnPath("node")).toBe(true);
    expect(firstAvailableRuntime([["node"]])).toEqual(["node"]);
  });
  it("skips missing interpreters and returns null when none exist", () => {
    expect(firstAvailableRuntime([["definitely-not-a-real-binary-xyz"]])).toBeNull();
    expect(firstAvailableRuntime([["definitely-not-a-real-binary-xyz"], ["node"]])).toEqual(["node"]);
  });
});

describe("resolveRunnableFile", () => {
  it("verifies a real file inside the sandbox", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-runfile-"));
    try {
      writeFileSync(join(dir, "calc.js"), "console.log(1)");
      expect(resolveRunnableFile(dir, "calc.js")).toMatchObject({ ok: true });
      expect(resolveRunnableFile(dir, "missing.js")).toMatchObject({ ok: false });
      expect(resolveRunnableFile(dir, "../outside.js")).toMatchObject({ ok: false });
      expect(resolveRunnableFile(dir, "sub")).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lastWrittenPath", () => {
  const tc = (toolId: string, success: boolean, path?: string): AgentToolCallRecord => ({
    toolCallId: "t",
    toolId,
    toolName: toolId,
    inputs: path ? { path } : {},
    result: { status: success ? "success" : "failed", success, message: "", data: {} },
    durationMs: 1,
  });
  it("returns the most recent successful write_file path", () => {
    expect(lastWrittenPath([tc("project.write_file", true, "a.js"), tc("project.write_file", true, "b.py")])).toBe("b.py");
    expect(lastWrittenPath([tc("project.write_file", true, "a.js"), tc("project.write_file", false, "b.py")])).toBe("a.js");
    expect(lastWrittenPath([tc("project.read_file", true, "a.js")])).toBeNull();
    expect(lastWrittenPath([tc("project.write_file", true)])).toBeNull();
    expect(lastWrittenPath([])).toBeNull();
  });
});
