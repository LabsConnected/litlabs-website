// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  from: vi.fn(),
  resolveCurrentProject: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({ from: mocks.from }),
}));
vi.mock("@/lib/projects/resolve-current-project", () => ({
  resolveCurrentProject: mocks.resolveCurrentProject,
}));

import { GET, POST } from "./route";

function getReq(query = "") {
  return new NextRequest(`http://localhost/api/project/active${query}`);
}

describe("GET /api/project/active — latent auto-open closed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: "user-1" });
  });

  it("returns clean start without naming a project, never reading the stored active row", async () => {
    const res = await GET(getReq());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ projectId: null });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.resolveCurrentProject).not.toHaveBeenCalled();
  });

  it("resolves only the explicitly named, owned project", async () => {
    mocks.resolveCurrentProject.mockResolvedValue({
      projectId: "p-1",
      projectName: "Roofing",
      repositoryFullName: null,
      repositoryOwner: null,
      repositoryName: null,
      activeBranch: null,
      defaultBranch: null,
      source: "studio_projects",
    });
    const res = await GET(getReq("?projectId=p-1"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ projectId: "p-1" });
    expect(mocks.resolveCurrentProject).toHaveBeenCalledWith({
      explicitProjectId: "p-1",
      userId: "user-1",
    });
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("unknown or foreign explicit id stays clean, never falls back to history", async () => {
    mocks.resolveCurrentProject.mockResolvedValue(null);
    const res = await GET(getReq("?projectId=someone-elses"));
    await expect(res.json()).resolves.toEqual({ projectId: null });
  });

  it("requires auth", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    expect((await GET(getReq("?projectId=p-1"))).status).toBe(401);
  });
});

describe("POST /api/project/active — explicit selection record", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: "user-1" });
  });

  it("validates ownership before recording the selection", async () => {
    mocks.resolveCurrentProject.mockResolvedValue(null);
    const res = await POST(
      new NextRequest("http://localhost/api/project/active", {
        method: "POST",
        body: JSON.stringify({ projectId: "foreign" }),
      }),
    );
    expect(res.status).toBe(404);
    expect(mocks.from).not.toHaveBeenCalled();
  });
});
