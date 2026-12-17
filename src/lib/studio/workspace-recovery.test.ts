import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock server-only to allow test execution
vi.mock("server-only", () => ({}));

// Mock dependencies
vi.mock("@/lib/projects/project-repository", () => ({
  getProject: vi.fn(),
  updateProjectWorkspace: vi.fn(),
  claimProvisioningLock: vi.fn(),
  recoverStaleProvisioning: vi.fn(),
  ensureCanonicalStudioProject: vi.fn(),
  touchProvisioningHeartbeat: vi.fn(),
}));

vi.mock("@/lib/terminal-internal-client", () => ({
  getWorkspaceInternal: vi.fn(),
  prepareWorkspaceInternal: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: vi.fn(),
  exec: vi.fn(),
  execFile: vi.fn(),
  execSync: vi.fn(),
  spawnSync: vi.fn(),
  execFileSync: vi.fn(),
  fork: vi.fn(),
}));

vi.mock("@/lib/github-app", () => ({
  getInstallationToken: vi.fn(),
  getInstallationTokenForClone: vi.fn(),
}));

vi.mock("@/lib/studio/workspace-rehydration", () => ({
  restoreWorkspaceFromLatestDeployment: vi.fn(),
}));

vi.mock("@/lib/studio/www-static-workspace", () => ({
  // Default off: the terminal-path tests below keep their meaning.
  // The www describe block turns eligibility on per test. Eligibility
  // itself is covered for real in www-static-workspace.test.ts.
  isWwwStaticProject: vi.fn(() => false),
  isWwwStaticWorkspaceId: vi.fn(
    (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
  ),
  listWwwStaticFiles: vi.fn(async () => ({ entries: [], workspaceId: "www-static-proj-1" })),
  seedWwwStaticWorkspace: vi.fn(async (p: { id: string }) => ({
    workspaceId: `www-static-${p.id}`,
    root: `www-static/${p.id}`,
  })),
}));

import { ensureWorkspaceAlive, normalizeFileError, provisionWorkspaceForProject, reprepareWorkspace, PROVISIONING_LOCK_DEAD_MS } from "@/lib/studio/workspace-recovery";
import {
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  listWwwStaticFiles,
  seedWwwStaticWorkspace,
} from "@/lib/studio/www-static-workspace";
import { getProject, updateProjectWorkspace, claimProvisioningLock, ensureCanonicalStudioProject, recoverStaleProvisioning, touchProvisioningHeartbeat } from "@/lib/projects/project-repository";
import { getWorkspaceInternal, prepareWorkspaceInternal } from "@/lib/terminal-internal-client";
import { getInstallationTokenForClone } from "@/lib/github-app";
import { restoreWorkspaceFromLatestDeployment } from "@/lib/studio/workspace-rehydration";
import type { CanonicalProject } from "@/lib/projects/types";
import type { WorkspaceGetResponse, WorkspacePrepareResponse } from "@/lib/terminal-internal-client";

const fakeProject = (overrides: Partial<CanonicalProject> = {}): CanonicalProject =>
  ({
    id: "proj-1",
    userId: "user-1",
    sourceType: "blank",
    workspaceId: null,
    workspaceProvisioningToken: "token-1",
    workspaceStatus: "not_prepared",
    ...overrides,
  }) as unknown as CanonicalProject;

const fakeWorkspace = (overrides: Partial<WorkspaceGetResponse> = {}): WorkspaceGetResponse =>
  ({ workspaceId: "ws-1", root: "/data/ws-1", ...overrides }) as unknown as WorkspaceGetResponse;

describe("workspace-recovery", () => {
  beforeEach(() => {
    // resetAllMocks clears both call history AND mock implementations
    // (clearAllMocks only clears call history, leaving stale
    // mockResolvedValue/mockRejectedValue from previous tests).
    vi.resetAllMocks();
  });

  describe("ensureWorkspaceAlive", () => {
    it("returns the same workspaceId when workspace still exists on terminal server", async () => {
      vi.mocked(getWorkspaceInternal).mockResolvedValue(fakeWorkspace({ workspaceId: "ws-123", root: "/data/ws-123" }));

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-123");

      expect(result.workspaceId).toBe("ws-123");
      expect(result.reprepared).toBe(false);
      expect(getWorkspaceInternal).toHaveBeenCalledWith("ws-123", "user-1");
    });

    it("re-prepares workspace when terminal server has lost it", async () => {
      // First call: workspace not found
      vi.mocked(getWorkspaceInternal).mockRejectedValueOnce(new Error("Workspace not found"));
      // The shared provisioner checks the stale workspace again before
      // re-adopting its durable root.
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      // Post-recovery verification: the re-prepared descriptor resolves.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-new", root: "/data/ws-new" }),
      );
      // After re-prepare, getProject returns new workspace
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: "ws-new", workspaceStatus: "ready" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.workspaceId).toBe("ws-new");
      expect(result.reprepared).toBe(true);
    });

    it("throws when recovery fails and no workspace ID is available", async () => {
      // The initial liveness check misses; after the re-prepare the
      // post-recovery verification resolves the recovered descriptor.
      vi.mocked(getWorkspaceInternal).mockRejectedValueOnce(new Error("Workspace not found"));
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-recovered", root: "/data/ws-recovered" }),
      );
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-recovered", root: "/data/ws-recovered" }) as unknown as WorkspacePrepareResponse,
      );

      // After prepare, getProject is called again and should return the new workspace
      vi.mocked(getProject)
        .mockResolvedValueOnce(fakeProject({ workspaceId: null, workspaceStatus: "not_prepared" }))
        .mockResolvedValueOnce(fakeProject({ workspaceId: "ws-recovered", workspaceStatus: "ready" }));

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");
      expect(result.workspaceId).toBe("ws-recovered");
      expect(result.reprepared).toBe(true);
    });
  });

  describe("ensureWorkspaceAlive — registered-but-not-ready (round 9 fix B)", () => {
    it("treats a descriptor that resolves with ready=false as lost and re-prepares", async () => {
      // The descriptor is REGISTERED (loadPersisted kept it after a
      // boot-time root miss) but reports ready=false. Before fix B,
      // ensureWorkspaceAlive returned reprepared:false for it —
      // "alive" — and callers stranded on the terminal's 409
      // "Workspace not ready" forever.
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(
        fakeWorkspace({ workspaceId: "ws-123", root: "/data/ws-123", ready: false } as Partial<WorkspaceGetResponse>),
      );
      // The shared provisioner checks the stale workspace again before
      // re-adopting its durable root.
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      // Post-recovery verification: the re-prepared descriptor
      // resolves, ready this time.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-new", root: "/data/ws-new", ready: true } as Partial<WorkspaceGetResponse>),
      );
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: "ws-new", workspaceStatus: "ready" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-123");

      expect(prepareWorkspaceInternal).toHaveBeenCalled();
      expect(result.workspaceId).toBe("ws-new");
      expect(result.reprepared).toBe(true);
    });

    it("reports healFailed when the re-prepared descriptor still resolves not-ready", async () => {
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(
        fakeWorkspace({ workspaceId: "ws-123", root: "/data/ws-123", ready: false } as Partial<WorkspaceGetResponse>),
      );
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      // Post-recovery verification: still registered, still not ready.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-new", root: "/data/ws-new", ready: false } as Partial<WorkspaceGetResponse>),
      );
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: "ws-new", workspaceStatus: "ready" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-123");

      expect(result.workspaceId).toBe("ws-new");
      expect(result.reprepared).toBe(false);
      expect(result.healFailed).toBe(true);
    });
  });

  describe("ensureWorkspaceAlive — deployment restore on re-prepare", () => {
    const restoreMock = vi.mocked(restoreWorkspaceFromLatestDeployment);

    // Drive the same lost-workspace flow as the re-prepare test above:
    // terminal check fails, the provisioner's re-check sees null, and
    // every getProject read returns the given post-recovery project.
    function setupLostWorkspace(project: Partial<CanonicalProject>) {
      vi.mocked(getWorkspaceInternal).mockRejectedValueOnce(new Error("Workspace not found"));
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      // Post-recovery verification: the re-prepared descriptor resolves.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-new", root: "/data/ws-new" }),
      );
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ workspaceId: "ws-new", workspaceStatus: "ready", ...project }),
      );
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );
    }

    it("restores the deployed snapshot after re-preparing a static managed project", async () => {
      setupLostWorkspace({ framework: "static", sourceType: "blank" });
      restoreMock.mockResolvedValue({ kind: "restored", deploymentId: "dep-1", fileCount: 4 });

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.reprepared).toBe(true);
      expect(result.restoredFromDeploymentId).toBe("dep-1");
      expect(result.contentLoss).toBeUndefined();
      expect(restoreMock).toHaveBeenCalledWith({
        projectId: "proj-1",
        userId: "user-1",
        workspaceId: "ws-new",
      });
    });

    it("flags content loss when the snapshot cannot be restored", async () => {
      setupLostWorkspace({ framework: "static", sourceType: "blank" });
      restoreMock.mockResolvedValue({
        kind: "content-loss",
        survivingDeploymentId: "dep-9",
        reason: "snapshot incomplete",
      });

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.reprepared).toBe(true);
      expect(result.contentLoss).toBe(true);
      expect(result.survivingDeploymentId).toBe("dep-9");
      expect(result.restoredFromDeploymentId).toBeUndefined();
    });

    it("leaves a never-deployed static project flag-free (scaffold is correct)", async () => {
      setupLostWorkspace({ framework: "static", sourceType: "blank" });
      restoreMock.mockResolvedValue({ kind: "no-deployments" });

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.reprepared).toBe(true);
      expect(result.restoredFromDeploymentId).toBeUndefined();
      expect(result.contentLoss).toBeUndefined();
    });

    it("never restores over a repo-backed project (the repo is the source of truth)", async () => {
      // A bare sourceType:"github" cannot provision at all ("no valid
      // source"), so this drives the real mirror path: full repo fields,
      // the provisioner's mirror refresh re-syncs from the repo.
      vi.mocked(getWorkspaceInternal).mockRejectedValueOnce(new Error("Workspace not found"));
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-new", root: "/data/ws-new", ready: true } as Partial<WorkspaceGetResponse>),
      );
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          framework: "static",
          sourceType: "github",
          githubInstallationId: "inst-1",
          githubOwner: "owner",
          githubRepo: "repo",
          workspaceId: "ws-new",
          workspaceRoot: "/data/ws-new",
          workspaceStatus: "ready",
        } as unknown as Partial<CanonicalProject>),
      );
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.reprepared).toBe(true);
      expect(restoreMock).not.toHaveBeenCalled();
    });

    it("never restores for non-static projects", async () => {
      setupLostWorkspace({ framework: "nextjs", sourceType: "blank" });

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-stale");

      expect(result.reprepared).toBe(true);
      expect(restoreMock).not.toHaveBeenCalled();
    });
  });

  describe("ensureWorkspaceAlive — truthful reprepared signal", () => {
    const mirrorProject = () =>
      fakeProject({
        sourceType: "github",
        githubInstallationId: "inst-1",
        githubOwner: "owner",
        githubRepo: "repo",
        workspaceId: "ws-gh",
        workspaceRoot: "/data/ws-gh",
        workspaceStatus: "ready",
      } as unknown as Partial<CanonicalProject>);

    it("reports healFailed (not reprepared) when the mirror heal fails and merely serves the dead ID", async () => {
      // Every registry lookup misses: the descriptor is genuinely gone.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(null);
      vi.mocked(getProject).mockResolvedValue(mirrorProject());
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok" as never);
      // The heal's one best-effort re-prepare attempt fails (terminal
      // still restarting), so the mirror branch serves the existing —
      // dead — workspace ID without throwing.
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("terminal restarting"));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-gh");

      expect(result.workspaceId).toBe("ws-gh");
      expect(result.reprepared).toBe(false);
      expect(result.healFailed).toBe(true);
      // #989 posture intact: a failed heal writes nothing — in
      // particular it never demotes the row to "not_prepared".
      expect(updateProjectWorkspace).not.toHaveBeenCalled();
    });

    it("reports reprepared when the mirror heal re-registers the descriptor", async () => {
      // ensure's check + the mirror branch's two liveness probes miss;
      // the post-recovery verification then resolves the descriptor the
      // heal re-registered (same ID, via the adoption hints).
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      vi.mocked(getWorkspaceInternal).mockResolvedValueOnce(null);
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-gh", root: "/data/ws-gh", ready: true } as Partial<WorkspaceGetResponse>),
      );
      vi.mocked(getProject).mockResolvedValue(mirrorProject());
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok" as never);
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-gh", root: "/data/ws-gh" }) as unknown as WorkspacePrepareResponse,
      );
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "ws-gh");

      expect(result.workspaceId).toBe("ws-gh");
      expect(result.reprepared).toBe(true);
      expect(result.healFailed).toBeUndefined();
      // The heal persisted the re-registered workspace as ready.
      expect(updateProjectWorkspace).toHaveBeenCalledWith(
        "proj-1",
        "user-1",
        expect.objectContaining({ workspaceId: "ws-gh", workspaceStatus: "ready" }),
      );
    });
  });

  describe("normalizeFileError", () => {
    it("converts nested JSON 'Workspace not found' to user-friendly message", () => {
      const result = normalizeFileError(JSON.stringify({ error: "Workspace not found" }));
      expect(result).toContain("Workspace is not available");
      expect(result).not.toContain("Workspace not found");
    });

    it("converts plain text 'Workspace not found' to user-friendly message", () => {
      const result = normalizeFileError("Workspace not found");
      expect(result).toContain("Workspace is not available");
    });

    it("converts 'unauthorized' to access message", () => {
      const result = normalizeFileError("Unauthorized access");
      expect(result).toContain("do not have access");
    });

    it("passes through other error messages", () => {
      const result = normalizeFileError("File not found");
      expect(result).toBe("File not found");
    });

    it("handles empty string", () => {
      const result = normalizeFileError("");
      expect(result).toBe("Unknown error");
    });

    it("handles non-JSON text", () => {
      const result = normalizeFileError("Permission denied");
      expect(result).toBe("Permission denied");
    });
  });

  describe("provisionWorkspaceForProject", () => {
    it("returns existing workspaceId when workspace is ready and alive", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: "ws-existing", workspaceStatus: "ready" }));
      vi.mocked(getWorkspaceInternal).mockResolvedValue(fakeWorkspace({ workspaceId: "ws-existing", root: "/data/ws-existing", ready: true } as unknown as WorkspaceGetResponse));

      const result = await provisionWorkspaceForProject("proj-1", "user-1");

      expect(result).toBe("ws-existing");
      // Should NOT have claimed a lock or prepared a new workspace
      expect(claimProvisioningLock).not.toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("re-syncs a GitHub mirror workspace instead of returning it stale", async () => {
      // Regression: a "ready" GitHub workspace was returned as-is forever, so
      // the preview served the clone from initial provisioning (stale files).
      // The repo is the source of truth — it must be re-synced via prepare.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "LabsConnected",
          githubRepo: "litlabs-website",
          githubBranch: "main",
          workspaceId: "ws-gh",
          workspaceRoot: "/data/ws-gh",
          workspaceStatus: "ready",
        }),
      );
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-gh", root: "/data/ws-gh", ready: true } as unknown as WorkspaceGetResponse),
      );
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok-123");
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-gh", root: "/data/ws-gh", branch: "main" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(result).toBe("ws-gh");
      // Must re-sync via prepare (which fetches/pulls on the terminal server)
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: "github",
          owner: "LabsConnected",
          repo: "litlabs-website",
          branch: "main",
          existingWorkspaceId: "ws-gh",
        }),
      );
      // Must NOT have taken the full provisioning lock path
      expect(claimProvisioningLock).not.toHaveBeenCalled();
    });

    it("falls back to the existing workspace when GitHub refresh fails", async () => {
      // If the pull fails (e.g. uncommitted agent work), the preview must keep
      // working on the existing workspace — stale beats broken.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          id: "proj-gh",
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "LabsConnected",
          githubRepo: "litlabs-website",
          workspaceId: "ws-gh",
          workspaceRoot: "/data/ws-gh",
          workspaceStatus: "ready",
        }),
      );
      vi.mocked(getWorkspaceInternal).mockResolvedValue(
        fakeWorkspace({ workspaceId: "ws-gh", root: "/data/ws-gh", ready: true } as unknown as WorkspaceGetResponse),
      );
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok-123");
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("Your local changes would be overwritten by merge"));

      const result = await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(result).toBe("ws-gh");
      // Must not have marked the project failed
      expect(updateProjectWorkspace).not.toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({ workspaceStatus: "failed" }),
      );
    });

    it("keeps serving a GitHub mirror workspace when the liveness check fails twice", async () => {
      // Regression (gate flip, 2026-11-14): one failed liveness lookup
      // demoted a healthy "ready" mirror project to "not_prepared" and
      // forced a full cold re-provision. Every Studio surface derives the
      // repo-workspace gate from that one DB field, so a transient
      // terminal blip (restart, canary-cycle gap) latched the whole
      // project into the gate until a re-prepare happened to complete.
      // The mirror branch must retry the check once, make ONE best-effort
      // heal attempt (preview-404 fix, 2026-11-14), and — when the heal
      // also fails — keep serving the existing workspace without touching
      // the status, exactly as #989 established.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          id: "proj-gh",
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "LabsConnected",
          githubRepo: "litlabs-website",
          workspaceId: "ws-gh",
          workspaceRoot: "/data/ws-gh",
          workspaceStatus: "ready",
        }),
      );
      // Both the first lookup and the retry miss the workspace.
      vi.mocked(getWorkspaceInternal).mockResolvedValue(null);
      // The single heal attempt fails too (terminal still unavailable).
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok-123");
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("terminal unavailable"));

      const result = await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(result).toBe("ws-gh");
      // Exactly one retry — no lookup storm against the terminal.
      expect(getWorkspaceInternal).toHaveBeenCalledTimes(2);
      expect(getWorkspaceInternal).toHaveBeenCalledWith("ws-gh", "user-1");
      // The status is NOT demoted and no cold re-provision is forced.
      expect(updateProjectWorkspace).not.toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({ workspaceStatus: "not_prepared" }),
      );
      expect(updateProjectWorkspace).not.toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({ workspaceStatus: "failed" }),
      );
      expect(claimProvisioningLock).not.toHaveBeenCalled();
      // Exactly ONE heal attempt, carrying the stored adoption hints so
      // the terminal re-registers the same workspace instead of cloning
      // a second one.
      expect(prepareWorkspaceInternal).toHaveBeenCalledTimes(1);
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: "github",
          projectId: "proj-gh",
          existingWorkspaceId: "ws-gh",
          existingRoot: "/data/ws-gh",
        }),
      );
    });

    it("heals a GitHub mirror workspace by re-preparing when its descriptor is lost", async () => {
      // Preview-404 fix (2026-11-14): the terminal's boot reload can drop
      // a workspace descriptor whose root is not visible at the load
      // instant; the DB still says "ready", so the gate stays green while
      // preview start 404s forever. When both liveness lookups miss, the
      // mirror branch makes one re-prepare attempt with the stored
      // adoption hints; on success the fresh id/root are persisted and
      // returned, and the status is never demoted on the way.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          id: "proj-gh",
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "LabsConnected",
          githubRepo: "litlabs-website",
          workspaceId: "ws-gh",
          workspaceRoot: "/data/ws-gh",
          workspaceStatus: "ready",
        }),
      );
      vi.mocked(getWorkspaceInternal).mockResolvedValue(null);
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok-123");
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-healed", root: "/data/ws-healed", branch: "main" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(result).toBe("ws-healed");
      expect(prepareWorkspaceInternal).toHaveBeenCalledTimes(1);
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: "github",
          projectId: "proj-gh",
          existingWorkspaceId: "ws-gh",
          existingRoot: "/data/ws-gh",
          githubToken: "tok-123",
        }),
      );
      // The healed workspace is persisted in the mirror-refresh shape.
      expect(updateProjectWorkspace).toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({
          workspaceId: "ws-healed",
          workspaceStatus: "ready",
          workspaceRoot: "/data/ws-healed",
          workspaceError: null,
        }),
      );
      expect(updateProjectWorkspace).not.toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({ workspaceStatus: "not_prepared" }),
      );
      expect(updateProjectWorkspace).not.toHaveBeenCalledWith(
        "proj-gh",
        "user-1",
        expect.objectContaining({ workspaceStatus: "failed" }),
      );
      expect(claimProvisioningLock).not.toHaveBeenCalled();
    });

    it("recovers a GitHub mirror workspace when the liveness retry succeeds", async () => {
      // A single transient failure must not cost the mirror refresh: when
      // the retry finds the workspace alive, the normal re-sync runs.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          id: "proj-gh",
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "LabsConnected",
          githubRepo: "litlabs-website",
          workspaceId: "ws-gh",
          workspaceRoot: "/data/ws-gh",
          workspaceStatus: "ready",
        }),
      );
      // First lookup throws (terminal mid-restart, caught to null); the
      // retry finds the workspace ready.
      vi.mocked(getWorkspaceInternal)
        .mockRejectedValueOnce(new Error("terminal restarting"))
        .mockResolvedValue(
          fakeWorkspace({ workspaceId: "ws-gh", root: "/data/ws-gh", ready: true } as unknown as WorkspaceGetResponse),
        );
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("tok-123");
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-gh", root: "/data/ws-gh", branch: "main" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(result).toBe("ws-gh");
      expect(getWorkspaceInternal).toHaveBeenCalledTimes(2);
      // The retry success takes the normal mirror refresh path.
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: "github", existingWorkspaceId: "ws-gh" }),
      );
      expect(claimProvisioningLock).not.toHaveBeenCalled();
    });

    it("re-provisions when DB says ready but terminal server lost the workspace", async () => {
      // First getProject: ready but stale
      vi.mocked(getProject)
        .mockResolvedValueOnce(fakeProject({ workspaceId: "ws-stale", workspaceStatus: "ready" }));
      // getWorkspaceInternal returns null (lost)
      vi.mocked(getWorkspaceInternal).mockResolvedValue(null);
      // After reset, ensureCanonicalStudioProject returns not_prepared
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      const result = await provisionWorkspaceForProject("proj-1", "user-1");

      expect(result).toBe("ws-new");
      expect(prepareWorkspaceInternal).toHaveBeenCalled();
    });

    it("provisions a blank project workspace from scratch", async () => {
      // Option B (2026-12-17): a blank-static managed project now
      // provisions into the www file store — the terminal is never
      // called, so this succeeds while the terminal service sleeps.
      vi.mocked(isWwwStaticProject).mockReturnValue(true);
      vi.mocked(seedWwwStaticWorkspace).mockResolvedValue({ workspaceId: "www-static-proj-1", root: "www-static/proj-1" });
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "blank", templateId: "blank-static", workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      const result = await provisionWorkspaceForProject("proj-blank", "user-1");

      expect(result).toBe("www-static-proj-1");
      expect(seedWwwStaticWorkspace).toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
      expect(updateProjectWorkspace).toHaveBeenCalledWith(
        "proj-blank",
        "user-1",
        expect.objectContaining({
          workspaceId: "www-static-proj-1",
          workspaceStatus: "ready",
          workspaceRoot: "www-static/proj-1",
        }),
      );
    });

    it("provisions an empty-static project into the www store", async () => {
      vi.mocked(isWwwStaticProject).mockReturnValue(true);
      vi.mocked(seedWwwStaticWorkspace).mockResolvedValue({ workspaceId: "www-static-proj-1", root: "www-static/proj-1" });
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "template", templateId: "empty-static", workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      const result = await provisionWorkspaceForProject("proj-empty", "user-1");

      expect(result).toBe("www-static-proj-1");
      expect(seedWwwStaticWorkspace).toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("provisions a null-template project into the www store (defaults to blank-static)", async () => {
      vi.mocked(isWwwStaticProject).mockReturnValue(true);
      vi.mocked(seedWwwStaticWorkspace).mockResolvedValue({ workspaceId: "www-static-proj-1", root: "www-static/proj-1" });
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "blank", templateId: null, workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      const result = await provisionWorkspaceForProject("proj-null", "user-1");

      expect(result).toBe("www-static-proj-1");
      expect(seedWwwStaticWorkspace).toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("returns a ready www workspace without touching the terminal or the lock", async () => {
      vi.mocked(isWwwStaticProject).mockReturnValue(true);
      vi.mocked(isWwwStaticWorkspaceId).mockImplementation(
        (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
      );
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ workspaceId: "www-static-proj-1", workspaceStatus: "ready" }),
      );

      const result = await provisionWorkspaceForProject("proj-1", "user-1");

      expect(result).toBe("www-static-proj-1");
      expect(getWorkspaceInternal).not.toHaveBeenCalled();
      expect(claimProvisioningLock).not.toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("keeps a static project with a live terminal workspace on the terminal path", async () => {
      // The project's files live on the terminal volume; the www
      // branch must not strand them by switching stores.
      vi.mocked(isWwwStaticProject).mockReturnValue(true);
      vi.mocked(isWwwStaticWorkspaceId).mockImplementation(
        (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
      );
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ workspaceId: "ws-live", workspaceStatus: "ready" }),
      );
      vi.mocked(getWorkspaceInternal).mockResolvedValue(fakeWorkspace({ workspaceId: "ws-live", ready: true }));

      const result = await provisionWorkspaceForProject("proj-1", "user-1");

      expect(result).toBe("ws-live");
      expect(seedWwwStaticWorkspace).not.toHaveBeenCalled();
    });

    it("ensureWorkspaceAlive answers for a www workspace from the store, not the terminal", async () => {
      vi.mocked(isWwwStaticWorkspaceId).mockImplementation(
        (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
      );
      vi.mocked(listWwwStaticFiles).mockResolvedValue({ entries: [], workspaceId: "www-static-proj-1" });

      const result = await ensureWorkspaceAlive("proj-1", "user-1", "www-static-proj-1");

      expect(result).toEqual({ workspaceId: "www-static-proj-1", reprepared: false });
      expect(getWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("provisions a template project as managed source", async () => {
      // Regression: "template" is a legal source_type that previously
      // matched neither the blank nor the github branch, so a template
      // project could never be provisioned and reported "no valid source".
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "template" as unknown as "blank", templateId: "nextjs", workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-tmpl", root: "/data/ws-tmpl", branch: "main" }) as unknown as WorkspacePrepareResponse,
      );

      await expect(provisionWorkspaceForProject("proj-tmpl", "user-1")).resolves.toBe("ws-tmpl");
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(expect.objectContaining({
        sourceType: "managed",
        templateId: "nextjs",
      }));
    });

    it("throws when a GitHub project is missing its installation details", async () => {
      // A project that declares GitHub source but cannot reach it has a
      // genuinely invalid source — unlike a managed project, which never does.
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "github", githubInstallationId: null, githubOwner: null, githubRepo: null, workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());

      await expect(provisionWorkspaceForProject("proj-bad", "user-1")).rejects.toThrow("no valid source");
    });

    it("throws when the workspace provisioned but the DB write did not persist", async () => {
      // Regression: updateProjectWorkspace returning null used to be
      // ignored — the caller returned the new workspaceId while the row
      // still said "provisioning", stranding the workspace (the lock only
      // matches not_prepared/failed) and 409ing the next token request.
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(null);
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-new", root: "/data/ws-new" }) as unknown as WorkspacePrepareResponse,
      );

      await expect(provisionWorkspaceForProject("proj-1", "user-1")).rejects.toThrow(
        "could not be persisted",
      );
    });

    it("marks workspace as failed on provisioning error", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "blank", workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("Disk full"));

      await expect(provisionWorkspaceForProject("proj-fail", "user-1")).rejects.toThrow("Disk full");
      // Should have marked the workspace as failed with the error message
      expect(updateProjectWorkspace).toHaveBeenCalledWith("proj-fail", "user-1", expect.objectContaining({
        workspaceStatus: "failed",
        workspaceError: "Disk full",
      }));
    });

    it("preserves the HOST_EXECUTION_DISABLED code on the rethrown provisioning error (wave-4)", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ sourceType: "blank", workspaceId: null, workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      const blocked = new Error(
        'Workspace prepare failed (503): {"error":"Host execution is disabled in production","code":"HOST_EXECUTION_DISABLED"}',
      ) as Error & { code?: string };
      blocked.code = "HOST_EXECUTION_DISABLED";
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(blocked);

      const err = await provisionWorkspaceForProject("proj-blocked", "user-1").catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error & { code?: string }).code).toBe("HOST_EXECUTION_DISABLED");
      expect(updateProjectWorkspace).toHaveBeenCalledWith("proj-blocked", "user-1", expect.objectContaining({
        workspaceStatus: "failed",
      }));
    });

    it("releases the lock when file recovery owns provisioning and terminal prepare fails", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject({ workspaceStatus: "provisioning" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("terminal unavailable"));

      await expect(reprepareWorkspace("proj-1", "user-1")).rejects.toThrow("terminal unavailable");
      expect(updateProjectWorkspace).toHaveBeenCalledWith("proj-1", "user-1", expect.objectContaining({
        workspaceStatus: "failed",
        workspaceError: "terminal unavailable",
      }));
    });

    it("observes an existing provisioning owner and returns its ready workspace without preparing again", async () => {
      vi.mocked(getProject)
        .mockResolvedValueOnce(fakeProject({ workspaceStatus: "provisioning" }))
        .mockResolvedValueOnce(fakeProject({ workspaceId: "ws-owner", workspaceStatus: "ready" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "provisioning" }));

      await expect(provisionWorkspaceForProject("proj-1", "user-1")).resolves.toBe("ws-owner");
      expect(claimProvisioningLock).not.toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("provisions a workspace whose previous run failed (failed → recovery)", async () => {
      // Regression: a project whose first provision failed must recover on
      // the next call — the lock claim transitions failed → provisioning.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ workspaceId: null, workspaceStatus: "failed", workspaceError: "Disk full" }),
      );
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "failed" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject({ workspaceStatus: "provisioning" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-retry", root: "/data/ws-retry" }) as unknown as WorkspacePrepareResponse,
      );

      await expect(provisionWorkspaceForProject("proj-failed", "user-1")).resolves.toBe("ws-retry");
      expect(claimProvisioningLock).toHaveBeenCalledWith("proj-failed", "user-1");
      expect(prepareWorkspaceInternal).toHaveBeenCalled();
    });

    it("reclaims an interrupted provisioning lock instead of observing it for the full wait window", async () => {
      // Regression (process restart): the owner claimed the lock and died
      // mid-prepare, leaving workspace_status='provisioning' with a frozen
      // updated_at. The observer must recover the dead lock on sight —
      // not poll for the full 120s wait window.
      const staleUpdatedAt = new Date(Date.now() - 2 * PROVISIONING_LOCK_DEAD_MS).toISOString();
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ workspaceStatus: "provisioning", updatedAt: staleUpdatedAt }),
      );
      // Entry-point recovery races the in-loop recovery: either way the
      // dead lock is freed and this caller proceeds to claim.
      vi.mocked(recoverStaleProvisioning).mockResolvedValue(true);
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(
        fakeProject({ workspaceStatus: "provisioning", updatedAt: staleUpdatedAt }),
      );
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject({ workspaceStatus: "provisioning" }));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-revived", root: "/data/ws-revived" }) as unknown as WorkspacePrepareResponse,
      );

      await expect(provisionWorkspaceForProject("proj-dead", "user-1")).resolves.toBe("ws-revived");
      expect(recoverStaleProvisioning).toHaveBeenCalledWith("proj-dead", "user-1", PROVISIONING_LOCK_DEAD_MS);
      expect(claimProvisioningLock).toHaveBeenCalledWith("proj-dead", "user-1");
      expect(prepareWorkspaceInternal).toHaveBeenCalled();
    });

    it("does not reclaim a lock whose owner is actively heartbeating", async () => {
      // Protection: a fresh updated_at means the owner is alive. The
      // observer must keep polling — never recover — until the owner
      // finishes and the row flips to ready.
      const freshUpdatedAt = new Date().toISOString();
      vi.mocked(recoverStaleProvisioning).mockResolvedValue(false);
      vi.mocked(getProject)
        .mockResolvedValueOnce(fakeProject({ workspaceStatus: "provisioning", updatedAt: freshUpdatedAt }))
        .mockResolvedValueOnce(fakeProject({ workspaceStatus: "provisioning", updatedAt: freshUpdatedAt }))
        .mockResolvedValue(fakeProject({ workspaceId: "ws-live", workspaceStatus: "ready" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(
        fakeProject({ workspaceStatus: "provisioning", updatedAt: freshUpdatedAt }),
      );

      await expect(provisionWorkspaceForProject("proj-live", "user-1")).resolves.toBe("ws-live");
      // Only the entry-point sweep ran — no in-loop reclaim was attempted.
      expect(recoverStaleProvisioning).toHaveBeenCalledTimes(1);
      expect(claimProvisioningLock).not.toHaveBeenCalled();
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });

    it("heartbeats the lock while a prepare is in flight and stops when it settles", async () => {
      vi.useFakeTimers();
      try {
        let resolvePrepare: ((v: WorkspacePrepareResponse) => void) | undefined;
        vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
        vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
        vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject({ workspaceStatus: "provisioning" }));
        vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
        vi.mocked(touchProvisioningHeartbeat).mockResolvedValue(true);
        vi.mocked(prepareWorkspaceInternal).mockReturnValue(
          new Promise<WorkspacePrepareResponse>((resolve) => {
            resolvePrepare = resolve;
          }),
        );

        const pending = provisionWorkspaceForProject("proj-hb", "user-1");
        await vi.advanceTimersByTimeAsync(25_000);
        // Two beats in 25s — the lock stays fresh for observers.
        expect(vi.mocked(touchProvisioningHeartbeat).mock.calls.length).toBeGreaterThanOrEqual(2);

        resolvePrepare!({ workspaceId: "ws-hb", root: "/data/ws-hb" } as WorkspacePrepareResponse);
        await expect(pending).resolves.toBe("ws-hb");

        // After the prepare settles the heartbeat stops — no stray writes.
        const beats = vi.mocked(touchProvisioningHeartbeat).mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(vi.mocked(touchProvisioningHeartbeat).mock.calls.length).toBe(beats);
      } finally {
        vi.useRealTimers();
      }
    });

    it("fences a late success after the lock was reclaimed by a newer owner", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(
        fakeProject({ workspaceStatus: "provisioning", workspaceProvisioningToken: "old-token" }),
      );
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-old", root: "/data/ws-old" }) as unknown as WorkspacePrepareResponse,
      );
      // Both terminal writes miss because recoverStaleProvisioning replaced
      // old-token with a new owner's token before this worker returned.
      vi.mocked(updateProjectWorkspace).mockResolvedValue(null);

      await expect(provisionWorkspaceForProject("proj-fenced", "user-1")).rejects.toThrow(/persisted|workspace update/i);
      expect(vi.mocked(updateProjectWorkspace).mock.calls.every(([, , update]) =>
        update.expectedProvisioningToken === "old-token",
      )).toBe(true);
      expect(vi.mocked(updateProjectWorkspace).mock.calls.some(([, , update]) =>
        update.workspaceId === "ws-old",
      )).toBe(true);
    });

    it("fences a late failure so it cannot replace the newer owner's state", async () => {
      vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(
        fakeProject({ workspaceStatus: "provisioning", workspaceProvisioningToken: "old-token" }),
      );
      vi.mocked(prepareWorkspaceInternal).mockRejectedValue(new Error("old worker failed"));
      vi.mocked(updateProjectWorkspace).mockResolvedValue(null);

      await expect(provisionWorkspaceForProject("proj-fenced-failure", "user-1")).rejects.toThrow("old worker failed");
      expect(vi.mocked(updateProjectWorkspace).mock.calls).toHaveLength(1);
      expect(vi.mocked(updateProjectWorkspace).mock.calls[0][2]).toMatchObject({
        workspaceStatus: "failed",
        workspaceProvisioningToken: null,
        expectedProvisioningToken: "old-token",
      });
    });

    it("does not heartbeat a reclaimed token", async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(getProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
        vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
        vi.mocked(claimProvisioningLock).mockResolvedValue(
          fakeProject({ workspaceStatus: "provisioning", workspaceProvisioningToken: "old-token" }),
        );
        vi.mocked(updateProjectWorkspace).mockResolvedValue(null);
        vi.mocked(touchProvisioningHeartbeat).mockResolvedValue(false);
        vi.mocked(prepareWorkspaceInternal).mockReturnValue(new Promise(() => {}));

        void provisionWorkspaceForProject("proj-stale-heartbeat", "user-1");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(touchProvisioningHeartbeat).toHaveBeenCalledWith(
          "proj-stale-heartbeat",
          "user-1",
          "old-token",
        );
        // The database-enforced token predicate returns false for a
        // reclaimed worker; no write can refresh the new owner's lease.
        expect(await vi.mocked(touchProvisioningHeartbeat).mock.results[0].value).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("allows only the winning concurrent caller to prepare a workspace", async () => {
      let reads = 0;
      vi.mocked(getProject).mockImplementation(async () => {
        reads += 1;
        return reads <= 2
          ? fakeProject({ workspaceStatus: "not_prepared" })
          : fakeProject({ workspaceId: "ws-winner", workspaceStatus: "ready" });
      });
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock)
        .mockResolvedValueOnce(fakeProject({ workspaceStatus: "provisioning" }))
        .mockResolvedValueOnce(null);
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-winner", root: "/data/ws-winner" }) as unknown as WorkspacePrepareResponse,
      );

      const results = await Promise.all([
        provisionWorkspaceForProject("proj-1", "user-1"),
        provisionWorkspaceForProject("proj-1", "user-1"),
      ]);

      expect(results).toEqual(["ws-winner", "ws-winner"]);
      expect(prepareWorkspaceInternal).toHaveBeenCalledTimes(1);
    });

    it("throws when project is not found", async () => {
      vi.mocked(getProject).mockResolvedValue(null);

      await expect(provisionWorkspaceForProject("proj-missing", "user-1")).rejects.toThrow("Project not found");
    });

    it("rejects provisioning when the user does not own the project", async () => {
      // Ownership enforcement: getProject is called with the requesting
      // userId, and a project owned by someone else is rejected.
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ id: "proj-other", userId: "user-2", sourceType: "blank", templateId: "blank-static" }),
      );

      await expect(provisionWorkspaceForProject("proj-other", "user-1")).rejects.toThrow("Forbidden");
      expect(prepareWorkspaceInternal).not.toHaveBeenCalled();
    });
  });

  describe("static workspace end-to-end (Gate 1)", () => {
    // End-to-end flow: authenticated static project creation → workspace
    // provisions via the gitless "static" path → files are writable →
    // ownership is enforced → zero subprocesses on the web side.
    //
    // The terminal-server half (provision with zero subprocesses, file
    // write→read persistence) is covered by
    // terminal-server/__tests__/static-workspace-no-git.test.ts (10/10).
    // These tests cover the web-side contract: the correct sourceType is
    // sent, framework/GitHub projects are untouched, and no subprocess
    // is spawned anywhere in the web provisioning path.

    it("sends sourceType static for a blank-static project (full creation flow)", async () => {
      // Simulate: authenticated user-1 creates a static project.
      const project = fakeProject({
        id: "proj-e2e-static",
        userId: "user-1",
        sourceType: "blank",
        templateId: "blank-static",
        workspaceId: null,
        workspaceStatus: "not_prepared",
      });
      vi.mocked(getProject).mockResolvedValue(project);
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-e2e", root: "/data/ws-e2e", commitSha: "static-no-git" }) as unknown as WorkspacePrepareResponse,
      );

      const workspaceId = await provisionWorkspaceForProject("proj-e2e-static", "user-1");

      expect(workspaceId).toBe("ws-e2e");
      // The critical assertion: the terminal server receives "static",
      // not "managed" — this is what bypasses the git-backed path that
      // Gate 1 correctly blocks in production.
      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: "static",
          userId: "user-1",
          projectId: "proj-e2e-static",
          templateId: "blank-static",
        }),
      );
    });

    it("keeps framework projects on the managed (git-backed) path", async () => {
      // nextjs/react-vite/expo need npm + build steps; they stay on the
      // git-backed path which remains correctly blocked in production
      // until sandbox isolation exists.
      for (const templateId of ["nextjs", "react-vite", "expo-react-native"]) {
        vi.resetAllMocks();
        vi.mocked(getProject).mockResolvedValue(
          fakeProject({ sourceType: "template", templateId, workspaceId: null, workspaceStatus: "not_prepared" }),
        );
        vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
        vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
        vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
        vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
          ({ workspaceId: "ws-fw", root: "/data/ws-fw" }) as unknown as WorkspacePrepareResponse,
        );

        await provisionWorkspaceForProject("proj-fw", "user-1");

        expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
          expect.objectContaining({ sourceType: "managed", templateId }),
        );
      }
    });

    it("keeps GitHub projects on the github path", async () => {
      vi.mocked(getProject).mockResolvedValue(
        fakeProject({
          sourceType: "github",
          githubInstallationId: 123,
          githubOwner: "octo",
          githubRepo: "hello",
          workspaceId: null,
          workspaceStatus: "not_prepared",
        }),
      );
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-gh", root: "/data/ws-gh" }) as unknown as WorkspacePrepareResponse,
      );
      vi.mocked(getInstallationTokenForClone).mockResolvedValue("ghs_test");

      await provisionWorkspaceForProject("proj-gh", "user-1");

      expect(prepareWorkspaceInternal).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: "github" }),
      );
    });

    it("spawns zero subprocesses during static provisioning", async () => {
      // The web-side provisioning path must be pure HTTP calls to the
      // terminal server — no child_process usage anywhere. The module is
      // mocked at the top of this file; assert none of its functions
      // were invoked during the full provisioning flow.
      const cp = await import("child_process");

      vi.mocked(getProject).mockResolvedValue(
        fakeProject({ sourceType: "blank", templateId: "blank-static", workspaceId: null, workspaceStatus: "not_prepared" }),
      );
      vi.mocked(ensureCanonicalStudioProject).mockResolvedValue(fakeProject({ workspaceStatus: "not_prepared" }));
      vi.mocked(claimProvisioningLock).mockResolvedValue(fakeProject());
      vi.mocked(updateProjectWorkspace).mockResolvedValue(fakeProject());
      vi.mocked(prepareWorkspaceInternal).mockResolvedValue(
        ({ workspaceId: "ws-sp", root: "/data/ws-sp" }) as unknown as WorkspacePrepareResponse,
      );

      await provisionWorkspaceForProject("proj-sp", "user-1");

      expect(vi.mocked(cp.spawn)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.exec)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.execFile)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.execSync)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.spawnSync)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.execFileSync)).not.toHaveBeenCalled();
      expect(vi.mocked(cp.fork)).not.toHaveBeenCalled();
    });
  });
});
