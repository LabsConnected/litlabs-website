import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { gatherGitFacts } from "../repo-git-facts";

describe("gatherGitFacts", () => {
  it("resolves the current commit and branch of this actual repo checkout", () => {
    // Running inside a real git worktree (the Brain V1 slice-1 worktree) —
    // exercise the real git calls rather than mocking child_process, since
    // this function has nothing to verify except "does it return what git
    // itself says," which is more honestly checked against the real thing.
    const facts = gatherGitFacts(process.cwd());

    expect(facts.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof facts.branch).toBe("string");
    expect(facts.branch.length).toBeGreaterThan(0);
  });

  it("throws on a path that is not a git repository", () => {
    expect(() => gatherGitFacts(tmpdir())).toThrow();
  });
});
