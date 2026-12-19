/**
 * files route — secret-pattern file protection (Larry, 2026-12-19).
 *
 * Live defect: the home project's Files window listed a `.env` file
 * with Delete and Rename buttons. Secret-pattern files (.env and
 * variants, private keys, credentials) are now hidden from listings
 * and refused on every action through this surface, even when
 * requested directly. Harness: the www-static branch harness from
 * route.www-static.test.ts (in-memory store, terminal unconfigured).
 */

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

describe("files route — secret-pattern protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    getProjectMock.mockResolvedValue(
      wwwProject({ workspaceId: "www-static-p1", workspaceStatus: "ready" }),
    );
    reprepareMock.mockResolvedValue("www-static-p1");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GET listing hides .env and private keys but keeps templates and normal files", async () => {
    store.set(".env", "SECRET=1");
    store.set(".env.local", "SECRET=2");
    store.set(".env.example", "SECRET=");
    store.set("id_rsa", "KEY");
    store.set("cert.pem", "KEY");
    store.set("index.html", "<h1>Hi</h1>");
    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: Array<{ name: string }> };
    const names = body.entries.map((e) => e.name).sort();
    expect(names).toEqual([".env.example", "index.html"]);
  });

  it("POST delete on .env is refused 403 and the file survives", async () => {
    store.set(".env", "SECRET=1");
    const res = await POST(postReq({ action: "delete", path: ".env" }), makeParams("p1"));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("SECRET_FILE_PROTECTED");
    expect(store.has(".env")).toBe(true);
  });

  it("POST read and write on .env are refused too", async () => {
    store.set(".env", "SECRET=1");
    const read = await POST(postReq({ action: "read", path: ".env" }), makeParams("p1"));
    expect(read.status).toBe(403);
    const write = await POST(
      postReq({ action: "write", path: ".env", content: "SECRET=2" }),
      makeParams("p1"),
    );
    expect(write.status).toBe(403);
    expect(store.get(".env")).toBe("SECRET=1");
  });

  it("POST rename TO a secret path is refused; renaming a normal file still works", async () => {
    store.set("index.html", "<h1>Hi</h1>");
    const toSecret = await POST(
      postReq({ action: "rename", path: "index.html", newPath: ".env" }),
      makeParams("p1"),
    );
    expect(toSecret.status).toBe(403);
    const normal = await POST(
      postReq({ action: "rename", path: "index.html", newPath: "home.html" }),
      makeParams("p1"),
    );
    expect(normal.status).toBe(200);
  });

  it("POST delete on a normal file still works (the guard is scoped to secrets)", async () => {
    store.set("index.html", "<h1>Hi</h1>");
    const res = await POST(postReq({ action: "delete", path: "index.html" }), makeParams("p1"));
    expect(res.status).toBe(200);
    expect(store.has("index.html")).toBe(false);
  });

  it("nested secret paths are refused (.ssh directory, config/.env.production)", async () => {
    const ssh = await POST(postReq({ action: "read", path: ".ssh/id_rsa" }), makeParams("p1"));
    expect(ssh.status).toBe(403);
    const nested = await POST(
      postReq({ action: "delete", path: "config/.env.production" }),
      makeParams("p1"),
    );
    expect(nested.status).toBe(403);
  });
});
