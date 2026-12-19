import { NextResponse, after, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { resolveCurrentProject } from "@/lib/projects/resolve-current-project";
import { getProject } from "@/lib/projects/project-repository";
import type { ProjectRuntimeState, RuntimePhase, ProjectRuntimeError } from "@/lib/projects/runtime-state";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { describeProjectSource } from "@/lib/projects/project-source";
import { provisionWorkspaceForProject } from "@/lib/studio/workspace-recovery";
import { extractEmbeddedErrorCode, HOST_EXECUTION_DISABLED_CODE, isHostExecutionPermitted } from "@/lib/host-execution-guard";
import { isSandboxExecutionAvailable } from "@/lib/terminal-internal-client";

const FAILED_RECOVERY_BACKOFF_MS = 30_000;
const STALE_PROVISIONING_MS = 45_000;

function scheduleWorkspaceRecovery(projectId: string, userId: string): void {
  after(() =>
    provisionWorkspaceForProject(projectId, userId).catch((err) => {
      console.error(
        `[project-runtime] background workspace recovery failed for ${projectId}:`,
        err instanceof Error ? err.message : err,
      );
    }),
  );
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/project-runtime
 * GET /api/project-runtime?projectId=<id>
 *
 * Returns the canonical ProjectRuntimeState — the ONE source of truth for
 * the active project's runtime status. Every Studio panel consumes this.
 *
 * Resolution flow:
 * 1. Resolve the authenticated user.
 * 2. Resolve the active project (explicit ID or most recent).
 * 3. Confirm project membership.
 * 4. Resolve repository and branch.
 * 5. Resolve or provision the workspace.
 * 6. Compute the runtime phase.
 *
 * Terminal connection state is client-side (WebSocket) and is merged in
 * by the useProjectRuntime hook, not by this endpoint. This endpoint
 * reports workspace-level readiness. The hook combines workspace + terminal.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request).catch(() => ({ userId: null }));

  if (!userId) {
    return NextResponse.json({
      ...makeState("unauthenticated", {
        code: "UNAUTHENTICATED",
        message: "Sign in required to resolve project runtime.",
        recoveryHref: "/sign-in",
      }),
      lastCheckedAt: new Date().toISOString(),
    } satisfies ProjectRuntimeState);
  }

  const explicitProjectId = request.nextUrl.searchParams.get("projectId");
  const current = await resolveCurrentProject({ userId, explicitProjectId });

  if (!current) {
    return NextResponse.json({
      ...makeState("idle", {
        code: "NO_PROJECT",
        message: "No project selected. Create or select a project to begin.",
        recoveryHref: "/studio",
      }),
      lastCheckedAt: new Date().toISOString(),
    } satisfies ProjectRuntimeState);
  }

  // Fetch the full canonical project to get workspace details
  const project = await getProject(current.projectId, userId);
  if (!project) {
    return NextResponse.json({
      ...makeState("error", {
        code: "PROJECT_NOT_FOUND",
        message: "Project could not be resolved. It may have been deleted.",
        recoveryHref: "/studio",
      }),
      projectId: current.projectId,
      projectName: current.projectName,
      lastCheckedAt: new Date().toISOString(),
    } satisfies ProjectRuntimeState);
  }

  // Source facts come from the canonical source model, which keeps
  // ownership (managed vs GitHub), version control (Git) and remote
  // provider (GitHub) apart. Reading `branch` off the github_* columns
  // alone made every managed project report "—" despite having a real
  // `main` branch on disk.
  const source = describeProjectSource(project);
  const repository = source.githubRepository;
  const branch = source.branch;
  const workspaceId = project.workspaceId;
  const workspaceStatus = project.workspaceStatus;
  const workspacePath = project.workspaceRoot;

  // Runtime polling is the Studio's always-on recovery path. It kicks
  // never-started work immediately, retries a failed attempt only after
  // the same backoff used by GET /workspace, and only observes a healthy
  // provisioning owner while its heartbeat keeps updated_at fresh. This
  // prevents every 15s poll from creating another worker.
  // Repo gate (B2): on the hosted service a GitHub-backed project's
  // workspace prepare is fail-closed BY DESIGN (terminal isolation
  // policy — deliberately no override), so the gate is knowable from
  // project facts alone: GitHub-owned source + an environment where
  // host execution is not permitted. A gated project is a deliberate
  // product state, not a failure: recovery is never scheduled for it
  // (each attempt would only re-earn the same refusal and re-stamp the
  // project "failed"), and its runtime state reports the gate from the
  // first poll — no doomed prepare has to happen first.
  // Phase 2: the gate opens when the terminal server reports sandboxed
  // execution CURRENTLY available for this user — recovery scheduling
  // resumes and the runtime state stops reporting the gate. The probe
  // runs only when the host guard would refuse, and fails closed, so a
  // sandbox that is off (or unreachable) keeps today's behavior
  // exactly; an already-provisioned project is never re-locked either
  // way (its files stay browsable — reads were never gated here).
  // Stored-refusal fix (2026-11-14): compute sandbox availability
  // once and reuse it for both the repo gate and the stored-error
  // reporting clause below — a stored HOST_EXECUTION_DISABLED from a
  // pre-sandbox prepare must not keep reporting the gate after the
  // sandbox opens. The probe runs only where the host guard would
  // refuse, and fails closed.
  const sandboxAvailable = !isHostExecutionPermitted()
    ? await isSandboxExecutionAvailable(userId)
    : false;
  const repoGate =
    source.kind === "github" &&
    !isHostExecutionPermitted() &&
    !sandboxAvailable;

  const updatedAtMs = Date.parse(project.updatedAt);
  const ageMs = Number.isNaN(updatedAtMs) ? Number.POSITIVE_INFINITY : Date.now() - updatedAtMs;
  const recoveryDue =
    project.workspaceStatus === "not_prepared" ||
    (project.workspaceStatus === "failed" && ageMs > FAILED_RECOVERY_BACKOFF_MS) ||
    (project.workspaceStatus === "provisioning" && ageMs > STALE_PROVISIONING_MS);
  if (recoveryDue && !repoGate) scheduleWorkspaceRecovery(project.id, userId);

  // Determine workspace phase
  let phase: RuntimePhase;
  let error: ProjectRuntimeError | undefined;

  // Wave-4 truth: a prepare refused with HOST_EXECUTION_DISABLED is not a
  // transient failure — repo-backed workspaces cannot open on the hosted
  // service until a verified sandbox exists, and retrying can never
  // succeed. Name the code, use the honest message, and offer no retry.
  // The gate now also applies from first principles (repoGate above):
  // any not-ready workspace state of a gated project reports the gate,
  // including a fresh project that has never attempted a prepare.
  const hostExecBlocked =
    workspaceStatus !== "ready" &&
    (repoGate ||
      ((workspaceStatus === "failed" || workspaceStatus === "error") &&
        !sandboxAvailable &&
        extractEmbeddedErrorCode(project.workspaceError) === HOST_EXECUTION_DISABLED_CODE));

  if (!workspaceId) {
    phase = "workspace_not_provisioned";
    const isPreparing = workspaceStatus === "provisioning" || workspaceStatus === "preparing";
    const isFailed = workspaceStatus === "failed" || workspaceStatus === "error";
    error = hostExecBlocked
      ? {
          code: HOST_EXECUTION_DISABLED_CODE,
          message: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
        }
      : {
          code: isFailed ? "WORKSPACE_PROVISIONING_FAILED" : isPreparing ? "WORKSPACE_PROVISIONING" : "WORKSPACE_NOT_PROVISIONED",
          message: isFailed
            ? (project.workspaceError ?? "Workspace preparation failed. Retry to try again.")
            : isPreparing
              ? "Workspace is preparing. This will update automatically."
              : `Source for "${project.name}" has not been provisioned yet. LiTT will prepare it — no GitHub repository is required.`,
          recoveryAction: isFailed ? "retry_workspace" : "provision_workspace",
          ...(isFailed ? { recoveryHref: "/settings" } : {}),
        };
  } else if (workspaceStatus !== "ready") {
    phase = "workspace_not_ready";
    error = hostExecBlocked
      ? {
          code: HOST_EXECUTION_DISABLED_CODE,
          message: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
        }
      : {
          code: "WORKSPACE_NOT_READY",
          message:
            project.workspaceError ??
            `Workspace status is "${workspaceStatus ?? "unknown"}". The workspace may still be initializing or may have failed.`,
          recoveryAction: "retry_workspace",
          recoveryHref: "/settings",
        };
  } else {
    // Workspace is ready — terminal connection is client-side
    phase = "ready";
    // Build honesty (Larry, 2026-12-19): a repo-gated project whose
    // stored status reads "ready" used to report NO error here, so the
    // Studio header showed "Workspace ready, Verified" while every
    // build step failed "Host execution is disabled". The gate applies
    // from the same first principles even when the row says ready:
    // report the coded gate so every surface tells the truth. Phase
    // stays "ready" and reads stay open — an already-provisioned
    // project is never re-locked; only execution is unavailable.
    if (repoGate) {
      error = {
        code: HOST_EXECUTION_DISABLED_CODE,
        message: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
      };
    }
  }

  const state: ProjectRuntimeState = {
    phase,
    // Repo-gated projects never report execution available (2026-12-19).
    executionAvailable: phase === "ready" && !repoGate, // hook will refine with terminal state
    workspaceProvisioned: Boolean(workspaceId) && workspaceStatus === "ready",
    terminalConnected: false, // client-side hook sets this
    terminalServerReachable: false, // client-side hook sets this
    projectId: project.id,
    projectName: project.name,
    repository,
    branch,
    sourceType: project.sourceType ?? (repository ? "github" : "blank"),
    sourceKind: source.kind,
    sourceLabel: source.label,
    // A gated project reports the gate, never "error": the source view
    // already maps the stored-refusal case; the first-principles gate
    // covers fresh projects with no stored refusal yet.
    sourceStatus: hostExecBlocked ? "unavailable" : source.status,
    versionControl: source.versionControl,
    githubConnected: source.githubConnected,
    workspaceId,
    workspacePath,
    workspaceStatus,
    terminalSessionId: null, // client-side hook sets this
    previewState: "idle",
    logsState: "idle",
    deploymentState: project.previewUrl ? "preview" : "none",
    // Separated: reads work when workspace is ready (via API, no terminal needed)
    readAccess: phase === "ready",
    // writeSurfaceAvailable = workspace provisioned (files writable via API)
    // The hook will also set this true if terminal connects (PTY writes)
    writeSurfaceAvailable: phase === "ready",
    writeAccess: phase === "ready", // legacy alias
    // Policy: writes always require approval. NOT derived from connection state.
    writeApprovalRequired: true,
    // Voice — client-side hook refines these
    voiceConfigured: false,
    voiceSessionConnected: false,
    lastCheckedAt: new Date().toISOString(),
    error,
  };

  return NextResponse.json(state, {
    headers: { "Cache-Control": "no-store" },
  });
}

function makeState(phase: RuntimePhase, error?: ProjectRuntimeError): Omit<ProjectRuntimeState, "lastCheckedAt"> {
  return {
    phase,
    executionAvailable: false,
    workspaceProvisioned: false,
    terminalConnected: false,
    terminalServerReachable: false,
    projectId: null,
    projectName: null,
    repository: null,
    branch: null,
    sourceType: null,
    sourceKind: null,
    sourceLabel: null,
    sourceStatus: null,
    versionControl: "none",
    githubConnected: false,
    workspaceId: null,
    workspacePath: null,
    workspaceStatus: null,
    terminalSessionId: null,
    previewState: "idle",
    logsState: "idle",
    deploymentState: "none",
    readAccess: false,
    writeSurfaceAvailable: false,
    writeAccess: false,
    writeApprovalRequired: true,
    voiceConfigured: false,
    voiceSessionConnected: false,
    error,
  };
}
