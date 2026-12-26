/**
 * Brain V1 Slice 2 — resolves the current commit/branch for a repo checkout,
 * to feed project-knowledge-indexer.ts's indexProjectKnowledge(). Uses
 * execFileSync (argv array, no shell) rather than a shell string, even
 * though repoPath here is expected to be a trusted server-side path, not
 * user input — consistent with this session's command-injection discipline
 * elsewhere.
 */

import { execFileSync } from "node:child_process";
import { assertHostExecutionPermitted } from "@/lib/host-execution-guard";

export interface GitFacts {
  commitSha: string;
  branch: string;
}

export function gatherGitFacts(repoPath: string): GitFacts {
  assertHostExecutionPermitted("litt-intelligence/repo-git-facts");
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { commitSha, branch };
}
