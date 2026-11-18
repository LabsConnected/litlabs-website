import { NextRequest, NextResponse, after } from "next/server";
import { auth } from "@/lib/auth";
import { getInstallationOctokit } from "@/lib/github-app";
import {
  createBlankProject,
  createGithubProject,
  createLocalProject,
  findReusableEmptyBlankProject,
  listProjects,
  ProjectConflictError,
  PROJECT_TEMPLATES,
} from "@/lib/projects/project-repository";
import {
  LocalPathError,
  resolveAuthorizedLocalPath,
} from "@/lib/projects/local-paths";
import { getActivePairedDevice } from "@/lib/projects/local-devices";
import { supabaseAdmin } from "@/lib/supabase";
import { isHostExecutionPermitted } from "@/lib/host-execution-guard";
import { isSandboxExecutionAvailable } from "@/lib/terminal-internal-client";
import { provisionWorkspaceForProject } from "@/lib/studio/workspace-recovery";
import { getProject } from "@/lib/projects/project-repository";
import type { ProjectTemplateId } from "@/lib/projects/types";
import { validateProjectName } from "@/lib/projects/project-name";

/**
 * GET /api/studio-projects
 * List all canonical projects for the authenticated user.
 * Returns both studio_projects and legacy-only projects.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let result;
  try {
    result = await listProjects(userId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }

  // Projects-card availability truth (stored-refusal fix,
  // 2026-11-14): a repo-backed project whose prepare settled
  // failed/error can still carry a stored HOST_EXECUTION_DISABLED
  // refusal that Studio no longer shows — once the sandbox reports
  // execution available, that verdict is stale and the card must
  // read as a retryable setup failure, not "Repo workspace
  // unavailable". Probe the SAME availability Studio's
  // workspace-state route probes, once for the whole list, and only
  // when some project matches the exact refusal shape (repo-backed +
  // settled failure + host guard refusing). The probe fails closed,
  // so an unreachable terminal keeps today's unavailable badge; a
  // probe failure here must never fail the list itself.
  let sandboxAvailable = false;
  try {
    const hasRefusalShape = result.projects.some(
      (p) =>
        p.sourceType === "github" &&
        (p.workspaceStatus === "failed" || p.workspaceStatus === "error") &&
        !isHostExecutionPermitted(),
    );
    sandboxAvailable = hasRefusalShape
      ? await isSandboxExecutionAvailable(userId)
      : false;
  } catch {
    sandboxAvailable = false;
  }
  return NextResponse.json({ ...result, sandboxAvailable });
}

/**
 * POST /api/studio-projects
 * Create a new canonical project.
 *
 * Body for managed (LiTT-owned) project:
 *   { sourceType: "blank" | "managed", name: string, templateId: "blank-static" | "nextjs" | "react-vite" }
 *   Managed projects provision their durable workspace at create time.
 *
 * Body for GitHub project:
 *   { sourceType: "github", name: string, slug?: string,
 *     githubInstallationId: number, githubRepositoryId: number,
 *     githubOwner: string, githubRepo: string, githubFullName: string,
 *     githubDefaultBranch?: string, githubBranch?: string }
 */
export async function POST(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const sourceType = body.sourceType;
  const name = typeof body.name === "string" ? body.name.trim() : "";

  // One unique key per user submission, reused only by retries of the
  // SAME submission; enforced unique per user at the database level.
  const idempotencyKey =
    typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : null;
  if (body.idempotencyKey !== undefined && (!idempotencyKey || idempotencyKey.length > 128)) {
    return NextResponse.json(
      { error: "Invalid idempotencyKey" },
      { status: 400 },
    );
  }

  const nameError = validateProjectName(name);
  if (nameError) {
    return NextResponse.json(
      { error: nameError },
      { status: 400 },
    );
  }

  // Entry flows that always ask for the same default project (the
  // Studio Website chip's "New Website") opt in to empty-project
  // reuse: when the user already has a provably untouched blank from
  // a previous entry, return it instead of minting a duplicate.
  // Explicit creates never set this flag and always create.
  const reuseUntouchedBlank = body.reuseUntouchedBlank === true;

  try {
    // "managed" is the domain name for LiTT-owned source; the stored
    // source_type remains "blank" — the domain layer unifies them.
    if (sourceType === "blank" || sourceType === "managed") {
      const templateId = body.templateId as ProjectTemplateId;
      if (!templateId || !PROJECT_TEMPLATES[templateId]) {
        return NextResponse.json(
          { error: `Invalid templateId. Valid: ${Object.keys(PROJECT_TEMPLATES).join(", ")}` },
          { status: 400 },
        );
      }

      // Reuse is checked first, but it can only ever return a
      // provably untouched blank; a keyed submission whose project
      // has been touched falls through to createBlankProject, whose
      // idempotency lookup still returns that submission's own row.
      const reusable = reuseUntouchedBlank
        ? await findReusableEmptyBlankProject(userId, { name, templateId })
        : null;

      const project =
        reusable ??
        (await createBlankProject({
          userId,
          name,
          templateId,
          accessMode: body.accessMode === "shared" ? "shared" : "private",
          // Same-key repeats (retry of this submission — double click,
          // network retry, sequential concurrent POSTs) return the row
          // they already made; enforced by a unique index on
          // (user_id, idempotency_key), never by name or slug.
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }));

      // Provision durable source at create time — a managed project must
      // not wait for Preview auto-start to get its workspace, Git repo
      // and branch. This runs via after() so the response is sent right
      // after the insert commits: awaiting it inline parked the POST for
      // up to the terminal-server prepare budget (180s), past the edge
      // timeout, and clients saw a failed create for a row that already
      // existed. after() keeps the work inside the request lifecycle —
      // the platform drains it instead of a detached fire-and-forget
      // promise. provisionWorkspaceForProject is idempotent (atomic
      // provisioning lock + adoption-first prepare), so a concurrent
      // first-open cannot create a duplicate workspace. A failure leaves
      // workspace_status=failed on the row and first-open retries it —
      // the project itself was still created, so return it truthfully.
      after(() =>
        provisionWorkspaceForProject(project.id, userId).catch(
          (provisionErr) => {
            console.error(
              `[studio-projects] post-create provisioning failed for ${project.id}:`,
              provisionErr instanceof Error ? provisionErr.message : provisionErr,
            );
          },
        ),
      );
      const refreshed = await getProject(project.id, userId);
      return NextResponse.json(
        {
          project: refreshed ?? project,
          ...(reusable ? { reused: true } : {}),
        },
        { status: reusable ? 200 : 201 },
      );
    }

    if (sourceType === "github") {
      const githubInstallationId = Number(body.githubInstallationId);
      const githubRepositoryId = Number(body.githubRepositoryId);
      const githubOwner = body.githubOwner as string;
      const githubRepo = body.githubRepo as string;
      const githubFullName = body.githubFullName as string;

      if (!githubInstallationId || !githubRepositoryId || !githubOwner || !githubRepo || !githubFullName) {
        return NextResponse.json(
          { error: "Missing required GitHub fields" },
          { status: 400 },
        );
      }

      const { data: installation, error: installationError } = await supabaseAdmin
        .from("github_installations")
        .select("installation_id")
        .eq("user_id", userId)
        .eq("installation_id", githubInstallationId)
        .single();
      if (installationError || !installation) {
        return NextResponse.json({ error: "Installation not found" }, { status: 404 });
      }

      let verifiedOwner = githubOwner;
      let verifiedRepo = githubRepo;
      let verifiedFullName = githubFullName;
      let verifiedDefaultBranch = (body.githubDefaultBranch as string) || "main";
      try {
        const octokit = await getInstallationOctokit(githubInstallationId);
        const { data: repository } = await octokit.rest.repos.get({
          owner: githubOwner,
          repo: githubRepo,
        });
        if (repository.id !== githubRepositoryId) {
          return NextResponse.json({ error: "Repository ID mismatch" }, { status: 400 });
        }
        verifiedOwner = repository.owner.login;
        verifiedRepo = repository.name;
        verifiedFullName = repository.full_name;
        verifiedDefaultBranch = repository.default_branch;
      } catch {
        return NextResponse.json(
          { error: "Repository not accessible through this installation" },
          { status: 403 },
        );
      }

      try {
        const project = await createGithubProject({
          userId,
          name,
          slug: (body.slug as string) || verifiedRepo,
          githubInstallationId,
          githubRepositoryId,
          githubOwner: verifiedOwner,
          githubRepo: verifiedRepo,
          githubFullName: verifiedFullName,
          githubDefaultBranch: verifiedDefaultBranch,
          githubBranch: (body.githubBranch as string) || verifiedDefaultBranch,
          accessMode: body.accessMode === "shared" ? "shared" : "private",
        });
        return NextResponse.json({ project }, { status: 201 });
      } catch (createErr) {
        if (createErr instanceof ProjectConflictError) {
          return NextResponse.json(
            {
              error: createErr.message,
              projectId: createErr.existing.id,
              existingProject: createErr.existing,
            },
            { status: 409 },
          );
        }
        throw createErr;
      }
    }

    if (sourceType === "local") {
      // Local Project Bridge: bind a user-owned folder on a paired
      // device. The path is canonicalized and must live inside an
      // operator-authorized root; the device must be paired to THIS
      // user — X-Internal-Service-Key authenticates the service hop,
      // never the user/device relationship.
      const rawPath = typeof body.path === "string" ? body.path : "";
      const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";

      if (!deviceId) {
        return NextResponse.json(
          { error: "deviceId is required — pair a device via POST /api/local-devices first" },
          { status: 400 },
        );
      }

      const device = await getActivePairedDevice(userId, deviceId);
      if (!device) {
        return NextResponse.json(
          { error: "Device is not paired to this account" },
          { status: 403 },
        );
      }

      let localPath: string;
      if (device.transport === "relay") {
        // Cloud Bridge: the path lives on the REMOTE machine — this
        // server can neither realpath it nor know its authorized roots.
        // Shape-check only; the device's own resolveAuthorizedLocalWorkspacePath
        // is the authoritative gate at prepare time.
        const candidate = rawPath.trim();
        const isAbsolute =
          /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\") || candidate.startsWith("/");
        if (!isAbsolute || candidate.includes("..")) {
          return NextResponse.json(
            { error: "Path must be an absolute path without traversal", code: "INVALID_PATH" },
            { status: 400 },
          );
        }
        localPath = candidate;
      } else {
        try {
          localPath = resolveAuthorizedLocalPath(rawPath);
        } catch (pathErr) {
          if (pathErr instanceof LocalPathError) {
            const status =
              pathErr.code === "NO_AUTHORIZED_ROOTS" ? 503 :
              pathErr.code === "OUTSIDE_AUTHORIZED_ROOTS" ? 403 : 400;
            return NextResponse.json(
              { error: pathErr.message, code: pathErr.code },
              { status },
            );
          }
          throw pathErr;
        }
      }

      const project = await createLocalProject({
        userId,
        name,
        localPath,
        localDeviceId: device.id,
        accessMode: body.accessMode === "shared" ? "shared" : "private",
        writeGranted: body.writeAccess === true,
        execGranted: body.execAccess === true,
        aiConsented: body.aiAccess === true,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });

      // Bind the workspace in place on the paired device. The folder
      // is never copied; its own Git repository is preserved. Runs via
      // after() like managed creates so the response isn't parked on
      // the terminal-server prepare budget; failures leave
      // workspace_status=failed for first-open retry.
      after(() =>
        provisionWorkspaceForProject(project.id, userId).catch(
          (provisionErr) => {
            console.error(
              `[studio-projects] local workspace binding failed for ${project.id}:`,
              provisionErr instanceof Error ? provisionErr.message : provisionErr,
            );
          },
        ),
      );
      const refreshed = await getProject(project.id, userId);
      return NextResponse.json(
        { project: refreshed ?? project },
        { status: 201 },
      );
    }

    return NextResponse.json(
      { error: `sourceType must be "blank", "managed", "github" or "local"` },
      { status: 400 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
