import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Mock auth
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

// Mock the project repository — the route's only data path.
vi.mock("@/lib/projects/project-repository", () => ({
  getProject: vi.fn(),
  deleteProject: vi.fn(),
  renameProject: vi.fn(),
}));

import { auth } from "@/lib/auth";
import { getProject, deleteProject } from "@/lib/projects/project-repository";
import { DELETE } from "@/app/api/studio-projects/[projectId]/route";

const HOME_PROJECT = {
  id: "proj-home",
  userId: "user-A",
  name: "LiTT Home",
  githubFullName: "LabsConnected/litlabs-website",
};

const NORMAL_PROJECT = {
  id: "proj-A",
  userId: "user-A",
  name: "Test Project",
  githubFullName: null,
};

function deleteRequest() {
  return new NextRequest("http://localhost/api/studio-projects/x", {
    method: "DELETE",
  });
}

function params(projectId: string) {
  return { params: Promise.resolve({ projectId }) };
}

describe("DELETE /api/studio-projects/[projectId] — protected home project", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when not authenticated", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null, clerkId: null });

    const res = await DELETE(deleteRequest(), params("proj-home"));

    expect(res.status).toBe(401);
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
  });

  it("returns 404 for a project the caller does not own", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user-B", clerkId: "clerk-B" });
    vi.mocked(getProject).mockResolvedValue(null);

    const res = await DELETE(deleteRequest(), params("proj-home"));

    expect(res.status).toBe(404);
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
  });

  it("refuses to delete the protected home project, even for the OWNER", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user-A", clerkId: "clerk-A" });
    vi.mocked(getProject).mockResolvedValue(HOME_PROJECT as never);

    const res = await DELETE(deleteRequest(), params("proj-home"));

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toBe(
      "This is the protected home project and can't be deleted.",
    );
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
  });

  it("still deletes a normal project for its owner", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user-A", clerkId: "clerk-A" });
    vi.mocked(getProject).mockResolvedValue(NORMAL_PROJECT as never);
    vi.mocked(deleteProject).mockResolvedValue(true);

    const res = await DELETE(deleteRequest(), params("proj-A"));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(vi.mocked(deleteProject)).toHaveBeenCalledWith("proj-A", "user-A");
  });

  it("keeps the generic 404 when a normal project's delete finds no row", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user-A", clerkId: "clerk-A" });
    vi.mocked(getProject).mockResolvedValue(NORMAL_PROJECT as never);
    vi.mocked(deleteProject).mockResolvedValue(false);

    const res = await DELETE(deleteRequest(), params("proj-A"));

    expect(res.status).toBe(404);
  });
});
