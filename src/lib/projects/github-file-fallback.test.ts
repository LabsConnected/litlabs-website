import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/github-pat", () => ({
  getUserGitHubOctokit: vi.fn(),
}));

import { getUserGitHubOctokit } from "@/lib/github-pat";
import {
  listGitHubProjectFiles,
  readGitHubProjectFile,
} from "./github-file-fallback";
import type { CanonicalProject } from "./types";

const getOctokitMock = vi.mocked(getUserGitHubOctokit);
const getContentMock = vi.fn();

const project = {
  id: "proj-1",
  userId: "user-1",
  sourceType: "github",
  githubInstallationId: 42,
  githubOwner: "LabsConnected",
  githubRepo: "litlabs-website",
  githubFullName: "LabsConnected/litlabs-website",
  githubBranch: "main",
  githubDefaultBranch: "main",
  workspaceBranch: "main",
  rootDirectory: ".",
} as unknown as CanonicalProject;

describe("GitHub actual-file fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getOctokitMock.mockResolvedValue({
      octokit: { rest: { repos: { getContent: getContentMock } } },
      method: "app",
      accountName: null,
    } as never);
  });

  it("lists actual repository entries read-only", async () => {
    getContentMock.mockResolvedValue({
      data: [
        { name: "src", type: "dir", path: "src", size: 0 },
        { name: "index.html", type: "file", path: "index.html", size: 12 },
        { name: "README.md", type: "file", path: "README.md", size: 20 },
      ],
    });

    const listing = await listGitHubProjectFiles(project, "user-1", ".");

    expect(getOctokitMock).toHaveBeenCalledWith("user-1", 42);
    expect(getContentMock).toHaveBeenCalledWith({
      owner: "LabsConnected",
      repo: "litlabs-website",
      path: "",
      ref: "main",
    });
    expect(listing).toEqual({
      entries: [
        { name: "src", type: "folder", path: "src", size: 0 },
        { name: "README.md", type: "file", path: "README.md", size: 20 },
        { name: "index.html", type: "file", path: "index.html", size: 12 },
      ],
      path: ".",
      source: "github-fallback",
      readOnly: true,
    });
  });

  it("reads and decodes an actual repository file", async () => {
    getContentMock.mockResolvedValue({
      data: {
        type: "file",
        content: Buffer.from("<h1>Actual</h1>").toString("base64"),
        size: 15,
        sha: "abc123",
      },
    });

    const file = await readGitHubProjectFile(project, "user-1", "index.html");

    expect(file).toMatchObject({
      content: "<h1>Actual</h1>",
      encoding: "utf-8",
      path: "index.html",
      source: "github-fallback",
      readOnly: true,
    });
  });

  it("honors rootDirectory and rejects traversal", async () => {
    getContentMock.mockResolvedValue({
      data: {
        type: "file",
        content: Buffer.from("body{}").toString("base64"),
        size: 6,
        sha: "def456",
      },
    });
    const nested = { ...project, rootDirectory: "apps/site" } as CanonicalProject;

    await readGitHubProjectFile(nested, "user-1", "style.css");
    expect(getContentMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: "apps/site/style.css" }),
    );

    await expect(
      readGitHubProjectFile(project, "user-1", "../secret.txt"),
    ).resolves.toBeNull();
  });

  it("returns null instead of inventing files when GitHub has none", async () => {
    getContentMock.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));

    await expect(listGitHubProjectFiles(project, "user-1", ".")).resolves.toBeNull();
    await expect(readGitHubProjectFile(project, "user-1", "index.html")).resolves.toBeNull();
  });
});
