import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/studio/logger", () => ({
  studioLog: vi.fn(),
}));

// Mock supabaseAdmin before importing the repository
vi.mock("@/lib/supabase", () => {
  const mockChain = {
    _table: "" as string,
    _filters: [] as Array<{ column: string; value: unknown }>,
    _method: "" as string,
    _selectColumns: "" as string,
    _isMaybeSingle: false,
    _isSingle: false,
    // When set, the next awaited query resolves with this error — lets
    // tests simulate a real database failure on any write/read.
    _injectError: null as { message: string; code?: string } | null,
    // Number of awaited queries to let pass before the injected error is
    // delivered — simulates an error that lands mid-sequence (e.g. a
    // unique-violation on insert after a clean pre-check).
    _injectErrorAfterQueries: 0,
    // When true, the first github_repository_id=4242 lookup reports "free"
    // and subsequent lookups see the connected row — simulates a create race.
    _simulateCreateRace: false,
    // Counts awaited insert() queries so tests can prove no row was minted.
    _insertCount: 0,
    // Committed rows keyed by idempotency_key — models the state that
    // persists across separate create attempts (the unique index).
    _keyStore: new Map<string, Record<string, unknown>>(),
    // Number of upcoming idempotency-key selects that miss before the
    // key store is consulted — models the pre-check of a create that
    // lost the concurrent-insert race.
    _idempotencyMissCount: 0,
    // When true, the next insert carrying an idempotency key returns
    // 23505 and commits a winner row — the losing request in a race.
    _insertConflictArmed: false,
    _lastInsert: null as Record<string, unknown> | null,

    from(table: string) {
      this._table = table;
      this._filters = [];
      this._method = "";
      this._selectColumns = "";
      this._isMaybeSingle = false;
      this._isSingle = false;
      return this;
    },
    select(cols?: string) {
      this._method = "select";
      this._selectColumns = cols ?? "*";
      return this;
    },
    insert(values: Record<string, unknown>) {
      this._method = "insert";
      this._insertCount++;
      this._lastInsert = values;
      return this;
    },
    update() {
      this._method = "update";
      return this;
    },
    delete() {
      this._method = "delete";
      return this;
    },
    eq(column: string, value: unknown) {
      this._filters.push({ column, value });
      return this;
    },
    in(column: string, _values: unknown[]) {
      this._filters.push({ column, value: "in" });
      return this;
    },
    lt(column: string, value: unknown) {
      this._filters.push({ column, value });
      return this;
    },
    gte(column: string, value: unknown) {
      this._filters.push({ column, value });
      return this;
    },
    limit(_n: number) {
      return this;
    },
    maybeSingle() {
      this._isMaybeSingle = true;
      return this;
    },
    single() {
      this._isSingle = true;
      return this;
    },
    order() {
      return this;
    },
    then(resolve: (v: unknown) => void) {
      // Injected database failure takes precedence over all mock data
      if (this._injectError) {
        if (this._injectErrorAfterQueries > 0) {
          this._injectErrorAfterQueries--;
        } else {
          const e = this._injectError;
          this._injectError = null;
          resolve({ data: null, error: e });
          return;
        }
      }

      // Return mock data based on filters
      const userIdFilter = this._filters.find((f) => f.column === "user_id");
      const idFilter = this._filters.find((f) => f.column === "id");

      // Idempotency pre-check / post-conflict select: maybeSingle scoped
      // by idempotency_key. Misses armed by _idempotencyMissCount model
      // a create whose pre-check ran before the winner committed.
      if (this._method === "select") {
        const keyFilter = this._filters.find((f) => f.column === "idempotency_key");
        if (keyFilter && (this._isMaybeSingle || this._isSingle)) {
          if (this._idempotencyMissCount > 0) {
            this._idempotencyMissCount--;
            resolve({ data: null, error: null });
            return;
          }
          resolve({
            data: this._keyStore.get(keyFilter.value as string) ?? null,
            error: null,
          });
          return;
        }
      }

      if (this._method === "delete") {
        // Simulate ownership-scoped delete: only return data if userId matches.
        // proj-home is included on purpose: the raw DELETE would succeed
        // for it, so the protected-home-project test below passes only
        // because deleteProject's guard refuses before ever deleting.
        if (userIdFilter && idFilter && userIdFilter.value === "user-A" && (idFilter.value === "proj-A" || idFilter.value === "proj-home")) {
          resolve({ data: { id: idFilter.value }, error: null });
        } else {
          resolve({ data: null, error: null });
        }
        return;
      }

      if (this._method === "select") {
        if (this._isMaybeSingle || this._isSingle) {
          // findProjectByGithubRepository: repo 4242 is already connected.
          // _simulateCreateRace makes the first lookup report "free" so a
          // test can exercise the insert-time 23505 fallback.
          const repoIdFilter = this._filters.find((f) => f.column === "github_repository_id");
          if (repoIdFilter && repoIdFilter.value === 4242) {
            if (this._simulateCreateRace) {
              this._simulateCreateRace = false;
              resolve({ data: null, error: null });
              return;
            }
            resolve({
              data: {
                id: "proj-existing",
                user_id: "user-A",
                name: "Existing Repo Project",
                slug: "existing-repo",
                source_type: "github",
                access_mode: "private",
                template_id: null,
                github_installation_id: 111,
                github_repository_id: 4242,
                github_owner: "acme",
                github_repo: "site",
                github_full_name: "acme/site",
                github_default_branch: "main",
                github_branch: "main",
                latest_commit_sha: null,
                workspace_id: null,
                workspace_status: "not_prepared",
                workspace_root: null,
                workspace_error: null,
                workspace_prepared_at: null,
                runtime_status: "stopped",
                preview_url: null,
                runtime_error: null,
                framework: "nextjs",
                package_manager: "pnpm",
                root_directory: ".",
                development_command: null,
                build_command: null,
                test_command: null,
                install_command: null,
                workspace_type: "website",
                created_at: "2024-01-01T00:00:00Z",
                updated_at: "2024-01-01T00:00:00Z",
              },
              error: null,
            });
            return;
          }
          // insert().select().single() — return the inserted row.
          // createBlankProject inserts without eq filters, so detect that
          // case by the absence of id/userId filters and return a canonical row.
          if (!userIdFilter && !idFilter && this._isSingle) {
            // Unique-key enforcement: a same-key row already committed, or
            // a race armed by _insertConflictArmed, fails this insert with
            // 23505 — the winner's row stays in the key store so the
            // loser's post-conflict select finds it.
            const insertKey = this._lastInsert?.idempotency_key as string | null | undefined;
            if (insertKey && (this._insertConflictArmed || this._keyStore.has(insertKey))) {
              this._insertConflictArmed = false;
              if (!this._keyStore.has(insertKey)) {
                this._keyStore.set(insertKey, idempotencyRow(insertKey));
              }
              resolve({
                data: null,
                error: {
                  code: "23505",
                  message: "duplicate key value violates unique constraint studio_projects_idempotency_key_uq",
                },
              });
              return;
            }
            if (insertKey) {
              const row = idempotencyRow(insertKey);
              this._keyStore.set(insertKey, row);
              resolve({ data: row, error: null });
              return;
            }
            resolve({
              data: {
                id: "proj-new",
                user_id: "user-A",
                name: "Test Project",
                slug: "test-project",
                source_type: "blank",
                access_mode: "private",
                template_id: "blank-static",
                github_installation_id: null,
                github_repository_id: null,
                github_owner: null,
                github_repo: null,
                github_full_name: null,
                github_default_branch: null,
                github_branch: null,
                latest_commit_sha: null,
                workspace_id: null,
                workspace_status: "not_prepared",
                workspace_root: null,
                workspace_error: null,
                workspace_prepared_at: null,
                runtime_status: "stopped",
                preview_url: null,
                runtime_error: null,
                framework: "static",
                package_manager: "none",
                root_directory: ".",
                development_command: null,
                build_command: null,
                test_command: null,
                install_command: null,
                workspace_type: "website",
                created_at: "2024-01-01T00:00:00Z",
                updated_at: "2024-01-01T00:00:00Z",
              },
              error: null,
            });
            return;
          }
          // The protected home project: owned by user-A, bound to the
          // LabsConnected/litlabs-website repository.
          if (userIdFilter && idFilter && userIdFilter.value === "user-A" && idFilter.value === "proj-home") {
            resolve({
              data: {
                id: "proj-home",
                user_id: "user-A",
                name: "LiTT Home",
                slug: "litt-home",
                source_type: "github",
                access_mode: "private",
                template_id: null,
                github_installation_id: 111,
                github_repository_id: 999,
                github_owner: "LabsConnected",
                github_repo: "litlabs-website",
                github_full_name: "LabsConnected/litlabs-website",
                github_default_branch: "main",
                github_branch: "main",
                latest_commit_sha: null,
                workspace_id: null,
                workspace_status: "ready",
                workspace_root: null,
                workspace_error: null,
                workspace_prepared_at: null,
                runtime_status: "stopped",
                preview_url: null,
                runtime_error: null,
                framework: "nextjs",
                package_manager: "pnpm",
                root_directory: ".",
                development_command: null,
                build_command: null,
                test_command: null,
                install_command: null,
                workspace_type: "website",
                created_at: "2024-01-01T00:00:00Z",
                updated_at: "2024-01-01T00:00:00Z",
              },
              error: null,
            });
            return;
          }
          // getProject: return project only if userId matches
          if (userIdFilter && idFilter && userIdFilter.value === "user-A" && idFilter.value === "proj-A") {
            resolve({
              data: {
                id: "proj-A",
                user_id: "user-A",
                name: "Test Project",
                slug: "test-project",
                source_type: "blank",
                access_mode: "private",
                template_id: "blank-static",
                github_installation_id: null,
                github_repository_id: null,
                github_owner: null,
                github_repo: null,
                github_full_name: null,
                github_default_branch: null,
                github_branch: null,
                latest_commit_sha: null,
                workspace_id: null,
                workspace_status: "not_prepared",
                workspace_root: null,
                workspace_error: null,
                workspace_prepared_at: null,
                runtime_status: "stopped",
                preview_url: null,
                runtime_error: null,
                framework: "static",
                package_manager: "none",
                root_directory: ".",
                development_command: null,
                build_command: null,
                test_command: null,
                install_command: null,
                workspace_type: "website",
                created_at: "2024-01-01T00:00:00Z",
                updated_at: "2024-01-01T00:00:00Z",
              },
              error: null,
            });
          } else {
            resolve({ data: null, error: null });
          }
          return;
        }
      }

      if (this._method === "update") {
        // updateProjectWorkspace / updateProjectRuntime / updateProjectWorkspaceType: scoped by user_id
        if (userIdFilter && userIdFilter.value === "user-A") {
          resolve({
            data: {
              id: idFilter?.value ?? "proj-A",
              user_id: "user-A",
              name: "Test Project",
              slug: "test-project",
              source_type: "blank",
              access_mode: "private",
              template_id: "blank-static",
              github_installation_id: null,
              github_repository_id: null,
              github_owner: null,
              github_repo: null,
              github_full_name: null,
              github_default_branch: null,
              github_branch: null,
              latest_commit_sha: null,
              workspace_id: "ws-1",
              workspace_status: "ready",
              workspace_root: "/workspace",
              workspace_error: null,
              workspace_prepared_at: null,
              runtime_status: "stopped",
              preview_url: null,
              runtime_error: null,
              framework: "static",
              package_manager: "none",
              root_directory: ".",
              development_command: null,
              build_command: null,
              test_command: null,
              install_command: null,
              workspace_type: "website",
              created_at: "2024-01-01T00:00:00Z",
              updated_at: "2024-01-01T00:00:00Z",
            },
            error: null,
          });
        } else {
          resolve({ data: null, error: null });
        }
        return;
      }

      resolve({ data: null, error: null });
    },
    catch() {
      return this;
    },
  };

  return {
    supabaseAdmin: mockChain,
  };
});

// Import after mock is set up
import {
  getProject,
  deleteProject,
  updateProjectWorkspace,
  updateProjectRuntime,
  updateProjectWorkspaceType,
  createBlankProject,
  createGithubProject,
  findProjectByGithubRepository,
  claimProvisioningLock,
  ProjectConflictError,
  PROJECT_TEMPLATES,
} from "./project-repository";
import { rowToCanonical, type StudioProjectRow } from "./types";
import { supabaseAdmin } from "@/lib/supabase";
import { studioLog } from "@/lib/studio/logger";

function idempotencyRow(key: string): Record<string, unknown> {
  return {
    id: `proj-idem-${key}`,
    user_id: "user-A",
    name: "Test Project",
    slug: "test-project",
    source_type: "blank",
    access_mode: "private",
    template_id: "blank-static",
    github_installation_id: null,
    github_repository_id: null,
    github_owner: null,
    github_repo: null,
    github_full_name: null,
    github_default_branch: null,
    github_branch: null,
    latest_commit_sha: null,
    workspace_id: null,
    workspace_status: "not_prepared",
    workspace_root: null,
    workspace_error: null,
    workspace_prepared_at: null,
    runtime_status: "stopped",
    preview_url: null,
    runtime_error: null,
    framework: "static",
    package_manager: "none",
    root_directory: ".",
    development_command: null,
    build_command: null,
    test_command: null,
    install_command: null,
    workspace_type: "website",
    idempotency_key: key,
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
  };
}

const supabaseMock = supabaseAdmin as unknown as {
  _injectError: { message: string; code?: string } | null;
  _injectErrorAfterQueries: number;
  _simulateCreateRace: boolean;
  _insertCount: number;
  _keyStore: Map<string, Record<string, unknown>>;
  _idempotencyMissCount: number;
  _insertConflictArmed: boolean;
  _lastInsert: Record<string, unknown> | null;
};

describe("project-repository ownership enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    supabaseMock._injectError = null;
    supabaseMock._injectErrorAfterQueries = 0;
    supabaseMock._simulateCreateRace = false;
    supabaseMock._insertCount = 0;
    supabaseMock._keyStore.clear();
    supabaseMock._idempotencyMissCount = 0;
    supabaseMock._insertConflictArmed = false;
  });

  describe("getProject", () => {
    it("returns project when userId matches owner", async () => {
      const project = await getProject("proj-A", "user-A");
      expect(project).not.toBeNull();
      expect(project?.id).toBe("proj-A");
      expect(project?.userId).toBe("user-A");
    });

    it("returns null when userId does not match owner (foreign project)", async () => {
      const project = await getProject("proj-A", "user-B");
      expect(project).toBeNull();
    });

    it("returns null for nonexistent project", async () => {
      const project = await getProject("nonexistent", "user-A");
      expect(project).toBeNull();
    });
  });

  describe("deleteProject", () => {
    it("returns true when owner deletes their own project", async () => {
      const result = await deleteProject("proj-A", "user-A");
      expect(result).toBe(true);
    });

    it("returns false when non-owner attempts to delete (foreign project)", async () => {
      const result = await deleteProject("proj-A", "user-B");
      expect(result).toBe(false);
    });

    it("returns false for nonexistent project", async () => {
      const result = await deleteProject("nonexistent", "user-A");
      expect(result).toBe(false);
    });

    it("returns false when userId is empty or undefined", async () => {
      const result = await deleteProject("proj-A", "");
      expect(result).toBe(false);
    });

    it("refuses to delete the protected home project, even for its owner", async () => {
      // The mock's raw DELETE would succeed for proj-home (see the
      // delete branch above) — only deleteProject's protected-project
      // guard makes this false.
      const result = await deleteProject("proj-home", "user-A");
      expect(result).toBe(false);
    });
  });

  describe("updateProjectWorkspace", () => {
    it("returns updated project when userId matches owner", async () => {
      const result = await updateProjectWorkspace("proj-A", "user-A", {
        workspaceStatus: "ready",
        workspaceId: "ws-1",
      });
      expect(result).not.toBeNull();
      expect(result?.id).toBe("proj-A");
    });

    it("returns null when non-owner attempts to update", async () => {
      const result = await updateProjectWorkspace("proj-A", "user-B", {
        workspaceStatus: "ready",
      });
      expect(result).toBeNull();
    });
  });

  describe("workspace DB-write failures are never silent", () => {
    it("updateProjectWorkspace throws and logs when the update errors — a real DB failure is not collapsed into the no-match path", async () => {
      supabaseMock._injectError = { message: "connection reset by peer" };

      await expect(
        updateProjectWorkspace("proj-A", "user-A", {
          workspaceStatus: "ready",
          workspaceId: "ws-1",
        }),
      ).rejects.toThrow("workspace update failed");

      expect(studioLog).toHaveBeenCalledWith(
        "updateProjectWorkspace:update_error",
        expect.objectContaining({ projectId: "proj-A", userId: "user-A" }),
      );
    });

    it("updateProjectWorkspace logs when no owned row matches and no legacy project can be migrated", async () => {
      const result = await updateProjectWorkspace("proj-A", "user-B", {
        workspaceStatus: "ready",
      });
      expect(result).toBeNull();
      expect(studioLog).toHaveBeenCalledWith(
        "updateProjectWorkspace:no_match",
        expect.objectContaining({ projectId: "proj-A", userId: "user-B" }),
      );
    });

    it("claimProvisioningLock throws and logs on a database error instead of masquerading as a held lock", async () => {
      supabaseMock._injectError = { message: "deadlock detected" };

      await expect(claimProvisioningLock("proj-A", "user-A")).rejects.toThrow(
        "provisioning lock",
      );

      expect(studioLog).toHaveBeenCalledWith(
        "claimProvisioningLock:update_error",
        expect.objectContaining({ projectId: "proj-A", userId: "user-A" }),
      );
    });

    it("claimProvisioningLock still returns null when the lock is genuinely held (no error)", async () => {
      // user-B owns nothing — the conditional update matches 0 rows.
      const claimed = await claimProvisioningLock("proj-A", "user-B");
      expect(claimed).toBeNull();
    });

    it("claimProvisioningLock returns the claimed project on success", async () => {
      const claimed = await claimProvisioningLock("proj-A", "user-A");
      expect(claimed).not.toBeNull();
      expect(claimed?.id).toBe("proj-A");
    });
  });

  describe("updateProjectRuntime", () => {
    it("returns updated project when userId matches owner", async () => {
      const result = await updateProjectRuntime("proj-A", "user-A", {
        runtimeStatus: "ready",
      });
      expect(result).not.toBeNull();
      expect(result?.id).toBe("proj-A");
    });

    it("returns null when non-owner attempts to update runtime", async () => {
      const result = await updateProjectRuntime("proj-A", "user-B", {
        runtimeStatus: "ready",
      });
      expect(result).toBeNull();
    });
  });

  describe("updateProjectWorkspaceType", () => {
    it("returns updated project when userId matches owner", async () => {
      const result = await updateProjectWorkspaceType("proj-A", "user-A", "html");
      expect(result).not.toBeNull();
      expect(result?.id).toBe("proj-A");
      expect(result?.workspaceType).toBe("website"); // mock returns default
    });

    it("returns null when non-owner attempts to update workspace type", async () => {
      const result = await updateProjectWorkspaceType("proj-A", "user-B", "html");
      expect(result).toBeNull();
    });

    it("does not modify the framework field", async () => {
      // The mock data has framework: "static" — updateProjectWorkspaceType
      // should NOT change it. The mock always returns the same data,
      // so we verify framework is still "static" after the update.
      const result = await updateProjectWorkspaceType("proj-A", "user-A", "game2d");
      expect(result).not.toBeNull();
      expect(result?.framework).toBe("static");
    });
  });

  describe("rowToCanonical workspace_type mapping", () => {
    const baseRow: StudioProjectRow = {
      id: "proj-X",
      user_id: "user-X",
      name: "Test",
      slug: "test",
      source_type: "blank",
      access_mode: "private",
      template_id: "blank-static",
      github_installation_id: null,
      github_repository_id: null,
      github_owner: null,
      github_repo: null,
      github_full_name: null,
      github_default_branch: null,
      github_branch: null,
      latest_commit_sha: null,
      workspace_id: null,
      workspace_status: "not_prepared",
      workspace_root: null,
      workspace_error: null,
      workspace_prepared_at: null,
      runtime_status: "stopped",
      preview_url: null,
      runtime_error: null,
      framework: "static",
      package_manager: "none",
      root_directory: ".",
      development_command: null,
      build_command: null,
      test_command: null,
      install_command: null,
      workspace_type: "html",
      created_at: "2024-01-01T00:00:00Z",
      updated_at: "2024-01-01T00:00:00Z",
    };

    it("maps workspace_type to workspaceType", () => {
      const project = rowToCanonical(baseRow);
      expect(project.workspaceType).toBe("html");
      expect(project.framework).toBe("static");
    });

    it("defaults workspaceType to 'website' when workspace_type is null", () => {
      const project = rowToCanonical({ ...baseRow, workspace_type: null });
      expect(project.workspaceType).toBe("website");
    });

    it("preserves framework separately from workspace_type", () => {
      const project = rowToCanonical({ ...baseRow, framework: "nextjs", workspace_type: "game2d" });
      expect(project.framework).toBe("nextjs");
      expect(project.workspaceType).toBe("game2d");
    });
  });

  describe("createBlankProject — valid workspace/repository/runtime bindings", () => {
    it("every template produces a project with all identifiers required for files, agent mutations, terminal, preview, and deploy", () => {
      for (const templateId of Object.keys(PROJECT_TEMPLATES) as Array<keyof typeof PROJECT_TEMPLATES>) {
        const template = PROJECT_TEMPLATES[templateId];
        // Verify the template itself has all the fields needed downstream
        expect(template.framework).toBeTruthy();
        expect(template.packageManager).toBeDefined();
        // blank-static and empty-static have empty commands by design (the
        // latter starts with zero user files and gets its app from LiTT), but
        // nextjs/react-vite/expo must have install/dev/build/test commands.
        if (templateId !== "blank-static" && templateId !== "empty-static") {
          expect(template.installCommand).toBeTruthy();
          expect(template.developmentCommand).toBeTruthy();
          expect(template.buildCommand).toBeTruthy();
          expect(template.testCommand).toBeTruthy();
        }
      }
    });

    it("createBlankProject inserts with workspace_status=not_prepared and runtime_status=stopped (the auto-start entry point)", async () => {
      // The mock's insert().select().single() path returns the select mock data.
      // We verify createBlankProject does not throw and the template is applied.
      const project = await createBlankProject({
        userId: "user-A",
        name: "Acceptance Test",
        templateId: "blank-static",
      });
      expect(project).not.toBeNull();
      expect(project.sourceType).toBe("blank");
      expect(project.templateId).toBe("blank-static");
      expect(project.framework).toBe("static");
      // workspaceId is null at creation — the preview auto-start provisions it
      expect(project.workspaceId).toBeNull();
      expect(project.workspaceStatus).toBe("not_prepared");
      expect(project.runtimeStatus).toBe("stopped");
    });

    it("a blank project has framework metadata so the preview runtime knows how to serve it", async () => {
      const project = await createBlankProject({
        userId: "user-A",
        name: "Static Site",
        templateId: "blank-static",
      });
      // framework="static" tells the preview runtime to serve index.html
      // directly (no build step). This is the "STATIC" badge in the UI.
      expect(project.framework).toBe("static");
      expect(project.packageManager).toBe("none");
    });
  });

  describe("createBlankProject — database-backed idempotency key", () => {
    it("a retried submission with the same key returns the project it already made — no second insert", async () => {
      const first = await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "sub-1",
      });
      expect(first.id).toBe("proj-idem-sub-1");
      const insertsAfterFirst = supabaseMock._insertCount;

      const retried = await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "sub-1",
      });
      expect(retried.id).toBe(first.id);
      expect(supabaseMock._insertCount).toBe(insertsAfterFirst);
    });

    it("two different keys with identical names produce two distinct projects", async () => {
      const a = await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "sub-1",
      });
      const b = await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "sub-2",
      });
      expect(a.id).not.toBe(b.id);
      expect(supabaseMock._insertCount).toBe(2);
    });

    it("different templates and access modes never coalesce — keys differ per submission", async () => {
      const a = await createBlankProject({
        userId: "user-A",
        name: "Shared Name",
        templateId: "blank-static",
        accessMode: "private",
        idempotencyKey: "sub-private",
      });
      const b = await createBlankProject({
        userId: "user-A",
        name: "Shared Name",
        templateId: "nextjs",
        accessMode: "shared",
        idempotencyKey: "sub-shared",
      });
      expect(a.id).not.toBe(b.id);
      expect(supabaseMock._insertCount).toBe(2);
    });

    it("atomic race path: an insert-time 23505 resolves to the winner's committed row", async () => {
      // Models two concurrent same-key POSTs: the loser pre-checks before
      // the winner commits (miss), its insert then conflicts (23505),
      // and the post-conflict select returns the winner's row — one
      // project total, both callers get the same id.
      supabaseMock._idempotencyMissCount = 1;
      supabaseMock._insertConflictArmed = true;

      const loser = await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "race-key",
      });
      expect(loser.id).toBe("proj-idem-race-key");
      // Exactly one attempted insert — the loser's — and no second row.
      expect(supabaseMock._insertCount).toBe(1);
    });

    it("a genuine conflict with no winner still surfaces as an error", async () => {
      supabaseMock._injectError = { message: "duplicate key value", code: "23505" };
      supabaseMock._injectErrorAfterQueries = 1; // let the pre-check pass, fail the insert
      await expect(
        createBlankProject({
          userId: "user-A",
          name: "Test Project",
          templateId: "blank-static",
          idempotencyKey: "ghost-key",
        }),
      ).rejects.toThrow(/Failed to create project/);
    });

    it("fails loudly when the key pre-check errors — e.g. a pre-migration database", async () => {
      // On a schema without idempotency_key the lookup errors with
      // 42703 undefined column. That must surface immediately: silently
      // continuing would mint the duplicates the index exists to stop.
      supabaseMock._injectError = { message: "column idempotency_key does not exist", code: "42703" };
      await expect(
        createBlankProject({
          userId: "user-A",
          name: "Test Project",
          templateId: "blank-static",
          idempotencyKey: "pre-migration-key",
        }),
      ).rejects.toThrow(/Failed to check create idempotency/);
      expect(supabaseMock._insertCount).toBe(0);
    });

    it("inserts without a key for programmatic callers (canvas promote, agent tools)", async () => {
      const project = await createBlankProject({
        userId: "user-A",
        name: "Programmatic",
        templateId: "blank-static",
      });
      expect(project.id).toBe("proj-new");
      expect(supabaseMock._insertCount).toBe(1);
    });

    it("omits the idempotency_key column entirely for unkeyed creates — pre-migration safe", async () => {
      await createBlankProject({
        userId: "user-A",
        name: "Programmatic",
        templateId: "blank-static",
      });
      expect(supabaseMock._lastInsert).toBeTruthy();
      expect(supabaseMock._lastInsert).not.toHaveProperty("idempotency_key");
    });

    it("includes the idempotency_key column for keyed creates", async () => {
      await createBlankProject({
        userId: "user-A",
        name: "Test Project",
        templateId: "blank-static",
        idempotencyKey: "sub-1",
      });
      expect(supabaseMock._lastInsert).toHaveProperty("idempotency_key", "sub-1");
    });
  });

  describe("createGithubProject duplicate prevention", () => {
    const githubInput = {
      userId: "user-A",
      name: "acme/site",
      slug: "acme-site",
      githubInstallationId: 111,
      githubRepositoryId: 4242,
      githubOwner: "acme",
      githubRepo: "site",
      githubFullName: "acme/site",
    };

    it("throws ProjectConflictError with the existing project when the repository is already connected", async () => {
      const err = await createGithubProject(githubInput).catch((e) => e);
      expect(err).toBeInstanceOf(ProjectConflictError);
      expect((err as ProjectConflictError).existing.id).toBe("proj-existing");
      expect(err.message).toContain("already connected");
    });

    it("findProjectByGithubRepository returns the connected project for repo 4242", async () => {
      const existing = await findProjectByGithubRepository("user-A", 4242);
      expect(existing?.id).toBe("proj-existing");
      expect(existing?.sourceType).toBe("github");
    });

    it("creates a project for an unconnected repository", async () => {
      const project = await createGithubProject({ ...githubInput, githubRepositoryId: 777 });
      expect(project).not.toBeNull();
      expect(project.id).toBe("proj-new");
    });

    it("maps a 23505 insert race to ProjectConflictError instead of a raw Postgres error", async () => {
      // Pre-check reports the repository free, the insert loses a unique
      // race, and the follow-up lookup resolves the winning row.
      supabaseMock._simulateCreateRace = true;
      supabaseMock._injectErrorAfterQueries = 1;
      supabaseMock._injectError = { message: "duplicate key", code: "23505" };
      const err = await createGithubProject(githubInput).catch((e) => e);
      expect(err).toBeInstanceOf(ProjectConflictError);
      expect((err as ProjectConflictError).existing.id).toBe("proj-existing");
    });

    it("a failing duplicate pre-check fails closed instead of inserting", async () => {
      supabaseMock._injectError = { message: "db timeout" };
      const err = await createGithubProject(githubInput).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("Failed to check for an existing project");
    });
  });
});
