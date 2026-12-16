import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  GET,
  POST,
} from "@/app/api/studio-projects/[projectId]/files/route";

/**
 * files route — upstream-404 scoping (regression).
 *
 * Demonstrated failure: the route treated ANY terminal-server 404 as a lost
 * workspace and ran ensureWorkspaceAlive re-provisioning on routine
 * file-level misses. Only an upstream body of exactly "Workspace not found"
 * justifies recovery; "File not found" / "Path not found" pass through.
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
  requireTerminalBaseUrl: vi.fn(() => "https://terminal.test"),
  terminalNotConfiguredResponse: vi.fn(() => null),
}));
vi.mock("@/lib/projects/github-file-fallback", () => ({
  listGitHubProjectFiles: vi.fn(),
  readGitHubProjectFile: vi.fn(),
}));

import { auth } from "@/lib/auth";
import { getProject, verifyProjectWorkspace } from "@/lib/projects/project-repository";
import {
  listGitHubProjectFiles,
  readGitHubProjectFile,
} from "@/lib/projects/github-file-fallback";
import { ensureWorkspaceAlive, reprepareWorkspace } from "@/lib/studio/workspace-recovery";

const authMock = vi.mocked(auth);
const verifyMock = vi.mocked(verifyProjectWorkspace);
const recoverMock = vi.mocked(ensureWorkspaceAlive);
const reprepareMock = vi.mocked(reprepareWorkspace);
const getProjectMock = vi.mocked(getProject);
const listFallbackMock = vi.mocked(listGitHubProjectFiles);
const readFallbackMock = vi.mocked(readGitHubProjectFile);

function makeParams(projectId: string) {
  return { params: Promise.resolve({ projectId }) };
}
function upstream(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("studio-projects files route — 404 scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    verifyMock.mockResolvedValue({ workspaceId: "ws-1" } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("POST read: file-level 404 passes through WITHOUT workspace recovery", async () => {
    const fetchMock = vi.fn(async () => upstream(404, { error: "File not found" }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(
      new Request("https://x.test/api/studio-projects/p1/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "missing.html" }),
      }) as unknown as import("next/server").NextRequest,
      makeParams("p1"),
    );

    expect(res.status).toBe(404);
    expect(recoverMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("POST read: workspace-level 404 triggers recovery and retries once", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }))
      .mockResolvedValueOnce(upstream(200, { content: "<html/>" }));
    vi.stubGlobal("fetch", fetchMock);
    recoverMock.mockResolvedValue({ reprepared: true, workspaceId: "ws-1b" } as never);

    const res = await POST(
      new Request("https://x.test/api/studio-projects/p1/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "index.html" }),
      }) as unknown as import("next/server").NextRequest,
      makeParams("p1"),
    );

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });

  it("GET list: file-level 404 passes through WITHOUT workspace recovery", async () => {
    const fetchMock = vi.fn(async () => upstream(404, { error: "Path not found" }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=sub"),
      makeParams("p1"),
    );

    expect(res.status).toBe(404);
    expect(recoverMock).not.toHaveBeenCalled();
  });
});

describe("studio-projects files route — GET workspaceRecovery signal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    verifyMock.mockResolvedValue({ workspaceId: "ws-1" } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function getList() {
    return GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );
  }

  it("carries workspaceRecovery with the restored deployment id after a healed listing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }))
      .mockResolvedValueOnce(upstream(200, { files: [{ name: "index.html" }], path: "." }));
    vi.stubGlobal("fetch", fetchMock);
    recoverMock.mockResolvedValue({
      reprepared: true,
      workspaceId: "ws-1b",
      restoredFromDeploymentId: "dep-1",
    } as never);

    const res = await getList();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.files).toEqual([{ name: "index.html" }]);
    expect(body.workspaceRecovery).toEqual({
      reprepared: true,
      restoredFromDeploymentId: "dep-1",
    });
  });

  it("carries the content-loss verdict when recovery could not restore the snapshot", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }))
      .mockResolvedValueOnce(upstream(200, { files: [{ name: "index.html" }], path: "." }));
    vi.stubGlobal("fetch", fetchMock);
    recoverMock.mockResolvedValue({
      reprepared: true,
      workspaceId: "ws-1b",
      contentLoss: true,
      survivingDeploymentId: "dep-9",
    } as never);

    const res = await getList();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.workspaceRecovery).toEqual({
      reprepared: true,
      contentLoss: true,
      survivingDeploymentId: "dep-9",
    });
  });

  it("escalates ONCE to a full prepare when the heal ran but restored nothing live", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }))
      .mockResolvedValueOnce(upstream(200, { files: [{ name: "index.html" }], path: "." }));
    vi.stubGlobal("fetch", fetchMock);
    // The bounded heal attempted a re-prepare but the descriptor still
    // does not resolve (mirror heal failed, dead ID served). The route
    // must NOT retry the dead ID and pass the 404 through — it
    // escalates to one full prepare and retries against its result.
    recoverMock.mockResolvedValue({ reprepared: false, healFailed: true, workspaceId: "ws-1" } as never);
    reprepareMock.mockResolvedValue("ws-2" as never);

    const res = await getList();

    expect(res.status).toBe(200);
    expect(reprepareMock).toHaveBeenCalledTimes(1);
    expect(reprepareMock).toHaveBeenCalledWith("p1", "user-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryHeaders = (fetchMock.mock.calls[1][1] as { headers: Record<string, string> }).headers;
    expect(retryHeaders["X-Workspace-Id"]).toBe("ws-2");
    const body = await res.json();
    expect(body.files).toEqual([{ name: "index.html" }]);
    expect(body.workspaceRecovery).toEqual({ reprepared: true });
  });

  it("does NOT escalate when no heal ran (workspace alive per the internal check)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }));
    vi.stubGlobal("fetch", fetchMock);
    recoverMock.mockResolvedValue({ reprepared: false, workspaceId: "ws-1" } as never);

    const res = await getList();

    expect(res.status).toBe(404);
    expect(reprepareMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("POST read: escalates to a full prepare on a failed heal, same as GET", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404, { error: "Workspace not found" }))
      .mockResolvedValueOnce(upstream(200, { content: "<html/>" }));
    vi.stubGlobal("fetch", fetchMock);
    recoverMock.mockResolvedValue({ reprepared: false, healFailed: true, workspaceId: "ws-1" } as never);
    reprepareMock.mockResolvedValue("ws-2" as never);

    const res = await POST(
      new Request("https://x.test/api/studio-projects/p1/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "index.html" }),
      }) as unknown as import("next/server").NextRequest,
      makeParams("p1"),
    );

    expect(res.status).toBe(200);
    expect(reprepareMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leaves a listing that needed no recovery byte-identical (no workspaceRecovery field)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(200, { files: [{ name: "index.html" }], path: "." }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await getList();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ files: [{ name: "index.html" }], path: "." });
    expect(recoverMock).not.toHaveBeenCalled();
  });
});

describe("studio-projects files route — slept service actual-file fallback", () => {
  const slept = {
    status: "error",
    code: 404,
    message: "Application not found",
    request_id: "_Spweab6SFyFNH4q0_TJvA",
  };
  const githubProject = {
    id: "p1",
    userId: "user-1",
    workspaceId: "ws-1",
    sourceType: "github",
    githubOwner: "LabsConnected",
    githubRepo: "litlabs-website",
    githubBranch: "main",
    rootDirectory: ".",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user-1" } as never);
    verifyMock.mockResolvedValue({ workspaceId: "ws-1" } as never);
    getProjectMock.mockResolvedValue(githubProject as never);
    listFallbackMock.mockResolvedValue(null);
    readFallbackMock.mockResolvedValue(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("GET list serves actual GitHub files instead of raw Railway JSON or recovery", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => upstream(404, slept)));
    listFallbackMock.mockResolvedValue({
      entries: [{ name: "index.html", type: "file", path: "index.html", size: 12 }],
      path: ".",
      source: "github-fallback",
      readOnly: true,
    });

    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries).toEqual([
      { name: "index.html", type: "file", path: "index.html", size: 12 },
    ]);
    expect(body).toMatchObject({ source: "github-fallback", readOnly: true });
    expect(recoverMock).not.toHaveBeenCalled();
    expect(reprepareMock).not.toHaveBeenCalled();
  });

  it("POST read serves the actual GitHub file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => upstream(404, slept)));
    readFallbackMock.mockResolvedValue({
      content: "<h1>Actual</h1>",
      encoding: "utf-8",
      path: "index.html",
      size: 15,
      sha: "abc",
      source: "github-fallback",
      readOnly: true,
    });

    const res = await POST(
      new Request("https://x.test/api/studio-projects/p1/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "index.html" }),
      }) as unknown as import("next/server").NextRequest,
      makeParams("p1"),
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      content: "<h1>Actual</h1>",
      source: "github-fallback",
      readOnly: true,
    });
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it("POST write returns plain sleeping 503 and never raw edge JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => upstream(404, slept)));

    const res = await POST(
      new Request("https://x.test/api/studio-projects/p1/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "write", path: "index.html", content: "x" }),
      }) as unknown as import("next/server").NextRequest,
      makeParams("p1"),
    );

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("TERMINAL_UNAVAILABLE");
    expect(body.error).toContain("File service is asleep");
    expect(JSON.stringify(body)).not.toContain("Application not found");
    expect(JSON.stringify(body)).not.toContain("request_id");
  });

  it("GET with no GitHub fallback returns plain sleeping 503", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => upstream(404, slept)));

    const res = await GET(
      new NextRequest("https://x.test/api/studio-projects/p1/files?path=."),
      makeParams("p1"),
    );

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toContain("File service is asleep");
    expect(JSON.stringify(body)).not.toContain("Application not found");
  });
});
