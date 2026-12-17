import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/studio-projects/[projectId]/files/route";

/**
 * files route — www-hosted static workspace branch (Option B).
 *
 * A static-template managed project with no terminal workspace is
 * served from the www file store. The terminal is deliberately
 * "not configured" in these tests: if the branch fell through to the
 * terminal path, every call would come back as the sleeping-service
 * 503 instead of real file data.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
  getProject: vi.fn(),
}));
vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "t", expiresAt: Date.now() + 60000 })),
}));
vi.mock("@/lib/file-audit", () => ({ logFileOperation: vi.fn() }));
vi.mock("@/lib/studio/workspace-recovery", () => ({
  ensureWorkspaceAlive: vi.fn(),
  reprepareWorkspace: vi.fn(),
  normalizeFileError: vi.fn((s: string) => s),
}));
vi.mock("@/lib/terminal-config", () => ({
  requireTerminalBaseUrl: vi.fn(() => {
    throw new Error("terminal not configured");
  }),
  terminalNotConfiguredResponse: vi.fn(
    () =>
      new Response(JSON.stringify({ error: "sleeping" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
  ),
}));
vi.mock("@/lib/projects/github-file-fallback", () => ({
  listGitHubProjectFiles: vi.fn(async () => null),
  readGitHubProjectFile: vi.fn(async () => null),
}));

// In-memory stand-in for the www store module: same shapes, no DB.
const store = new Map<string, string>();
vi.mock("@/lib/studio/www-static-workspace", () => {
  class WwwStaticFileError extends Error {
    status: number;
    code?: string;
    currentSha256?: string;
    constructor(message: string, status: number, opts?: { code?: string; currentSha256?: string }) {
      super(message);
      this.status = status;
      this.code = opts?.code;
      this.currentSha256 = opts?.currentSha256;
    }
  }
  return {
    WwwStaticFileError,
    isWwwStaticProject: vi.fn(
      (p: { sourceType?: string; githubFullName?: string | null; templateId?: string | null }) =>
        p.sourceType !== "github" && !p.githubFullName && p.templateId !== "nextjs",
    ),
    isWwwStaticWorkspaceId: vi.fn(
      (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
    ),
    listWwwStaticFiles: vi.fn(async (_projectId: string, dir: string) => {
      const prefix = dir === "." ? "" : `${dir}/`;
      const names = new Set<string>();
      for (const key of store.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest && !rest.includes("/")) names.add(rest);
      }
      return {
        entries: [...names].map((name) => ({ name, type: "file" })),
        workspaceId: "www-static-p1",
      };
    }),
    readWwwStaticFile: vi.fn(async (_projectId: string, path: string) => {
      const content = store.get(path);
      if (content === undefined) throw new WwwStaticFileError("File not found", 404);
      return { content, size: content.length, encoding: "utf-8", workspaceId: "www-static-p1" };
    }),
    writeWwwStaticFile: vi.fn(
      async (_projectId: string, path: string, content: string, _enc?: string, expectedSha256?: string) => {
        if (expectedSha256 !== undefined) {
          throw new WwwStaticFileError("Revision conflict", 409, {
            code: "REVISION_CONFLICT",
            currentSha256: "abc123",
          });
        }
        store.set(path, content);
        return { saved: true, workspaceId: "www-static-p1" };
      },
    ),
    deleteWwwStaticPath: vi.fn(async (_projectId: string, path: string) => {
      if (!store.delete(path)) throw new WwwStaticFileError("Path not found", 404);
      return { deleted: true, workspaceId: "www-static-p1" };
    }),
    mkdirWwwStaticPath: vi.fn(async () => ({ created: true, workspaceId: "www-static-p1" })),
    renameWwwStaticPath: vi.fn(async () => ({ renamed: true, workspaceId: "www-static-p1" })),
  };
});

import { auth } from "@/lib/auth";
import { getProject } from "@/lib/projects/project-repository";
import { reprepareWorkspace } from "@/lib/studio/workspace-recovery";
import type { CanonicalProject } from "@/lib/projects/types";

const authMock = vi.mocked(auth);
const getProjectMock = vi.mocked(getProject);
const reprepareMock = vi.mocked(reprepareWorkspace);

const wwwProject = (overrides: Partial<CanonicalProject> = {}) =>
  ({
    id: "p1",
    userId: "user-1",
    sourceType: "blank",
    templateId: "blank-static",
    githubFullName: null,
    workspaceId: null,
    workspaceStatus: "not_prepared",
    ...overrides,
  }) as unknown as CanonicalProject;

function makeParams(projectId: string) {
  return { params: Promise.resolve({ projectId }) };
}

function postReq(body: unknown) {
  return new Request("https://x.test/api/studio-projects/p1/files", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

describe("files route — www static branch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    getProjectMock.mockResolvedValue(wwwProject());
    reprepareMock.mockImplementation(async () => {
      getProjectMock.mockResolvedValue(
        wwwProject({ workspaceId: "www-static-p1", workspaceStatus: "ready" }),
      );
      return "www-static-p1";
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GET auto-provisions the www workspace and lists from the store, terminal unconfigured", async () => {
    store.set("index.html", "<h1>Hi</h1>");
    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );
    expect(res.status).toBe(200);
    expect(reprepareMock).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { entries: Array<{ name: string }> };
    expect(body.entries).toEqual([{ name: "index.html", type: "file" }]);
  });

  it("POST write then read round-trips through the store", async () => {
    getProjectMock.mockResolvedValue(
      wwwProject({ workspaceId: "www-static-p1", workspaceStatus: "ready" }),
    );
    const write = await POST(
      postReq({ action: "write", path: "index.html", content: "<h1>Bakery</h1>" }),
      makeParams("p1"),
    );
    expect(write.status).toBe(200);

    const read = await POST(
      postReq({ action: "read", path: "index.html" }),
      makeParams("p1"),
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as { content: string };
    expect(body.content).toBe("<h1>Bakery</h1>");
    expect(reprepareMock).not.toHaveBeenCalled();
  });

  it("POST write with a stale revision returns the 409 conflict shape", async () => {
    getProjectMock.mockResolvedValue(
      wwwProject({ workspaceId: "www-static-p1", workspaceStatus: "ready" }),
    );
    const res = await POST(
      postReq({ action: "write", path: "index.html", content: "x", expectedSha256: "stale" }),
      makeParams("p1"),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string; currentSha256?: string };
    expect(body.code).toBe("REVISION_CONFLICT");
    expect(body.currentSha256).toBe("abc123");
  });

  it("a terminal-backed static project does NOT take the www branch", async () => {
    getProjectMock.mockResolvedValue(
      wwwProject({ workspaceId: "ws-terminal", workspaceStatus: "ready" }),
    );
    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );
    // Fell through to the terminal path, which is unconfigured here:
    // the github fallback has nothing, so the sleeping response stands.
    expect(res.status).toBe(503);
    expect(reprepareMock).not.toHaveBeenCalled();
  });
});
