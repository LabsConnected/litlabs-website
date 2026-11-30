/**
 * Regression test for a real bug found while running the new
 * `litt workspace-hygiene` command (item 8) against the actual
 * canonical repo: the command parsed its OWN `--cwd` flag out of
 * `args`, but index.ts's top-level dispatcher already consumes
 * `--cwd` from argv before any command handler runs and promotes it
 * to the LITT_CWD env var (see index.ts's "Project cwd override").
 * `workspaceHygieneCommand`'s own `flagValue(args, "--cwd")` therefore
 * always found nothing and silently fell back to `process.cwd()` —
 * scanning whatever directory the CLI process happened to start in,
 * never the directory the caller actually asked for. Confirmed against
 * the real canonical repo: it reported "No untracked top-level
 * entries" against a repo that `git status` shows has 73.
 *
 * Fixed by reading resolveProjectCwd() (LITT_CWD env, matching every
 * other command's convention) instead of re-parsing argv. This test
 * exercises the command exactly the way the dispatcher invokes it —
 * via the LITT_CWD env var, not a `--cwd` argv flag the handler would
 * never actually see.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { workspaceHygieneCommand } from "../commands/workspace-hygiene.js";

let repoDir = "";
let elsewhereDir = "";
let logSpy: ReturnType<typeof vi.spyOn>;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function loggedLines(): string {
  return logSpy.mock.calls.map((call) => String(call[0])).join("\n");
}

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), "litt-hygiene-cmd-repo-"));
  elsewhereDir = mkdtempSync(join(tmpdir(), "litt-hygiene-cmd-elsewhere-"));
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "x" }));
  git(repoDir, "init", "-q");
  git(repoDir, "-c", "user.email=t@t.com", "-c", "user.name=t", "add", "package.json");
  git(repoDir, "-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
  writeFileSync(join(repoDir, "untracked-notes.md"), "hello");

  delete process.env.LITT_CWD;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.LITT_CWD;
  rmSync(repoDir, { recursive: true, force: true });
  rmSync(elsewhereDir, { recursive: true, force: true });
});

describe("workspaceHygieneCommand cwd resolution", () => {
  it("scans the LITT_CWD-resolved directory (what the global --cwd flag actually becomes), not process.cwd()", async () => {
    // Exactly what index.ts's dispatcher does for a real `--cwd <path>`
    // flag: it is already stripped from argv by the time a command
    // handler runs, and promoted to this env var instead.
    process.env.LITT_CWD = repoDir;

    const exitCode = await workspaceHygieneCommand(["scan"]);

    expect(exitCode).toBe(0);
    expect(loggedLines()).toContain("untracked-notes.md");
  });

  it("does NOT scan an unrelated directory when LITT_CWD names a different one", async () => {
    process.env.LITT_CWD = elsewhereDir; // has no untracked entries at all

    const exitCode = await workspaceHygieneCommand(["scan"]);

    expect(exitCode).toBe(0);
    expect(loggedLines()).not.toContain("untracked-notes.md");
  });
});
