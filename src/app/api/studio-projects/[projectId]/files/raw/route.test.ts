import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/studio-projects/[projectId]/files/raw/route";

/**
 * Walk fix (2026-12-18), item 8 — Media window broken pictures: the
 * raw file route was terminal-only, so every image of a www-static
 * project (whose files live in the www file store) failed to load
 * and the Media/Images window showed broken pictures. These tests
 * pin the www-static branch: bytes served from the www store, the
 * terminal never consulted, ownership still enforced, and the
 * terminal path untouched for terminal projects.
 */

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/projects/project-repository", () => ({
  getProject: vi.fn(),
  verifyProjectWorkspace: vi.fn(),
}));

vi.mock("@/lib/studio/www-static-workspace", () => {
  class WwwStaticFileError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return {
    isWwwStaticProject: vi.fn(),
    isWwwStaticWorkspaceId: vi.fn(),
    readWwwStaticFile: vi.fn(),
    WwwStaticFileError,
  };
});

vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "test-token", expiresAt: Date.now() + 60000 })),
}));

vi.mock("@/lib/terminal-config", () => ({
  requireTerminalBaseUrl: vi.fn(() => "https://terminal.test"),
  terminalNotConfiguredResponse: vi.fn(() => null),
}));

import { auth } from "@/lib/auth";
import { getProject, verifyProjectWorkspace } from "@/lib/projects/project-repository";
import {
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  readWwwStaticFile,
  WwwStaticFileError,
} from "@/lib/studio/www-static-workspace";
import { terminalNotConfiguredResponse } from "@/lib/terminal-config";

const authMock = vi.mocked(auth);
const getProjectMock = vi.mocked(getProject);
const verifyWorkspaceMock = vi.mocked(verifyProjectWorkspace);
const isWwwStaticProjectMock = vi.mocked(isWwwStaticProject);
const isWwwStaticWorkspaceIdMock = vi.mocked(isWwwStaticWorkspaceId);
const readWwwStaticFileMock = vi.mocked(readWwwStaticFile);
const terminalNotConfiguredMock = vi.mocked(terminalNotConfiguredResponse);

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeRequest(path: string) {
  return new NextRequest(
    `https://x.test/api/studio-projects/proj-1/files/raw?path=${encodeURIComponent(path)}`,
  );
}

function makeParams(projectId: string) {
  return { params: Promise.resolve({ projectId }) };
}

describe("GET /api/studio-projects/[projectId]/files/raw — www-static branch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    terminalNotConfiguredMock.mockReturnValue(null as never);
    getProjectMock.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      workspaceId: "www-static:proj-1",
      sourceType: "managed",
      githubFullName: null,
      templateId: "static",
    } as never);
    isWwwStaticProjectMock.mockReturnValue(true as never);
    isWwwStaticWorkspaceIdMock.mockReturnValue(true as never);
  });

  it("serves a www-static project's image bytes without touching the terminal", async () => {
    readWwwStaticFileMock.mockResolvedValue({
      content: PNG_BYTES.toString("base64"),
      size: PNG_BYTES.length,
      encoding: "base64",
      workspaceId: "www-static:proj-1",
    } as never);

    const res = await GET(makeRequest("images/hero.png"), makeParams("proj-1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(buffer.equals(PNG_BYTES)).toBe(true);
    expect(readWwwStaticFileMock).toHaveBeenCalledWith("proj-1", "images/hero.png", "base64");
    expect(verifyWorkspaceMock).not.toHaveBeenCalled();
  });

  it("serves www-static even while the terminal is not configured", async () => {
    terminalNotConfiguredMock.mockReturnValue(
      new Response(JSON.stringify({ error: "Terminal unavailable" }), { status: 503 }) as never,
    );
    readWwwStaticFileMock.mockResolvedValue({
      content: PNG_BYTES.toString("base64"),
      size: PNG_BYTES.length,
      encoding: "base64",
      workspaceId: "www-static:proj-1",
    } as never);

    const res = await GET(makeRequest("images/gallery-3.jpg"), makeParams("proj-1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
  });

  it("answers 404 from the www store for a missing file", async () => {
    readWwwStaticFileMock.mockRejectedValue(new WwwStaticFileError("File not found", 404) as never);
    const res = await GET(makeRequest("images/missing.png"), makeParams("proj-1"));
    expect(res.status).toBe(404);
  });

  it("never serves another user's project (getProject ownership gate)", async () => {
    getProjectMock.mockResolvedValue(null as never);
    const res = await GET(makeRequest("images/hero.png"), makeParams("proj-1"));
    // Not www-static for this caller → falls to the terminal path,
    // whose workspace verification refuses.
    expect(readWwwStaticFileMock).not.toHaveBeenCalled();
    expect(res.status).not.toBe(200);
  });

  it("leaves terminal projects on the terminal path", async () => {
    isWwwStaticProjectMock.mockReturnValue(false as never);
    verifyWorkspaceMock.mockResolvedValue({ workspaceId: "ws-1" } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ content: PNG_BYTES.toString("base64"), size: PNG_BYTES.length, encoding: "base64" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const res = await GET(makeRequest("images/hero.png"), makeParams("proj-1"));
    expect(res.status).toBe(200);
    expect(readWwwStaticFileMock).not.toHaveBeenCalled();
    expect(verifyWorkspaceMock).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("rejects traversal paths before any store read", async () => {
    const res = await GET(makeRequest("../secret.png"), makeParams("proj-1"));
    expect(res.status).toBe(400);
    expect(readWwwStaticFileMock).not.toHaveBeenCalled();
  });
});
