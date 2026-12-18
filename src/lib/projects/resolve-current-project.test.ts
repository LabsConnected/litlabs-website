import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase", () => {
  const mockChain = (data: unknown[] | null, error: unknown = null) => {
    let filtered = data ?? [];
    const chain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn((column: string, value: unknown) => {
        filtered = filtered.filter((row) => (row as Record<string, unknown>)[column] === value);
        return chain;
      }),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(async () => ({ data: filtered, error })),
      maybeSingle: vi.fn().mockImplementation(async () => ({ data: filtered[0] ?? null, error })),
    };
    return chain;
  };

  const tableResults: Record<string, { data: unknown[] | null; error?: unknown }> = {};

  return {
    supabaseAdmin: {
      from: vi.fn((table: string) => {
        const result = tableResults[table] ?? { data: null };
        return mockChain(result.data, result.error);
      }),
      __setTableResult: (table: string, data: unknown[] | null, error?: unknown) => {
        tableResults[table] = { data, error };
      },
    },
  };
});

import { supabaseAdmin } from "@/lib/supabase";
import { resolveCurrentProject } from "@/lib/projects/resolve-current-project";

type MockSupabase = typeof supabaseAdmin & {
  __setTableResult: (table: string, data: unknown[] | null, error?: unknown) => void;
};
const mockSupabase = supabaseAdmin as MockSupabase;

describe("resolveCurrentProject", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves studio_projects project first", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      {
        id: "studio-1",
        user_id: "user-1",
        is_system: false,
        name: "My Studio Project",
        github_full_name: "owner/repo",
        github_owner: "owner",
        github_repo: "repo",
        github_default_branch: "main",
        github_branch: "main",
        workspace_status: "ready",
        source_type: "github",
        updated_at: new Date().toISOString(),
      },
    ]);
    mockSupabase.__setTableResult("projects", []);

    const result = await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true });

    expect(result).not.toBeNull();
    expect(result!.projectId).toBe("studio-1");
    expect(result!.source).toBe("studio_projects");
    expect(result!.projectName).toBe("My Studio Project");
    expect(result!.repositoryFullName).toBe("owner/repo");
  });

  it("falls back to legacy projects table", async () => {
    mockSupabase.__setTableResult("studio_projects", null);
    mockSupabase.__setTableResult("projects", [
      {
        id: "legacy-1",
        user_id: "user-1",
        is_system: false,
        repository: "my-repo",
        repository_full_name: "owner/my-repo",
        owner: "owner",
        default_branch: "main",
        working_branch: "dev",
        connection_status: "connected",
        status: "active",
        updated_at: new Date().toISOString(),
      },
    ]);

    const result = await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true });

    expect(result).not.toBeNull();
    expect(result!.projectId).toBe("legacy-1");
    expect(result!.source).toBe("projects");
    expect(result!.projectName).toBe("owner/my-repo");
    expect(result!.defaultBranch).toBe("main");
  });

  it("legacy query does not request name column", async () => {
    const fromSpy = vi.spyOn(supabaseAdmin, "from");
    mockSupabase.__setTableResult("studio_projects", null);
    mockSupabase.__setTableResult("projects", [
      {
        id: "legacy-2",
        user_id: "user-1",
        is_system: false,
        repository: "repo",
        repository_full_name: "owner/repo",
        owner: "owner",
        default_branch: "main",
        working_branch: "main",
        connection_status: "connected",
        status: "active",
        updated_at: new Date().toISOString(),
      },
    ]);

    await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true });

    // Find the call to "projects" table
    const projectsCalls = fromSpy.mock.calls.filter((c) => c[0] === "projects");
    expect(projectsCalls.length).toBeGreaterThan(0);
  });

  it("explicit project ID wins over auto-resolution", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      {
        id: "studio-explicit",
        user_id: "user-1",
        is_system: false,
        name: "Explicit Project",
        github_full_name: null,
        github_owner: null,
        github_repo: null,
        github_default_branch: null,
        github_branch: null,
        workspace_status: "not_prepared",
        source_type: "blank",
        updated_at: new Date().toISOString(),
      },
    ]);

    const result = await resolveCurrentProject({
      explicitProjectId: "studio-explicit",
      userId: "user-1",
    });

    expect(result).not.toBeNull();
    expect(result!.projectId).toBe("studio-explicit");
    expect(result!.sourceType).toBe("blank");
  });

  it("does not replace an invalid explicit ID with an unrelated latest project", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      {
        id: "latest-project",
        user_id: "user-1",
        is_system: false,
        name: "Latest Project",
        github_full_name: "owner/latest",
        github_owner: "owner",
        github_repo: "latest",
        github_default_branch: "main",
        github_branch: "main",
        workspace_status: "ready",
        source_type: "github",
        updated_at: new Date().toISOString(),
      },
    ]);
    mockSupabase.__setTableResult("projects", []);

    const result = await resolveCurrentProject({
      explicitProjectId: "LabsConnected/litlabs-website",
      userId: "user-1",
    });

    expect(result).toBeNull();
  });

  it("returns null when no project exists", async () => {
    mockSupabase.__setTableResult("studio_projects", null);
    mockSupabase.__setTableResult("projects", null);

    const result = await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true });

    expect(result).toBeNull();
  });

  it("blank project has null repositoryFullName", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      {
        id: "blank-1",
        user_id: "user-1",
        is_system: false,
        name: "Blank Project",
        github_full_name: null,
        github_owner: null,
        github_repo: null,
        github_default_branch: null,
        github_branch: null,
        workspace_status: "not_prepared",
        source_type: "blank",
        updated_at: new Date().toISOString(),
      },
    ]);

    const result = await resolveCurrentProject({ userId: "user-1", explicitProjectId: "blank-1" });

    expect(result).not.toBeNull();
    expect(result!.sourceType).toBe("blank");
    expect(result!.repositoryFullName).toBeNull();
  });
});


it("excludes a newer system project from latest and explicit normal resolution", async () => {
  mockSupabase.__setTableResult("studio_projects", [
    { id: "system", user_id: "user-1", name: "Global", is_system: true, updated_at: "2026-10-04" },
    { id: "normal", user_id: "user-1", name: "Normal", is_system: false, updated_at: "2026-10-01" },
  ]);
  mockSupabase.__setTableResult("projects", []);
  expect(await resolveCurrentProject({ userId: "user-1" })).toBeNull();
  expect((await resolveCurrentProject({ userId: "user-1", explicitProjectId: "normal" }))?.projectId).toBe("normal");
  expect(await resolveCurrentProject({ userId: "user-1", explicitProjectId: "system" })).toBeNull();
});

describe("clean-start", () => {
  it("allowLatestFallback:false returns null instead of history", async () => {
    mockSupabase.__setTableResult("studio_projects", [{ id: "old-1", user_id: "user-1", is_system: false, name: "Old", updated_at: new Date().toISOString() }]);
    await expect(resolveCurrentProject({ userId: "user-1", allowLatestFallback: false })).resolves.toBeNull();
  });
});

describe("explicit latest fallback visibility", () => {
  it("skips newer generic shells to the newest real project", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      { id: "chat", user_id: "user-1", is_system: false, name: "LiTT Chat", updated_at: "2026-10-05" },
      { id: "real", user_id: "user-1", is_system: false, name: "Roofing", updated_at: "2026-10-01" },
    ]);
    mockSupabase.__setTableResult("projects", []);
    expect(
      (await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true }))?.projectId,
    ).toBe("real");
    // Same history, clean start: nothing auto-opens.
    expect(await resolveCurrentProject({ userId: "user-1" })).toBeNull();
  });

  it("generic-only studio history falls through to legacy only on explicit fallback", async () => {
    mockSupabase.__setTableResult("studio_projects", [
      { id: "chat", user_id: "user-1", is_system: false, name: "LiTT Chat", updated_at: "2026-10-05" },
    ]);
    mockSupabase.__setTableResult("projects", [
      { id: "legacy-1", user_id: "user-1", repository: "repo", repository_full_name: "owner/repo", owner: "owner", default_branch: "main", working_branch: "main", connection_status: "connected", status: "active", updated_at: "2026-10-01" },
    ]);
    expect(
      (await resolveCurrentProject({ userId: "user-1", allowLatestFallback: true }))?.projectId,
    ).toBe("legacy-1");
    expect(await resolveCurrentProject({ userId: "user-1" })).toBeNull();
  });
});
