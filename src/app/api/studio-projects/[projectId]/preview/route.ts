import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getProject, updateProjectRuntime } from "@/lib/projects/project-repository";
import { ensureWorkspaceAlive, provisionWorkspaceForProject, reprepareWorkspace } from "@/lib/studio/workspace-recovery";
import { SecretBroker } from "@/lib/terminal-v1/secret-broker";
import { extractClerkEnvFromSecrets } from "@/lib/preview-clerk-env";
import { createTerminalToken } from "@/lib/terminal-auth";
import { requireTerminalBaseUrl } from "@/lib/terminal-config";
import {
  startPreviewInternal,
  restartPreviewInternal,
  getPreviewStatusInternal,
  stopPreviewInternal,
  buildPreviewProxyUrl,
  isSandboxExecutionAvailable,
} from "@/lib/terminal-internal-client";
import { collectPreviewAssetManifest } from "@/lib/projects/preview-asset-manifest";
import { createPreviewToken } from "@/lib/projects/preview-token";
import { extractEmbeddedErrorCode, HOST_EXECUTION_DISABLED_CODE, isHostExecutionPermitted } from "@/lib/host-execution-guard";
import { studioLog } from "@/lib/studio/logger";
import { readGitHubProjectText } from "@/lib/projects/github-file-fallback";
import {
  isWwwStaticWorkspaceId,
  readWwwStaticText,
} from "@/lib/studio/www-static-workspace";
import type { CanonicalProject } from "@/lib/projects/types";
import {
  PREVIEW_SERVICE_SLEEPING_CODE,
  PREVIEW_SERVICE_SLEEPING_MESSAGE,
  isSleptServiceError,
  isSleptServiceResponse,
  isSleptServiceText,
} from "@/lib/studio/slept-service-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Same signal /workspace-state uses to detect seed content. Duplicated here
// to avoid pulling the terminal-server module into an API route.
const WELCOME_SCREEN_MARKER = "LITT-WELCOME-SCREEN";


/**
 * Static actual-file fallback for a GitHub-backed project. Used only
 * when the terminal/preview service is asleep or unreachable (or a
 * static GitHub project has no workspace yet): if the bound repository
 * really contains index.html, mint the same manifest-scoped preview
 * token the workspace path mints and serve that document/assets through
 * the static preview route. No index.html means no fake preview.
 */
async function githubStaticPreviewResponse(
  project: CanonicalProject,
  userId: string,
  projectId: string,
): Promise<NextResponse | null> {
  const entryHtml = await Promise.resolve(readGitHubProjectText(project, userId, "index.html")).catch(() => null);
  if (typeof entryHtml !== "string") return null;
  if (entryHtml.includes(WELCOME_SCREEN_MARKER)) {
    return NextResponse.json({
      runtimeStatus: "not_started",
      previewUrl: null,
      runtimeError: null,
      starterContent: true,
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }

  const manifest = await collectPreviewAssetManifest(
    "index.html",
    entryHtml,
    async (path) => Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null),
  );
  if (!manifest.complete) {
    return NextResponse.json({
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: "Preview asset manifest could not be verified",
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }

  const token = createPreviewToken(userId, {
    projectId,
    workspaceId: project.workspaceId ?? "github-fallback",
    assets: manifest.assets,
  });
  return NextResponse.json({
    runtimeStatus: "ready",
    previewUrl: `/api/preview/${encodeURIComponent(projectId)}/t/${token.token}/index.html`,
    previewToken: token.token,
    previewTokenExpiresAt: token.expiresAt,
    runtimeError: null,
    runtimeErrorCode: null,
    framework: "static",
    developmentCommand: null,
    packageManager: null,
    source: "github-fallback",
    logs: [],
  });
}

/**
 * Static preview for a www-hosted static workspace (Option B): the
 * project's files live in the www file store, so the entry document
 * and its asset manifest are read from there and the same
 * manifest-scoped preview token is minted — no terminal call at all.
 * Mirrors githubStaticPreviewResponse, with the project's real www
 * workspace id bound into the token.
 */
async function wwwStaticPreviewResponse(
  project: CanonicalProject,
  projectId: string,
): Promise<NextResponse> {
  const entryHtml = await readWwwStaticText(projectId, "index.html");
  if (typeof entryHtml !== "string") {
    return NextResponse.json({
      runtimeStatus: "not_started",
      previewUrl: null,
      runtimeError: null,
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }
  if (entryHtml.includes(WELCOME_SCREEN_MARKER)) {
    return NextResponse.json({
      runtimeStatus: "not_started",
      previewUrl: null,
      runtimeError: null,
      starterContent: true,
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }

  const manifest = await collectPreviewAssetManifest(
    "index.html",
    entryHtml,
    async (path) => readWwwStaticText(projectId, path),
  );
  if (!manifest.complete) {
    return NextResponse.json({
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: "Preview asset manifest could not be verified",
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }

  const token = createPreviewToken(project.userId, {
    projectId,
    workspaceId: project.workspaceId!,
    assets: manifest.assets,
  });
  return NextResponse.json({
    runtimeStatus: "ready",
    previewUrl: `/api/preview/${encodeURIComponent(projectId)}/t/${token.token}/index.html`,
    previewToken: token.token,
    previewTokenExpiresAt: token.expiresAt,
    runtimeError: null,
    runtimeErrorCode: null,
    framework: "static",
    developmentCommand: null,
    packageManager: null,
    source: "www-static",
    logs: [],
  });
}

async function sleptPreviewResponse(
  project: CanonicalProject,
  userId: string,
  projectId: string,
  httpStatus = 200,
): Promise<NextResponse> {
  const fallback = await githubStaticPreviewResponse(project, userId, projectId);
  if (fallback) return fallback;
  return NextResponse.json(
    {
      error: PREVIEW_SERVICE_SLEEPING_MESSAGE,
      runtimeStatus: "unreachable",
      previewUrl: null,
      runtimeError: PREVIEW_SERVICE_SLEEPING_MESSAGE,
      runtimeErrorCode: PREVIEW_SERVICE_SLEEPING_CODE,
      framework: project.framework,
      developmentCommand: project.developmentCommand,
      packageManager: project.packageManager,
      logs: [],
    },
    { status: httpStatus },
  );
}

function plainPreviewError(error: unknown, fallback: string): string {
  if (isSleptServiceError(error)) return PREVIEW_SERVICE_SLEEPING_MESSAGE;
  const raw = error instanceof Error ? error.message : String(error || fallback);
  if (isSleptServiceText(raw)) return PREVIEW_SERVICE_SLEEPING_MESSAGE;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.includes('{"')) {
    return "Preview service returned an unexpected error. Your files are safe. Tap Retry to check again.";
  }
  return raw || fallback;
}

/**
 * GET /api/studio-projects/[projectId]/preview
 * Return the current preview status. Does NOT trust DB alone —
 * asks the Railway terminal server for live runtime status.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(_request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;
  const project = await getProject(projectId, userId);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  // Wave-4 truth threading: when workspace preparation failed, recover the
  // machine code embedded in the stored error (e.g. the terminal-server's
  // fail-closed HOST_EXECUTION_DISABLED) so the preview pane can render
  // the honest state instead of a generic failure. Null for every other
  // project state.
  //
  // Deterministic fallback (follow-up to #901): settled failure messages
  // can carry no embedded code at all ("Provisioning timed out" from the
  // stale-provisioning settle) — yet a repo-backed project whose prepare
  // settled failed on a deployment where host execution is not permitted
  // can never be prepared there, so the refusal is derivable from the
  // source kind + settled status + the deployment's own execution
  // policy, without parsing free text. Managed projects are excluded: a
  // restart can genuinely succeed for them. (Same derivation the
  // workspace-state route performs for its channel.)
  // Phase 2: the deterministic derivation below holds only while the
  // sandbox is NOT available for this user — when the terminal reports
  // sandboxed execution available, a settled failure is retryable, not
  // a permanent refusal. The probe runs only for the exact derivation
  // shape (settled failure, no embedded code, repo-backed, host guard
  // refusing) and fails closed.
  const sandboxAvailable =
    (project.workspaceStatus === "failed" || project.workspaceStatus === "error") &&
    project.sourceType === "github" &&
    !isHostExecutionPermitted() &&
    !extractEmbeddedErrorCode(project.workspaceError)
      ? await isSandboxExecutionAvailable(userId)
      : false;

  const workspaceFailureCode =
    project.workspaceStatus === "failed" || project.workspaceStatus === "error"
      ? extractEmbeddedErrorCode(project.workspaceError) ??
        (project.sourceType === "github" && !isHostExecutionPermitted() && !sandboxAvailable
          ? HOST_EXECUTION_DISABLED_CODE
          : null)
      : null;

  if (!project.workspaceId) {
    if (project.framework === "static") {
      const fallback = await githubStaticPreviewResponse(project, userId, projectId);
      if (fallback) return fallback;
    }
    // No workspace was ever provisioned for this project. This is the
    // "not_started" state — distinct from "stopped" (workspace exists but
    // dev server isn't running) and "unreachable" (runtime check failed).
    return NextResponse.json({
      runtimeStatus: "not_started",
      previewUrl: null,
      runtimeError: null,
      runtimeErrorCode: workspaceFailureCode,
      framework: project.framework,
      developmentCommand: project.developmentCommand,
      packageManager: project.packageManager,
      logs: [],
    });
  }

  // Static projects: return ready status with static preview URL.
  // No dev-server health check needed — files are served directly.
  // Verify index.html exists AND carries real content: a workspace whose
  // only entry file is still the seeded welcome screen reports not_started
  // (never "ready" — the preview must not imply generated content exists).
  if (project.framework === "static") {
    // www-hosted static workspace: files live in the www store, so
    // the whole status answer comes from there — the terminal is
    // never consulted and may be asleep.
    if (isWwwStaticWorkspaceId(project.workspaceId)) {
      return wwwStaticPreviewResponse(project, projectId);
    }
    let terminalBase: string;
    let terminalToken: string;
    let entryHtml: string | null = null;
    try {
      terminalBase = requireTerminalBaseUrl();
      const { token } = createTerminalToken(userId, {
        workspaceId: project.workspaceId,
        projectId,
      });
      terminalToken = token;
      const checkResp = await fetch(`${terminalBase}/ws-files/read`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "X-Workspace-Id": project.workspaceId,
        },
        body: JSON.stringify({ path: "index.html", encoding: "utf-8" }),
        // 15s, matching the preview serving route's /ws-files/read budget
        // (src/app/api/preview/[projectId]/[[...path]]/route.ts).
        signal: AbortSignal.timeout(15000),
      });
      if (!checkResp.ok) {
        const checkText = await checkResp.clone().text().catch(() => "");
        if (isSleptServiceResponse(checkResp.status, checkText)) {
          return sleptPreviewResponse(project, userId, projectId);
        }
        if (checkResp.status === 404) {
          // The terminal authoritatively reports index.html missing —
          // the workspace is empty and the preview was never started.
          return NextResponse.json({
            runtimeStatus: "not_started",
            previewUrl: null,
            runtimeError: null,
            framework: "static",
            developmentCommand: null,
            packageManager: null,
            logs: [],
          });
        }
        // Any other error (5xx, auth, …) means the runtime CHECK failed —
        // it says nothing about whether the preview was started. Actual
        // repository files can still serve a static preview; otherwise
        // report "unreachable", mirroring the dev-server branch below,
        // so clients retry instead of concluding the preview doesn't exist.
        const fallback = await githubStaticPreviewResponse(project, userId, projectId);
        if (fallback) return fallback;
        return NextResponse.json({
          runtimeStatus: "unreachable",
          previewUrl: null,
          runtimeError: `Terminal file read failed (HTTP ${checkResp.status})`,
          runtimeErrorCode: workspaceFailureCode,
          framework: "static",
          developmentCommand: null,
          packageManager: null,
          logs: [],
        });
      }
      const entry = (await checkResp.json().catch(() => null)) as { content?: unknown } | null;
      if (typeof entry?.content === "string") {
        entryHtml = entry.content;
        if (entry.content.includes(WELCOME_SCREEN_MARKER)) {
          return NextResponse.json({
            runtimeStatus: "not_started",
            previewUrl: null,
            runtimeError: null,
            starterContent: true,
            framework: "static",
            developmentCommand: null,
            packageManager: null,
            logs: [],
          });
        }
      }
    } catch (err) {
      if (isSleptServiceError(err)) {
        return sleptPreviewResponse(project, userId, projectId);
      }
      const fallback = await githubStaticPreviewResponse(project, userId, projectId);
      if (fallback) return fallback;
      // The terminal is unreachable or too slow (fetch threw or timed
      // out), or it isn't configured at all. That is a failed runtime
      // CHECK, not evidence the preview was never started — report
      // "unreachable", mirroring the dev-server branch below.
      return NextResponse.json({
        runtimeStatus: "unreachable",
        previewUrl: null,
        runtimeError: plainPreviewError(err, "Preview runtime unreachable"),
        runtimeErrorCode: workspaceFailureCode,
        framework: "static",
        developmentCommand: null,
        packageManager: null,
        logs: [],
      });
    }

    // The capability token must authorize the REAL document's asset
    // closure — scripts, linked pages, and every renderable subresource
    // (images, fonts, media, css url() targets) the opaque-origin iframe
    // will request without a session cookie. Minting from a stub document
    // would sign an empty manifest and 403 every asset.
    const readWorkspaceText = async (path: string): Promise<string | null> => {
      try {
        const asset = await fetch(`${terminalBase}/ws-files/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${terminalToken}`, "X-Workspace-Id": project.workspaceId! },
          body: JSON.stringify({ path, encoding: "utf-8" }),
          signal: AbortSignal.timeout(15000),
        });
        if (!asset.ok) {
          const text = await asset.text().catch(() => "");
          if (isSleptServiceResponse(asset.status, text)) {
            return Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null);
          }
          return null;
        }
        const payload = (await asset.json().catch(() => null)) as { content?: unknown } | null;
        return typeof payload?.content === "string" ? payload.content : null;
      } catch {
        return Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null);
      }
    };
    const manifest = entryHtml !== null
      ? await collectPreviewAssetManifest("index.html", entryHtml, readWorkspaceText)
      : { assets: ["index.html"], complete: true };
    // Fail closed like the serving route: an unverifiable closure means the
    // signed token would 403 assets the page needs — report failed rather
    // than "ready" over a preview that cannot render.
    if (!manifest.complete) {
      return NextResponse.json({
        runtimeStatus: "failed",
        previewUrl: null,
        runtimeError: "Preview asset manifest could not be verified",
        framework: "static",
        developmentCommand: null,
        packageManager: null,
        logs: [],
      });
    }
    const token = createPreviewToken(userId, {
      projectId,
      workspaceId: project.workspaceId,
      assets: manifest.assets,
    });
    return NextResponse.json({
      runtimeStatus: "ready",
      previewUrl: `/api/preview/${encodeURIComponent(projectId)}/t/${token.token}/index.html`,
      previewToken: token.token,
      previewTokenExpiresAt: token.expiresAt,
      runtimeError: null,
      framework: "static",
      developmentCommand: null,
      packageManager: null,
      logs: [],
    });
  }

  try {
    const runtimeStatus = await getPreviewStatusInternal(project.workspaceId, userId);

    if (!runtimeStatus) {
      // Workspace exists in DB but the terminal server returned no status.
      // This is "stopped" — the dev server isn't running, not an error.
      return NextResponse.json({
        runtimeStatus: "stopped",
        previewUrl: null,
        runtimeError: null,
        runtimeErrorCode: workspaceFailureCode,
        framework: project.framework,
        developmentCommand: project.developmentCommand,
        packageManager: project.packageManager,
        logs: [],
      });
    }

    if (
      runtimeStatus.errorCode === PREVIEW_SERVICE_SLEEPING_CODE ||
      isSleptServiceText(runtimeStatus.error)
    ) {
      return sleptPreviewResponse(project, userId, projectId);
    }

    const dbSaidReady = project.runtimeStatus === "ready";
    const actuallyReady = runtimeStatus.status === "ready";
    if (dbSaidReady && !actuallyReady) {
      await updateProjectRuntime(projectId, userId, {
        runtimeStatus: runtimeStatus.status,
        previewUrl: null,
        runtimeError: runtimeStatus.error,
      });
    }

    const previewUrl = actuallyReady
      ? buildPreviewProxyUrl(project.workspaceId, { userId, projectId })
      : null;

    return NextResponse.json({
      runtimeStatus: runtimeStatus.status,
      previewUrl,
      runtimeError: runtimeStatus.error,
      runtimeErrorCode: runtimeStatus.errorCode ?? workspaceFailureCode,
      framework: runtimeStatus.framework ?? project.framework,
      developmentCommand: runtimeStatus.command ?? project.developmentCommand,
      packageManager: project.packageManager,
      serveMode: runtimeStatus.serveMode ?? null,
      logs: runtimeStatus.logs,
    });
  } catch (err) {
    if (isSleptServiceError(err)) {
      return sleptPreviewResponse(project, userId, projectId);
    }
    // The runtime status check itself threw — the terminal server is
    // unreachable or returned an unexpected error. This is "unreachable",
    // NOT "stopped" (which means the dev server simply isn't running).
    return NextResponse.json({
      runtimeStatus: "unreachable",
      previewUrl: null,
      runtimeError: plainPreviewError(err, "Preview runtime unreachable"),
      runtimeErrorCode: workspaceFailureCode,
      framework: project.framework,
      developmentCommand: project.developmentCommand,
      packageManager: project.packageManager,
      logs: [],
    });
  }
}

/**
 * POST /api/studio-projects/[projectId]/preview
 * Start the preview dev server on the Railway terminal server.
 * Does NOT mark "ready" until the dev server passes an HTTP health probe.
 *
 * Round 13: a body of { restart: true } — sent by the panel's
 * failed-state Restart — takes the terminal's FORCE restart path
 * (stop + fresh start, bypassing the reuse-a-healthy/in-flight
 * runtime gate) instead of a plain start. A plain start can silently
 * adopt a wedged in-flight runtime, which made an explicit user
 * Restart a no-op against the exact failure it was meant to clear.
 * A missing/unparseable body is a plain start, exactly as before.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const forceRestart =
    (await request
      .json()
      .then((body) => (body as { restart?: unknown } | null)?.restart === true)
      .catch(() => false)) === true;

  const { projectId } = await params;
  const project = await getProject(projectId, userId);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  // Static projects don't use a dev server. Reject startup attempts at the
  // API boundary (UI checks alone aren't a security boundary).
  if (project.framework === "static") {
    return NextResponse.json(
      { error: "Static projects use the static preview endpoint (/api/preview/[projectId]) and do not require a dev server." },
      { status: 400 }
    );
  }

  // Auto-provision the workspace if it was never prepared. This is the fix
  // for the "Prepare preview" → 409 "Workspace not provisioned" loop: the
  // preview start endpoint now provisions the workspace itself so the user
  // never has to know what a "workspace" or "repository binding" is.
  // GitHub-backed projects always go through provisionWorkspaceForProject so
  // the workspace is re-synced to the latest repo state on every preview
  // start (otherwise the preview serves the stale clone from provisioning).
  let workspaceId = project.workspaceId;
  try {
    if (!workspaceId || !project.workspaceRoot || project.sourceType === "github") {
      workspaceId = await provisionWorkspaceForProject(projectId, userId);
    } else {
      const recovered = await ensureWorkspaceAlive(projectId, userId, workspaceId);
      workspaceId = recovered.workspaceId;
    }
  } catch (err) {
    if (isSleptServiceError(err)) {
      // Asleep is availability, not a failed build/preview. Do not
      // persist a permanent-looking failure for a service Larry chose
      // to sleep; serve actual static files when they exist.
      return sleptPreviewResponse(project, userId, projectId, 503);
    }
    const message = err instanceof Error ? err.message : "Workspace provisioning failed";
    await updateProjectRuntime(projectId, userId, {
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: message,
    });
    const runtimeErrorCode = (err as { code?: string }).code ?? extractEmbeddedErrorCode(message);
    return NextResponse.json({
      error: message,
      runtimeStatus: "failed",
      runtimeError: message,
      runtimeErrorCode,
      // A designed host-execution refusal is a 503, not a 500: the
      // status must match the code the body already carries, or
      // clients and monitoring read a known refusal as breakage.
    }, { status: runtimeErrorCode === HOST_EXECUTION_DISABLED_CODE ? 503 : 500 });
  }

  await updateProjectRuntime(projectId, userId, {
    runtimeStatus: "starting",
    previewUrl: null,
    runtimeError: null,
  });

  try {
    // Resolve the project's configured Clerk keys from its secret store
    // so the preview runtime gets the PROJECT's keys — not the terminal
    // server's container env (which is deliberately isolated since #444).
    // Fail-soft: if the store is unreachable, the preview's own Clerk
    // validation surfaces a structured configuration error.
    let projectEnv: Record<string, string> = {};
    try {
      const broker = new SecretBroker();
      const secrets = await broker.resolveForSandbox(userId, projectId);
      projectEnv = extractClerkEnvFromSecrets(secrets);
    } catch {
      projectEnv = {};
    }

    const startOnce = (id: string) =>
      startPreviewInternal(id, userId, {
        framework: project.framework ?? undefined,
        command: project.developmentCommand ?? undefined,
        packageManager: project.packageManager ?? undefined,
        projectEnv,
      });

    let result;
    if (forceRestart) {
      // Explicit user Restart on a failed preview: the terminal's
      // force path tears the runtime down and starts fresh. If there
      // is no live runtime to restart (e.g. the terminal restarted
      // and lost it), fall through to a plain start — the user's
      // intent is a working preview, not a specific mechanism.
      // Round 14: the fallback is LOGGED, never silent. In the
      // 2026-11-17 proof a "Restart" silently became a plain start
      // whose reuse gate handed back the same runtime with the same
      // dead preview address — indistinguishable from a real restart
      // in every surface. The fallback is still the right recovery;
      // it just has to be visible.
      try {
        result = await restartPreviewInternal(workspaceId, userId, { projectEnv });
      } catch (restartErr) {
        if (isSleptServiceError(restartErr)) throw restartErr;
        studioLog("preview:force_restart_fallback_to_start", {
          projectId,
          userId,
          errorClass: restartErr instanceof Error ? restartErr.message : "unknown",
        });
        result = undefined;
      }
    }
    try {
      result ??= await startOnce(workspaceId);
    } catch (startErr) {
      // Workspace-level 404: the terminal server's registry does not
      // hold the workspace the provisioning step just returned — the
      // registry is in-memory (persisted to one JSON file), so a
      // terminal restart whose boot load missed the persist file loses
      // descriptors the DB still calls ready, and the mirror branch
      // above can return the stale ID after a failed heal. The files
      // route already heals exactly this miss and retries; preview
      // start historically passed the 404 straight to the user
      // ("Preview start failed (404): Workspace not found", round 5,
      // 2026-11-15). Heal once and retry once with the recovered ID.
      const isWorkspaceNotFound =
        startErr instanceof Error &&
        startErr.message.startsWith("Preview start failed (404)") &&
        startErr.message.includes("Workspace not found");
      if (!isWorkspaceNotFound) throw startErr;
      const recovered = await ensureWorkspaceAlive(projectId, userId, workspaceId);
      workspaceId = recovered.healFailed
        ? await reprepareWorkspace(projectId, userId)
        : recovered.workspaceId;
      result = await startOnce(workspaceId);
    }

    const previewUrl = result.status === "ready"
      ? buildPreviewProxyUrl(workspaceId, { userId, projectId })
      : null;

    await updateProjectRuntime(projectId, userId, {
      runtimeStatus: result.status,
      previewUrl,
      runtimeError: null,
    });

    return NextResponse.json({
      runtimeStatus: result.status,
      previewUrl,
      framework: result.framework,
      developmentCommand: result.command,
      port: result.port,
    });
  } catch (err) {
    if (isSleptServiceError(err)) {
      return sleptPreviewResponse(project, userId, projectId, 503);
    }
    const message = err instanceof Error ? err.message : "Preview start failed";
    const errorCode = (err as { code?: string }).code ?? extractEmbeddedErrorCode(message);
    await updateProjectRuntime(projectId, userId, {
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: message,
    });

    return NextResponse.json({
      error: message,
      runtimeStatus: "failed",
      runtimeError: message,
      runtimeErrorCode: errorCode,
      // Same mapping as the provisioning branch above: the designed
      // host-execution refusal is a 503; other failures stay 500.
    }, { status: errorCode === HOST_EXECUTION_DISABLED_CODE ? 503 : 500 });
  }
}

/**
 * DELETE /api/studio-projects/[projectId]/preview
 * Stop the preview dev server.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(_request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;
  const project = await getProject(projectId, userId);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  if (!project.workspaceId) {
    return NextResponse.json({ runtimeStatus: "stopped" });
  }

  try {
    await stopPreviewInternal(project.workspaceId, userId);
  } catch {
    // Best effort
  }

  await updateProjectRuntime(projectId, userId, {
    runtimeStatus: "stopped",
    previewUrl: null,
    runtimeError: null,
  });

  return NextResponse.json({ runtimeStatus: "stopped" });
}
