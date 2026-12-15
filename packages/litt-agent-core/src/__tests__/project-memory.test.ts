import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  loadProjectMemory,
  formatProjectMemory,
  PROJECT_MEMORY_MAX_CHARS,
} from "../project-memory.js";

function projectDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-mem-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  return dir;
}

test("loads AGENTS.md from the project root", () => {
  const dir = projectDir({ "AGENTS.md": "Use pnpm. Never commit secrets.\n" });
  const memory = loadProjectMemory(dir);
  assert.equal(memory?.file, "AGENTS.md");
  assert.match(memory!.text, /Use pnpm/);
  assert.equal(memory!.truncated, false);
});

test("falls back to LITT.md when AGENTS.md is absent", () => {
  const dir = projectDir({ "LITT.md": "Windows-first conventions." });
  assert.equal(loadProjectMemory(dir)?.file, "LITT.md");
});

test("prefers AGENTS.md over LITT.md", () => {
  const dir = projectDir({ "AGENTS.md": "agents", "LITT.md": "litt" });
  assert.equal(loadProjectMemory(dir)?.text, "agents");
});

test("missing, empty and unreadable files yield null — never a failure", () => {
  assert.equal(loadProjectMemory(null), null);
  assert.equal(loadProjectMemory(projectDir({})), null);
  assert.equal(loadProjectMemory(projectDir({ "AGENTS.md": "   \n" })), null);
  assert.equal(loadProjectMemory(path.join(os.tmpdir(), "does-not-exist-litt")), null);
});

test("bounds what reaches the prompt and says it was truncated", () => {
  const dir = projectDir({ "AGENTS.md": "x".repeat(PROJECT_MEMORY_MAX_CHARS + 500) });
  const memory = loadProjectMemory(dir)!;
  assert.equal(memory.truncated, true);
  assert.ok(memory.text.length <= PROJECT_MEMORY_MAX_CHARS + 120);
  assert.match(memory.text, /truncated/);
});

test("the formatted block names its source file", () => {
  const dir = projectDir({ "AGENTS.md": "Rule one." });
  const block = formatProjectMemory(loadProjectMemory(dir));
  assert.match(block, /Project memory \(AGENTS\.md\)/);
  assert.match(block, /Rule one\./);
  assert.equal(formatProjectMemory(null), "");
});
