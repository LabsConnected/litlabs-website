import { describe, it, expect, vi, beforeEach } from "vitest";
import { inflateRawSync } from "zlib";
import { NextRequest } from "next/server";
import { GET } from "./route";

/**
 * Export route — www-hosted static workspace branch (Option B,
 * 2026-12-17). A static-template managed project with no terminal
 * workspace must export from `project_files` directly; the terminal is
 * deliberately "not configured" in these tests — if the branch fell
 * through to the terminal path, export would 503 instead of returning a
 * real archive built from the www store.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
  getProject: vi.fn(),
}));
vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "t", expiresAt: Date.now() + 60_000 })),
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
vi.mock("@/lib/studio/workspace-recovery", () => ({
  ensureWorkspaceAlive: vi.fn(),
  reprepareWorkspace: vi.fn(),
  normalizeFileError: vi.fn((m: string) => m),
}));

const wwwStore = new Map<string, Buffer>();
vi.mock("@/lib/studio/www-static-workspace", () => ({
  isWwwStaticProject: vi.fn(
    (p: { sourceType?: string; githubFullName?: string | null; templateId?: string | null }) =>
      p.sourceType !== "github" && !p.githubFullName && p.templateId !== "nextjs",
  ),
  isWwwStaticWorkspaceId: vi.fn(
    (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
  ),
  listAllWwwStaticPaths: vi.fn(async () => [...wwwStore.keys()]),
  readWwwStaticFile: vi.fn(async (_projectId: string, path: string) => {
    const data = wwwStore.get(path);
    if (!data) throw Object.assign(new Error("File not found"), { status: 404 });
    return { content: data.toString("base64"), size: data.length, encoding: "base64" };
  }),
}));

import { auth } from "@/lib/auth";
import { getProject } from "@/lib/projects/project-repository";
import type { CanonicalProject } from "@/lib/projects/types";

const authMock = vi.mocked(auth);
const getProjectMock = vi.mocked(getProject);

function makeParams() {
  return { params: Promise.resolve({ projectId: "p1" }) };
}

const wwwProject = (overrides: Partial<CanonicalProject> = {}) =>
  ({
    id: "p1",
    name: "My Site",
    userId: "user-1",
    sourceType: "blank",
    templateId: "blank-static",
    githubFullName: null,
    workspaceId: "www-static-p1",
    workspaceStatus: "ready",
    ...overrides,
  }) as unknown as CanonicalProject;

/** Parse a ZIP's central directory and inflate every entry (shared shape
 *  with route.test.ts's own helper — kept local since each test file is
 *  independent and these are a handful of lines). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const eocdAt = buf.lastIndexOf(0x06054b50);
  expect(eocdAt).toBeGreaterThan(-1);
  const count = buf.readUInt16LE(eocdAt + 10);
  let ptr = buf.readUInt32LE(eocdAt + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(ptr)).toBe(0x02014b50);
    const method = buf.readUInt16LE(ptr + 10);
    const compressed = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localAt = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf-8");
    const lNameLen = buf.readUInt16LE(localAt + 26);
    const lExtraLen = buf.readUInt16LE(localAt + 28);
    const dataStart = localAt + 30 + lNameLen + lExtraLen;
    const stored = buf.subarray(dataStart, dataStart + compressed);
    out.set(name, method === 8 ? inflateRawSync(stored) : stored);
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

describe("export route — www static branch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wwwStore.clear();
    authMock.mockResolvedValue({ userId: "user-1", clerkId: "user-1" } as never);
    getProjectMock.mockResolvedValue(wwwProject());
  });

  it("exports a www-static project's real persisted files as a ZIP", async () => {
    wwwStore.set("index.html", Buffer.from("<h1>LiTT STUDIO VERIFIED</h1>"));
    wwwStore.set("assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("x-export-file-count")).toBe("2");
    const zip = unzip(Buffer.from(await res.arrayBuffer()));
    expect(zip.get("index.html")?.toString("utf-8")).toBe("<h1>LiTT STUDIO VERIFIED</h1>");
    expect(zip.get("assets/logo.png")).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("returns 409 when the project has no files yet", async () => {
    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());
    expect(res.status).toBe(409);
  });

  it("filters out an unsafe path defensively instead of packing it", async () => {
    wwwStore.set("index.html", Buffer.from("safe"));
    wwwStore.set("../escape.txt", Buffer.from("should never be packed"));
    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-export-file-count")).toBe("1");
    const zip = unzip(Buffer.from(await res.arrayBuffer()));
    expect([...zip.keys()]).toEqual(["index.html"]);
  });

  it("falls through to the terminal path (and 503s, terminal unconfigured) for a project the caller cannot access", async () => {
    getProjectMock.mockRejectedValue(new Error("not found"));
    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());
    expect(res.status).toBe(503);
  });

  it("customer isolation: user B's export request for user A's project serves nothing (deterministic, no live model)", async () => {
    // getProject's real implementation scopes its own query by userId
    // (.eq("user_id", userId)) — a project owned by a DIFFERENT user
    // simply isn't found, exactly like this mock models it. Set up
    // real content under "user-1" (project owner), then request export
    // as "user-2" against the SAME projectId.
    wwwStore.set("index.html", Buffer.from("<h1>User A's private site</h1>"));
    authMock.mockResolvedValue({ userId: "user-2", clerkId: "user-2" } as never);
    getProjectMock.mockImplementation(async (_projectId: string, userId: string) => {
      if (userId !== "user-1") return null; // the real scoped query's behavior for a non-owner
      return wwwProject();
    });

    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());

    // Never a 200 with user A's content — falls through to the (here
    // unconfigured) terminal path instead of serving anything from the
    // www store.
    expect(res.status).not.toBe(200);
    const body = await res.text();
    expect(body).not.toContain("User A's private site");
  });

  it("does not use the www branch for a GitHub-backed project", async () => {
    getProjectMock.mockResolvedValue(wwwProject({ githubFullName: "acme/site", workspaceId: null }));
    const res = await GET(new NextRequest("https://x.test/api/studio-projects/p1/export"), makeParams());
    // Falls through to the terminal path, which this suite leaves unconfigured.
    expect(res.status).toBe(503);
  });
});
