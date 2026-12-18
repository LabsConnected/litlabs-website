import "server-only";

import { getUserGitHubOctokit } from "@/lib/github-pat";
import type { CanonicalProject } from "@/lib/projects/types";

/**
 * Read-only actual-file fallback for GitHub-backed Studio projects.
 *
 * When the terminal/preview service is asleep, Code and static Preview
 * should still show the project's real repository files instead of a
 * blank pane or Railway's raw edge payload. This module never invents
 * files and never writes: it lists/reads exactly what GitHub returns
 * for the project's bound owner/repo/branch/root directory, using the
 * same GitHub App installation / PAT resolution as the project tools.
 */

export interface GitHubFallbackEntry {
  name: string;
  type: "file" | "folder";
  path: string;
  size?: number;
}

export interface GitHubFallbackListing {
  entries: GitHubFallbackEntry[];
  path: string;
  source: "github-fallback";
  readOnly: true;
}

export interface GitHubFallbackFile {
  content: string;
  encoding: "utf-8" | "base64";
  path: string;
  size: number;
  sha: string | null;
  source: "github-fallback";
  readOnly: true;
}

type GitHubProjectBinding = {
  owner: string;
  repo: string;
  branch: string;
  rootDirectory: string;
};

function cleanRelativePath(value: string | null | undefined, allowRoot = false): string | null {
  const normalized = (value ?? "").replace(/\\/g, "/").trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === ".") return allowRoot ? "" : null;
  if (normalized.startsWith("/") || normalized.includes("\0")) return null;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return segments.join("/");
}

function bindingFor(project: CanonicalProject): GitHubProjectBinding | null {
  let owner = project.githubOwner;
  let repo = project.githubRepo;
  if ((!owner || !repo) && project.githubFullName?.includes("/")) {
    const [fullOwner, ...rest] = project.githubFullName.split("/");
    owner = owner || fullOwner;
    repo = repo || rest.join("/");
  }
  if (!owner || !repo) return null;

  const rootDirectory = cleanRelativePath(project.rootDirectory, true);
  if (rootDirectory === null) return null;

  return {
    owner,
    repo,
    branch:
      project.githubBranch ||
      project.githubDefaultBranch ||
      project.workspaceBranch ||
      "main",
    rootDirectory,
  };
}

export function hasGitHubFileFallback(project: CanonicalProject | null | undefined): boolean {
  return Boolean(project && bindingFor(project));
}

function repoPath(binding: GitHubProjectBinding, path: string, allowRoot = false): string | null {
  const clean = cleanRelativePath(path, allowRoot);
  if (clean === null) return null;
  if (!binding.rootDirectory) return clean;
  return clean ? `${binding.rootDirectory}/${clean}` : binding.rootDirectory;
}

async function octokitFor(project: CanonicalProject, userId: string) {
  const binding = bindingFor(project);
  if (!binding) return null;
  const gh = await getUserGitHubOctokit(
    userId,
    project.githubInstallationId ?? undefined,
  ).catch(() => null);
  if (!gh) return null;
  return { binding, octokit: gh.octokit };
}

export async function listGitHubProjectFiles(
  project: CanonicalProject,
  userId: string,
  path: string,
): Promise<GitHubFallbackListing | null> {
  const resolved = await octokitFor(project, userId);
  if (!resolved) return null;
  const { binding, octokit } = resolved;
  const fullPath = repoPath(binding, path, true);
  if (fullPath === null) return null;

  try {
    const { data } = await octokit.rest.repos.getContent({
      owner: binding.owner,
      repo: binding.repo,
      path: fullPath,
      ref: binding.branch,
    });
    if (!Array.isArray(data)) return null;

    const displayPath = cleanRelativePath(path, true) || ".";
    const entries = data
      .filter((item) => item.type === "dir" || item.type === "file" || item.type === "symlink" || item.type === "submodule")
      .map((item) => ({
        name: item.name,
        type: item.type === "dir" ? "folder" as const : "file" as const,
        path: displayPath === "." ? item.name : `${displayPath}/${item.name}`,
        ...(typeof item.size === "number" ? { size: item.size } : {}),
      }))
      .sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1);

    return { entries, path: displayPath, source: "github-fallback", readOnly: true };
  } catch {
    return null;
  }
}

export async function readGitHubProjectFile(
  project: CanonicalProject,
  userId: string,
  path: string,
  encoding: "utf-8" | "base64" = "utf-8",
): Promise<GitHubFallbackFile | null> {
  const resolved = await octokitFor(project, userId);
  if (!resolved) return null;
  const { binding, octokit } = resolved;
  const fullPath = repoPath(binding, path);
  if (!fullPath) return null;

  try {
    const { data } = await octokit.rest.repos.getContent({
      owner: binding.owner,
      repo: binding.repo,
      path: fullPath,
      ref: binding.branch,
    });
    if (Array.isArray(data) || data.type !== "file" || typeof data.content !== "string") {
      return null;
    }
    const base64 = data.content.replace(/\s+/g, "");
    const content = encoding === "base64"
      ? base64
      : Buffer.from(base64, "base64").toString("utf-8");
    return {
      content,
      encoding,
      path: cleanRelativePath(path) ?? path,
      size: typeof data.size === "number" ? data.size : Buffer.byteLength(content),
      sha: typeof data.sha === "string" ? data.sha : null,
      source: "github-fallback",
      readOnly: true,
    };
  } catch {
    return null;
  }
}

export async function readGitHubProjectText(
  project: CanonicalProject,
  userId: string,
  path: string,
): Promise<string | null> {
  const file = await readGitHubProjectFile(project, userId, path, "utf-8");
  return file?.content ?? null;
}
