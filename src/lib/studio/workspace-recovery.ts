import "server-only";
import {
  getProject,
  updateProjectWorkspace,
  claimProvisioningLock,
  recoverStaleProvisioning,
  ensureCanonicalStudioProject,
  touchProvisioningHeartbeat,
} from "@/lib/projects/project-repository";
import {
  getWorkspaceInternal,
  prepareWorkspaceInternal,
} from "@/lib/terminal-internal-client";
import { getInstallationTokenForClone } from "@/lib/github-app";
import { extractEmbeddedErrorCode } from "@/lib/host-execution-guard";
import { isManagedSourceType, isStaticTemplateId } from "@/lib/projects/project-source";
import {
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  listWwwStaticFiles,
  seedWwwStaticWorkspace,
} from "@/lib/studio/www-static-workspace";
import type { CanonicalProject } from "@/lib/projects/types";
import { restoreWorkspaceFromLatestDeployment } from "./workspace-rehydration";
import {
  FILE_SERVICE_SLEEPING_MESSAGE,
  PREVIEW_SERVICE_SLEEPING_CODE,
  isSleptServiceError,
  isSleptServiceText,
} from "./slept-service-error";

/**
 * Shared workspace recovery logic.
 *
 * When the DB says workspace_status === "ready" but the terminal server
 * has lost the workspace (restart, crash, eviction), this module
 * re-provisions automatically instead of returning an error to the user.
 *
 * Used by:
 * - /api/studio-projects/[projectId]/files/route.ts (GET + POST)
 * - /api/studio-projects/[projectId]/workspace/route.ts (GET)
 */

export interface RecoveredWorkspace {
  workspaceId: string;
  reprepared: boolean;
  /**
   * True when a re-prepare ran during this call but the resulting
   * workspace STILL does not resolve on the terminal server — the heal
   * was attempted and failed (e.g. the GitHub-mirror branch served the
   * existing workspace after its best-effort heal failed). Distinct
   * from a plain reprepared:false, which also covers "the workspace
   * was simply alive, nothing ran". Callers use this to escalate to a
   * full prepare instead of retrying the dead workspace ID.
   */
  healFailed?: boolean;
  /**
   * Set when a re-prepare landed on an empty root and the workspace was
   * rehydrated from this deployment's snapshot (static managed projects
   * only). The deployed content won over the seeded welcome scaffold.
   */
  restoredFromDeploymentId?: string;
  /**
   * True when a re-prepare landed on an empty root for a project that
   * HAS deployments, but no complete snapshot could be restored — the
   * workspace holds only the scaffold while deployed content exists
   * elsewhere. Surfaces must report this, never a silent "ready".
   */
  contentLoss?: boolean;
  /** The newest deployment that survives for the project, when contentLoss is set. */
  survivingDeploymentId?: string | null;
}

const PROVISIONING_POLL_MS = 500;
const PROVISIONING_WAIT_MS = 120_000;

/**
 * How often the lock owner bumps the row while a prepare is in flight.
 * The heartbeat is the liveness signal that distinguishes "actively
 * provisioning" from "the process holding this lock is gone".
 */
export const PROVISIONING_HEARTBEAT_MS = 10_000;

/**
 * A "provisioning" row whose updated_at has not moved in this long is
 * dead: the owner crashed, was redeployed, or its invocation was killed
 * mid-prepare. Comfortably above the heartbeat interval so transient
 * write slowness never gets a live job reclaimed by an observer.
 */
export const PROVISIONING_LOCK_DEAD_MS = 45_000;

/**
 * Beat the provisioning lock while this process owns it. Returns a stop
 * function — the caller must invoke it when the prepare settles.
 *
 * Only the claim winner may run this: the heartbeat is conditioned on
 * workspace_status='provisioning', so an observer firing it would keep a
 * dead owner's lock looking alive forever.
 */
function startProvisioningHeartbeat(projectId: string, userId: string, provisioningToken: string): () => void {
  const timer = setInterval(() => {
    void touchProvisioningHeartbeat(projectId, userId, provisioningToken);
  }, PROVISIONING_HEARTBEAT_MS);
  // The heartbeat must never keep a Node process alive by itself
  // (tests, one-shot scripts).
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/**
 * Attach the machine error code (when one is recoverable) to an Error so
 * downstream routes can key truthful states off it — e.g. the
 * terminal-server's fail-closed HOST_EXECUTION_DISABLED, which the stored
 * workspaceError carries only as embedded JSON text.
 */
function withProvisioningCode(error: Error, source?: unknown): Error {
  const rawCode = (source as { code?: unknown } | null | undefined)?.code;
  const code = typeof rawCode === "string" ? rawCode : extractEmbeddedErrorCode(error.message);
  if (code) (error as { code?: string }).code = code;
  return error;
}

function workspaceProvisioningError(project: CanonicalProject): Error {
  return withProvisioningCode(new Error(project.workspaceError || "Workspace provisioning failed"));
}

function sanitizeProvisioningError(error: unknown): string {
  if (isSleptServiceError(error)) return FILE_SERVICE_SLEEPING_MESSAGE;
  const raw = error instanceof Error ? error.message : String(error || "Workspace provisioning failed");
  return raw
    .replace(/https?:\/\/[^\s]+/gi, "[redacted endpoint]")
    .replace(/(?:api[-_]?key|token|secret|password)\s*[=:]\s*[^\s,}]+/gi, "credential=[redacted]")
    .slice(0, 500) || "Workspace provisioning failed";
}

/**
 * Observe an existing provisioning owner. This deliberately does not claim
 * or POST another prepare request: the owner must be allowed to finish, or a
 * stale lock must be recovered before a new owner is elected.
 */
async function waitForProvisioning(
  projectId: string,
  userId: string,
): Promise<string | null> {
  const deadline = Date.now() + PROVISIONING_WAIT_MS;

  while (Date.now() < deadline) {
    const current = await getProject(projectId, userId);
    if (!current) throw new Error("Project not found");
    if (current.workspaceStatus === "ready" && current.workspaceId) {
      return current.workspaceId;
    }
    if (current.workspaceStatus === "failed") {
      throw workspaceProvisioningError(current);
    }
    if (current.workspaceStatus !== "provisioning") return null;

    // Dead-owner detection. A live owner heartbeats updated_at while its
    // prepare runs; a row frozen past the dead-lock window means the
    // process holding the lock is gone (crash, redeploy, killed
    // invocation). Recover it now — inside the observation loop, not
    // after the full wait — and return null so the caller claims the
    // freed lock itself. recoverStaleProvisioning's conditional UPDATE
    // only matches a row that is still stale, so an owner that heartbeats
    // between our read and the reclaim is never touched.
    const lockAgeMs = Date.now() - Date.parse(current.updatedAt);
    if (lockAgeMs > PROVISIONING_LOCK_DEAD_MS) {
      const recovered = await recoverStaleProvisioning(
        projectId,
        userId,
        PROVISIONING_LOCK_DEAD_MS,
      );
      if (recovered) return null;
    }

    await new Promise((resolve) => setTimeout(resolve, PROVISIONING_POLL_MS));
  }

  // The lock owner did not finish in time. Only now is it safe to recover the
  // stale lock and let the caller below attempt one new claim.
  await recoverStaleProvisioning(projectId, userId, PROVISIONING_WAIT_MS);
  const current = await getProject(projectId, userId);
  if (current?.workspaceStatus === "ready" && current.workspaceId) {
    return current.workspaceId;
  }
  if (current?.workspaceStatus === "failed") {
    throw workspaceProvisioningError(current);
  }
  return null;
}

/**
 * Check whether a workspace still exists on the terminal server.
 * If it doesn't, re-provision it automatically.
 * Returns the (possibly new) workspaceId.
 *
 * The reprepared flag is truthful: it is set only when the workspace
 * that the re-prepare produced actually resolves on the terminal
 * server afterwards. A re-prepare that merely "served the existing
 * workspace" (the GitHub-mirror branch after a failed heal) leaves the
 * descriptor unregistered — reporting reprepared there made callers
 * retry a dead workspace ID and surface the terminal's 404. That case
 * returns reprepared: false with healFailed: true instead, so callers
 * can escalate to a full prepare.
 */
export async function ensureWorkspaceAlive(
  projectId: string,
  userId: string,
  currentWorkspaceId: string,
): Promise<RecoveredWorkspace> {
  // www-hosted static workspaces live in the project_files store, not
  // on the terminal server: there is no terminal descriptor to lose.
  // The workspace is alive exactly when the store answers for it.
  if (isWwwStaticWorkspaceId(currentWorkspaceId)) {
    await listWwwStaticFiles(projectId, ".");
    return { workspaceId: currentWorkspaceId, reprepared: false };
  }
  // First check if the workspace still exists on the terminal server.
  // A descriptor that resolves but reports ready === false is NOT
  // alive: loadPersisted keeps root-missing descriptors registered as
  // not-ready, and /ws-files refuses them with 409 "Workspace not
  // ready". Returning "not reprepared" for one (the previous behavior)
  // told callers the workspace was fine and stranded Files on the 409
  // forever — a not-ready descriptor must go through the same
  // re-prepare path as a missing one. (ready is only ever false when
  // the terminal explicitly says so; an absent flag keeps the old
  // exists-means-alive reading.)
  const ws = await getWorkspaceInternal(currentWorkspaceId, userId).catch((error) => {
    // A slept terminal service is not a lost workspace. Re-preparing
    // would call the same asleep service and surface its raw edge 404.
    if (isSleptServiceError(error)) throw error;
    return null;
  });
  if (ws && ws.ready !== false) {
    return { workspaceId: currentWorkspaceId, reprepared: false };
  }

  // Workspace was lost — re-prepare
  await reprepareWorkspace(projectId, userId);
  const project = await getProject(projectId, userId);
  if (!project?.workspaceId) {
    throw new Error("Workspace recovery failed: no workspace ID after re-preparation");
  }

  // Verify the re-prepare actually restored a live workspace before
  // claiming it did (see the contract note above). A descriptor that
  // resolves but is still not-ready is not a restoration either.
  const verified = await getWorkspaceInternal(project.workspaceId, userId).catch((error) => {
    if (isSleptServiceError(error)) throw error;
    return null;
  });
  if (!verified || verified.ready === false) {
    return { workspaceId: project.workspaceId, reprepared: false, healFailed: true };
  }
  const recovered: RecoveredWorkspace = { workspaceId: project.workspaceId, reprepared: true };

  // A re-prepare onto an empty root seeds only the blank welcome
  // scaffold. For a static, LiTT-managed project that has deployments,
  // the deployed snapshot is the real content and must win over the
  // scaffold: restore it as part of recovery. Repo-backed projects are
  // excluded — their repository is the source of truth and the prepare
  // path already mirrors it. The restore helper never throws; an
  // unrestorable loss is reported on the result, not hidden.
  if (project.framework === "static" && isManagedSourceType(project.sourceType)) {
    const outcome = await restoreWorkspaceFromLatestDeployment({
      projectId,
      userId,
      workspaceId: project.workspaceId,
    });
    if (outcome.kind === "restored") {
      recovered.restoredFromDeploymentId = outcome.deploymentId;
    } else if (outcome.kind === "content-loss") {
      recovered.contentLoss = true;
      recovered.survivingDeploymentId = outcome.survivingDeploymentId;
    }
  }
  return recovered;
}

/**
 * Re-prepare a workspace from scratch.
 * Clears stale DB records, claims the provisioning lock, and provisions.
 * Throws if provisioning fails.
 */
export async function reprepareWorkspace(
  projectId: string,
  userId: string,
): Promise<string> {
  // All callers, including file recovery, use the same lock owner. In
  // particular, this function must never claim a lock and then throw without
  // transitioning it to failed.
  return provisionWorkspaceForProject(projectId, userId);
}

/**
 * One best-effort re-prepare of a GitHub mirror workspace whose terminal
 * descriptor is gone, run from the mirror branch after the liveness
 * retry has failed. Returns the (possibly new) workspaceId on success,
 * or null when the heal could not be completed — the caller then falls
 * back to serving the existing workspace with the status untouched.
 *
 * Why this exists: the Studio gate reads the DB record, but preview
 * start, files, and exec consult only the terminal server's in-memory
 * workspace registry. That registry's boot reload drops descriptors
 * whose root is not visible at the load instant, and a later persist
 * seals the loss — the DB keeps saying "ready" while every registry
 * lookup 404s. Before #989 a liveness miss fell through to a full
 * re-provision, which re-registered the descriptor; #989 removed the
 * demotion (correctly — one bad lookup must never latch the gate) but
 * with it the only heal a ready mirror project had. This restores the
 * heal without restoring the latch: nothing here writes "not_prepared"
 * or "failed", and a failed heal changes no state at all.
 *
 * Lock discipline: claimProvisioningLock only transitions rows out of
 * "not_prepared"/"failed", so a "ready" mirror row can never be
 * claimed — the claim half of the discipline cannot engage here. The
 * observe half can: if another request has claimed provisioning since
 * our read, share its outcome via waitForProvisioning instead of
 * preparing in parallel. Otherwise the heal prepares in exactly the
 * shape of the mirror refresh above (adoption hints, persist on
 * success), which is the lock-free discipline the mirror branch has
 * always used for its re-syncs.
 */
async function attemptMirrorWorkspaceHeal(
  project: CanonicalProject,
  userId: string,
): Promise<string | null> {
  try {
    const current = await getProject(project.id, userId).catch(() => null);
    if (current?.workspaceStatus === "provisioning") {
      const completed = await waitForProvisioning(project.id, userId).catch(() => null);
      if (completed) return completed;
    }
    const basis = current ?? project;
    if (
      basis.workspaceStatus === "ready" &&
      basis.workspaceId &&
      basis.workspaceId !== project.workspaceId
    ) {
      // Another request already replaced the workspace while we were
      // checking liveness; its prepare registered the new descriptor,
      // so there is nothing left to heal.
      return basis.workspaceId;
    }

    const githubToken = await getInstallationTokenForClone({
      installationId: basis.githubInstallationId!,
      owner: basis.githubOwner!,
      repo: basis.githubRepo!,
    });
    const result = await prepareWorkspaceInternal({
      sourceType: "github",
      userId,
      projectId: project.id,
      installationId: basis.githubInstallationId!,
      owner: basis.githubOwner!,
      repo: basis.githubRepo!,
      branch: basis.githubBranch ?? "main",
      commitSha: basis.latestCommitSha,
      githubToken,
      existingRoot: basis.workspaceRoot,
      existingWorkspaceId: basis.workspaceId,
    });
    await updateProjectWorkspace(project.id, userId, {
      workspaceId: result.workspaceId,
      workspaceStatus: "ready",
      workspaceRoot: result.root,
      workspaceBranch: result.branch ?? null,
      workspacePreparedAt: new Date().toISOString(),
      workspaceError: null,
    });
    return result.workspaceId;
  } catch (err) {
    console.warn(
      `[provisionWorkspaceForProject] GitHub workspace heal failed for project ${project.id}; serving existing workspace:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Provision a workspace for a project from scratch (or re-provision if lost).
 *
 * This is the single shared entry point for workspace provisioning used by:
 * - /api/studio-projects/[projectId]/workspace/prepare (explicit prepare)
 * - /api/studio-projects/[projectId]/preview POST (auto-provision before starting dev server)
 *
 * It is idempotent: if the workspace is already ready AND alive on the terminal
 * server, it returns immediately. If the workspace is missing or stale, it
 * claims the provisioning lock and provisions a fresh one.
 *
 * Returns the (possibly new) workspaceId. Throws on provisioning failure.
 */
export async function provisionWorkspaceForProject(
  projectId: string,
  userId: string,
): Promise<string> {
  const project = await getProject(projectId, userId);
  if (!project) throw new Error("Project not found");
  if (project.userId !== userId) throw new Error("Forbidden");

  // GitHub-backed projects are mirrors: the repo is the source of truth, so a
  // "ready" workspace must be re-synced on provision — otherwise the preview
  // serves stale files forever (the fetch/pull only happens inside
  // prepareWorkspace). Managed workspaces ARE the source of truth, so the
  // early return below is safe for them.
  const isGithubMirror =
    project.sourceType === "github" &&
    project.githubInstallationId &&
    project.githubOwner &&
    project.githubRepo;

  // www-hosted static workspace (Option B): a static-template managed
  // project provisions entirely inside www — its files live in the
  // project_files store — so it never waits on the terminal service.
  // A project that already holds a live TERMINAL workspace is left on
  // the terminal path below: its files are on the terminal volume and
  // switching stores would strand them.
  const wwwStatic = isWwwStaticProject(project);
  if (wwwStatic && project.workspaceStatus === "ready" && isWwwStaticWorkspaceId(project.workspaceId)) {
    return project.workspaceId!;
  }
  const hasTerminalWorkspace =
    Boolean(project.workspaceId) && !isWwwStaticWorkspaceId(project.workspaceId);

  // If the workspace is already ready in DB, verify it still exists on the
  // terminal server. Railway restarts/crashes can lose in-memory workspaces.
  if (project.workspaceId && project.workspaceStatus === "ready" && !isGithubMirror) {
    const ws = await getWorkspaceInternal(project.workspaceId, userId).catch(() => null);
    if (ws && ws.ready) {
      return project.workspaceId;
    }
    // Workspace lost on terminal-server — reset the status only.
    // workspaceId/workspaceRoot stay as adoption hints so the
    // durable source on the volume is reattached, not replaced.
    await updateProjectWorkspace(projectId, userId, {
      workspaceStatus: "not_prepared",
      workspaceError: null,
    });
  }

  // GitHub mirror refresh: an existing, alive workspace is re-synced to the
  // latest repo state via prepareWorkspace (fetch/pull). Best-effort — if the
  // pull fails (e.g. uncommitted agent work blocks it), keep serving the
  // existing workspace instead of breaking the preview.
  if (isGithubMirror && project.workspaceId && project.workspaceStatus === "ready") {
    // The liveness check is a single GET against the terminal. A terminal
    // restart (registry reload, binding reconcile), a canary-cycle gap,
    // or a transient probe failure can make it fail for a workspace that
    // is actually fine — so retry once before drawing any conclusion.
    let ws = await getWorkspaceInternal(project.workspaceId, userId).catch(() => null);
    if (!ws || !ws.ready) {
      ws = await getWorkspaceInternal(project.workspaceId, userId).catch(() => null);
    }
    if (ws && ws.ready) {
      try {
        const githubToken = await getInstallationTokenForClone({
          installationId: project.githubInstallationId!,
          owner: project.githubOwner!,
          repo: project.githubRepo!,
        });
        const result = await prepareWorkspaceInternal({
          sourceType: "github",
          userId,
          projectId,
          installationId: project.githubInstallationId!,
          owner: project.githubOwner!,
          repo: project.githubRepo!,
          branch: project.githubBranch ?? "main",
          commitSha: project.latestCommitSha,
          githubToken,
          existingRoot: project.workspaceRoot,
          existingWorkspaceId: project.workspaceId,
        });
        await updateProjectWorkspace(projectId, userId, {
          workspaceId: result.workspaceId,
          workspaceStatus: "ready",
          workspaceRoot: result.root,
          workspaceBranch: result.branch ?? null,
          workspacePreparedAt: new Date().toISOString(),
          workspaceError: null,
        });
        return result.workspaceId;
      } catch (err) {
        console.warn(
          `[provisionWorkspaceForProject] GitHub refresh failed for project ${projectId}; serving existing workspace:`,
          err instanceof Error ? err.message : err,
        );
        return project.workspaceId;
      }
    }
    // Liveness still failing after the retry. Make ONE best-effort
    // re-prepare attempt before falling back to serving the existing
    // workspace: the miss can be a genuinely lost terminal workspace
    // (registry boot reload dropped the descriptor), and since #989
    // this branch is the only place a ready mirror project can heal —
    // every registry consumer (preview start, files, exec) fails on
    // the missing descriptor forever otherwise. The heal never
    // demotes: on success it persists and returns the re-registered
    // workspace; on failure it writes nothing and the #989 posture
    // below applies verbatim.
    const healed = await attemptMirrorWorkspaceHeal(project, userId);
    if (healed) return healed;
    // Give it the same best-effort posture as a failed mirror refresh
    // above: keep serving the existing workspace and leave
    // workspaceStatus untouched. Stamping "not_prepared" here forced
    // a full cold re-provision (fresh sandbox plus whole-tree mirror)
    // on the strength of one bad lookup, and every Studio surface
    // derives the repo-workspace gate from that one DB field — so a
    // transient terminal blip latched the whole project into the gate
    // until a re-prepare happened to complete. A workspace that was
    // never prepared never reaches this branch (no workspaceId, or
    // its status is not "ready"), so first-time provisioning below is
    // unchanged.
    console.warn(
      `[provisionWorkspaceForProject] GitHub workspace liveness check failed after retry for project ${projectId}; serving existing workspace without demoting status`,
    );
    return project.workspaceId;
  }

  // Recover dead provisioning locks before attempting a fresh claim.
  // Live owners heartbeat updated_at, so the dead-lock window — not the
  // old 5-minute timeout — is the safe reclaim threshold: an interrupted
  // lock frees in ~45s instead of hanging every caller for 120s+.
  await recoverStaleProvisioning(projectId, userId, PROVISIONING_LOCK_DEAD_MS);

  // Ensure the project exists as a canonical studio_projects row.
  let canonical: CanonicalProject;
  try {
    canonical = await ensureCanonicalStudioProject(projectId, userId);
  } catch {
    throw new Error("Could not establish canonical project record for provisioning");
  }

  // If another request is already provisioning, observe it. Do not turn a
  // single in-flight prepare into a repeated POST retry storm.
  if (canonical.workspaceStatus === "provisioning") {
    const completed = await waitForProvisioning(projectId, userId);
    if (completed) return completed;
  }

  // Atomically claim the provisioning lock.
  const claimed = await claimProvisioningLock(projectId, userId);
  let owner = claimed;
  if (!claimed) {
    const completed = await waitForProvisioning(projectId, userId);
    if (completed) return completed;
    // A stale lock may have been recovered between the initial read and the
    // atomic claim. Re-read once and claim only if it is now claimable.
    const refreshed = await getProject(projectId, userId);
    if (refreshed?.workspaceStatus === "ready" && refreshed.workspaceId) {
      return refreshed.workspaceId;
    }
    if (!refreshed || refreshed.workspaceStatus === "provisioning") {
      throw new Error("Workspace provisioning did not settle");
    }
    const retryClaim = await claimProvisioningLock(projectId, userId);
    if (!retryClaim) throw new Error("Workspace provisioning did not settle");
    owner = retryClaim;
  }

  // We own the lock — provision the workspace. The heartbeat proves
  // liveness to observers for the whole prepare: without it a prepare
  // running longer than the dead-lock window looks identical to a crashed
  // process and gets reclaimed mid-flight.
  const provisioningToken = owner?.workspaceProvisioningToken;
  if (!provisioningToken) {
    throw new Error("Workspace provisioning claim did not return an ownership token");
  }
  const stopHeartbeat = startProvisioningHeartbeat(projectId, userId, provisioningToken);
  try {
    // Use the row returned by the atomic claim so adoption hints and source
    // metadata cannot come from the stale pre-lock read.
    const provisioningProject = {
      ...project,
      // The atomic claim result is authoritative for mutable workspace
      // adoption fields, while the original project remains the source of
      // truth for immutable source/template metadata in legacy test/migration
      // paths that may return a partial claim row.
      workspaceId: owner?.workspaceId ?? project.workspaceId,
      workspaceRoot: owner?.workspaceRoot ?? project.workspaceRoot,
    };
    const adoption = {
      existingRoot: provisioningProject.workspaceRoot,
      existingWorkspaceId: provisioningProject.workspaceId,
    };

    let result;
    if (wwwStatic && !hasTerminalWorkspace) {
      // Name the www workspace and mark ready — clean start, no
      // files seeded, no terminal call, so this succeeds while the
      // terminal sleeps.
      const seeded = await seedWwwStaticWorkspace(provisioningProject);
      result = {
        workspaceId: seeded.workspaceId,
        root: seeded.root,
        branch: null as string | null,
      };
    } else if (isManagedSourceType(provisioningProject.sourceType)) {
      const templateId = provisioningProject.templateId ?? "blank-static";
      // Static-site templates (no build step) provision via the gitless
      // "static" path — Gate 1 blocks all git operations in production.
      // Framework templates keep the "managed" (git-backed) path.
      const provisionSourceType = isStaticTemplateId(templateId) ? "static" : "managed";
      result = await prepareWorkspaceInternal({
        sourceType: provisionSourceType,
        userId,
        projectId,
        templateId,
        ...adoption,
      });
    } else if (
      provisioningProject.sourceType === "github" &&
      provisioningProject.githubInstallationId &&
      provisioningProject.githubOwner &&
      provisioningProject.githubRepo
    ) {
      const githubToken = await getInstallationTokenForClone({
        installationId: provisioningProject.githubInstallationId,
        owner: provisioningProject.githubOwner,
        repo: provisioningProject.githubRepo,
      });
      result = await prepareWorkspaceInternal({
        sourceType: "github",
        userId,
        projectId,
        installationId: provisioningProject.githubInstallationId,
        owner: provisioningProject.githubOwner,
        repo: provisioningProject.githubRepo,
        branch: provisioningProject.githubBranch ?? "main",
        commitSha: provisioningProject.latestCommitSha,
        githubToken,
        ...adoption,
      });
    } else {
      await updateProjectWorkspace(projectId, userId, {
        workspaceStatus: "failed",
        workspaceError: "Project has no valid source for workspace provisioning",
        workspaceProvisioningToken: null,
        expectedProvisioningToken: provisioningToken,
      });
      throw new Error("Project has no valid source for workspace provisioning");
    }

    const persisted = await updateProjectWorkspace(projectId, userId, {
      workspaceId: result.workspaceId,
      workspaceStatus: "ready",
      workspaceRoot: result.root,
      workspaceBranch: result.branch ?? null,
      workspacePreparedAt: new Date().toISOString(),
      workspaceError: null,
      workspaceProvisioningToken: null,
      expectedProvisioningToken: provisioningToken,
    });
    if (!persisted) {
      throw new Error("Workspace provisioned but the project record could not be persisted");
    }

    return result.workspaceId;
  } catch (err) {
    const message = sanitizeProvisioningError(err);
    try {
      await updateProjectWorkspace(projectId, userId, {
        workspaceStatus: "failed",
        workspaceError: message,
        workspaceProvisioningToken: null,
        expectedProvisioningToken: provisioningToken,
      });
    } catch {
      // The write failure is already logged inside updateProjectWorkspace —
      // don't let it mask the provisioning error being rethrown below.
    }
    throw withProvisioningCode(new Error(message), err);
  } finally {
    stopHeartbeat();
  }
}

/**
 * Normalize raw terminal-server error text into a clean user-facing message.
 * Prevents nested JSON like {"error":"Workspace not found"} from reaching the UI.
 */
export function normalizeFileError(text: string): string {
  if (isSleptServiceText(text) || text.includes(PREVIEW_SERVICE_SLEEPING_CODE)) {
    return FILE_SERVICE_SLEEPING_MESSAGE;
  }
  // Try to parse nested JSON error. Railway's edge payload uses
  // `message`, while the terminal application uses `error`; both are
  // machine payloads and neither should render as raw JSON.
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    const message =
      typeof parsed.error === "string" ? parsed.error :
      typeof parsed.message === "string" ? parsed.message :
      null;
    if (message) {
      if (message.toLowerCase().includes("workspace not found")) {
        return "Workspace is not available. It may have been reset — please refresh.";
      }
      if (message.toLowerCase() === "application not found") {
        return FILE_SERVICE_SLEEPING_MESSAGE;
      }
      return message;
    }
  } catch {
    // Not JSON — fall through
  }

  const lower = text.toLowerCase();
  if (lower.includes("application not found")) return FILE_SERVICE_SLEEPING_MESSAGE;
  if (lower.includes("workspace not found")) {
    return "Workspace is not available. It may have been reset — please refresh.";
  }
  if (lower.includes("unauthorized") || lower.includes("forbidden")) {
    return "You do not have access to this workspace.";
  }
  return text || "Unknown error";
}
