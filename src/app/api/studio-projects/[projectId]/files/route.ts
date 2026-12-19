import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { auth } from "@/lib/auth";
import { verifyProjectWorkspace, getProject } from "@/lib/projects/project-repository";
import { createTerminalToken } from "@/lib/terminal-auth";
import { logFileOperation } from "@/lib/file-audit";
import { ensureWorkspaceAlive, normalizeFileError, reprepareWorkspace } from "@/lib/studio/workspace-recovery";
import { requireTerminalBaseUrl, terminalNotConfiguredResponse } from "@/lib/terminal-config";
import {
  listGitHubProjectFiles,
  readGitHubProjectFile,
} from "@/lib/projects/github-file-fallback";
import {
  FILE_SERVICE_SLEEPING_MESSAGE,
  isSleptServiceError,
  isSleptServiceResponse,
} from "@/lib/studio/slept-service-error";
import {
  WwwStaticFileError,
  deleteWwwStaticPath,
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  listWwwStaticFiles,
  mkdirWwwStaticPath,
  readWwwStaticFile,
  renameWwwStaticPath,
  writeWwwStaticFile,
} from "@/lib/studio/www-static-workspace";
import { filterSecretEntries, isSecretFilePath } from "@/lib/studio/secret-files";
import type { CanonicalProject } from "@/lib/projects/types";

/**
 * Project-bound file operations.
 * Every request requires userId + projectId + workspaceId verification.
 * The browser calls Next.js; Next.js verifies ownership and forwards
 * to the terminal-server's workspace-scoped endpoints.
 *
 * GET  /api/studio-projects/[projectId]/files?path=...
 * POST /api/studio-projects/[projectId]/files  { action: "read"|"write"|"delete"|"mkdir"|"rename", path, newPath?, content? }
 */

const TERMINAL_BASE = () => requireTerminalBaseUrl();

/**
 * True when the terminal-server 404 means the WORKSPACE itself is gone —
 * only that justifies re-provisioning. A file-level miss ("File not found",
 * "Path not found") is a routine not-found and must pass through untouched.
 */
async function isWorkspaceMissingResponse(resp: Response): Promise<boolean> {
  const body = (await resp
    .clone()
    .json()
    .catch(() => null)) as { error?: string } | null;
  return body?.error === "Workspace not found";
}

/**
 * Bounded upstream call: one attempt + one retry, only for transport-level
 * failures (socket reset / terminal hang). Timeout-bounded so a hung terminal
 * connection cannot stack unbounded in-flight requests on the dev/prod
 * server — the demonstrated source of cascading 500s under polling.
 * HTTP error statuses are NOT retried: they are meaningful responses.
 * The Authorization header is never deserialized into error text or logs.
 */
const UPSTREAM_TIMEOUT_MS = 30_000;
async function upstreamTerminalFetch(url: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    } catch (err) {
      lastErr = err;
      if (attempt === 1) await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw lastErr;
}

/** Sanitize an upstream/transport error for client + audit trail (no tokens). */
function sanitizedUpstreamError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/bearer\s+[A-Za-z0-9._-]+/gi, "bearer [redacted]");
}

/**
 * Transport-level failure response with correlation ID + sanitized trace.
 * Logs { correlationId, op, workspaceId, upstream URL, status "transport-failed",
 * sanitized error } — never the Authorization header or token.
 */
function terminalUnavailableResponse(
  correlationId: string,
  op: string,
  workspaceId: string,
  upstreamUrl: string,
  upstreamErr: unknown,
): NextResponse {
  console.error(
    JSON.stringify({
      correlationId,
      op,
      workspaceId,
      upstream: upstreamUrl,
      upstreamStatus: "transport-failed",
      error: sanitizedUpstreamError(upstreamErr),
    }),
  );
  return NextResponse.json(
    {
      error: "File service is temporarily unavailable (terminal connection failed)",
      code: "TERMINAL_UNAVAILABLE",
      correlationId,
    },
    { status: 503, headers: { "x-correlation-id": correlationId } },
  );
}


/**
 * Actual-file fallback for GitHub-backed projects when the terminal
 * service is asleep/unreachable. Read-only by construction: listing and
 * reading come from the bound repository; mutations still require the
 * workspace service and return a plain sleeping state instead.
 */
async function githubListFallback(projectId: string, userId: string, path: string) {
  const project = await getProject(projectId, userId).catch(() => null);
  if (!project) return null;
  // Secret-pattern files (.env and friends) never appear in a Files
  // listing, whatever the source — see lib/studio/secret-files.ts.
  return Promise.resolve(listGitHubProjectFiles(project, userId, path))
    .then((listing) => filterSecretEntries(listing))
    .catch(() => null);
}

async function githubReadFallback(
  projectId: string,
  userId: string,
  path: string,
  encoding?: string,
) {
  const project = await getProject(projectId, userId).catch(() => null);
  if (!project) return null;
  return Promise.resolve(
    readGitHubProjectFile(
      project,
      userId,
      path,
      encoding === "base64" ? "base64" : "utf-8",
    ),
  ).catch(() => null);
}

/**
 * www-hosted static workspace branch (Option B): a static-template
 * managed project with no terminal workspace is served entirely from
 * the www file store — listing, reading, and writing never touch the
 * terminal service, so they work while it sleeps. Returns the project
 * when it belongs on this path, null when the terminal path applies
 * (framework/GitHub projects, and projects already holding a terminal
 * workspace, whose files live on the terminal volume).
 */
async function wwwStaticProject(
  projectId: string,
  userId: string,
): Promise<CanonicalProject | null> {
  let project: CanonicalProject | null = null;
  try {
    project = await getProject(projectId, userId);
  } catch {
    project = null;
  }
  if (!project || !isWwwStaticProject(project)) return null;
  if (project.workspaceId && !isWwwStaticWorkspaceId(project.workspaceId)) {
    return null;
  }
  return project;
}

/** Provision the www workspace on first use (idempotent, terminal-free). */
async function ensureWwwStaticProvisioned(
  project: CanonicalProject,
  userId: string,
): Promise<void> {
  if (
    isWwwStaticWorkspaceId(project.workspaceId) &&
    project.workspaceStatus === "ready"
  ) {
    return;
  }
  await reprepareWorkspace(project.id, userId);
}

function wwwStaticErrorResponse(err: unknown, correlationId: string): NextResponse {
  if (err instanceof WwwStaticFileError) {
    return NextResponse.json(
      {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.currentSha256 ? { currentSha256: err.currentSha256 } : {}),
        correlationId,
      },
      { status: err.status, headers: { "x-correlation-id": correlationId } },
    );
  }
  const message = err instanceof Error ? err.message : "File operation failed";
  console.error(JSON.stringify({ correlationId, op: "files.www-static", error: message }));
  return NextResponse.json(
    { error: message, correlationId },
    { status: 500, headers: { "x-correlation-id": correlationId } },
  );
}

function sleepingFileResponse(correlationId: string): NextResponse {
  return NextResponse.json(
    {
      error: FILE_SERVICE_SLEEPING_MESSAGE,
      code: "TERMINAL_UNAVAILABLE",
      correlationId,
    },
    { status: 503, headers: { "x-correlation-id": correlationId } },
  );
}

async function isSleptTerminalResponse(resp: Response): Promise<boolean> {
  if (resp.status !== 404) return false;
  const text = await resp.clone().text().catch(() => "");
  return isSleptServiceResponse(resp.status, text);
}

function plainFileError(error: unknown, fallback: string): string {
  if (isSleptServiceError(error)) return FILE_SERVICE_SLEEPING_MESSAGE;
  const raw = error instanceof Error ? error.message : String(error || fallback);
  const normalized = normalizeFileError(raw);
  const trimmed = normalized.trim();
  if (trimmed.startsWith("{") || trimmed.includes('{"')) {
    return "File service returned an unexpected error. Your project files are safe. Tap Retry to check again.";
  }
  return normalized || fallback;
}

/**
 * GET /api/studio-projects/[projectId]/files?path=...
 * List directory contents in the project workspace.
 * Auto-recovers if the terminal server lost the workspace.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const correlationId = randomUUID();
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;
  const path = request.nextUrl.searchParams.get("path") || ".";

  // www-hosted static workspace: serve the listing from the www file
  // store. This runs before the terminal-config check on purpose —
  // these projects do not need the terminal service at all.
  const wwwProject = await wwwStaticProject(projectId, userId);
  if (wwwProject) {
    try {
      await ensureWwwStaticProvisioned(wwwProject, userId);
      const listing = filterSecretEntries(await listWwwStaticFiles(projectId, path));
      return NextResponse.json(listing, {
        headers: { "x-correlation-id": correlationId },
      });
    } catch (err) {
      return wwwStaticErrorResponse(err, correlationId);
    }
  }

  const terminalUnavailable = terminalNotConfiguredResponse();
  if (terminalUnavailable) {
    const listing = await githubListFallback(projectId, userId, path);
    if (listing) {
      return NextResponse.json(listing, {
        headers: { "x-correlation-id": correlationId },
      });
    }
    return sleepingFileResponse(correlationId);
  }

  try {
    let verified;
    // The last recovery this request performed, when any. Surfaced on
    // the listing response (see below) so clients can tell a healed
    // workspace — and a healed-but-EMPTY one — from a normal listing.
    let lastRecovery: Awaited<ReturnType<typeof ensureWorkspaceAlive>> | null = null;
    try {
      verified = await verifyProjectWorkspace(projectId, userId);
    } catch (verifyErr) {
      const code = (verifyErr as { code?: string }).code;
      if (code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY") {
        // Auto-recovery: if the workspace was never provisioned (no
        // workspaceId), provision it now. If it was provisioned but
        // lost on the terminal server, re-prepare it.
        try {
          const project = await getProject(projectId, userId);
          if (project?.workspaceId) {
            // Workspace was provisioned but may be stale — verify and recover
            lastRecovery = await ensureWorkspaceAlive(projectId, userId, project.workspaceId);
            verified = await verifyProjectWorkspace(projectId, userId);
          } else {
            // Workspace was never provisioned — provision it now.
            // This is the fix for the repeated /files?path=. 500s:
            // instead of returning 500, we auto-provision and retry.
            await reprepareWorkspace(projectId, userId);
            verified = await verifyProjectWorkspace(projectId, userId);
          }
        } catch (recoveryErr) {
          if (isSleptServiceError(recoveryErr)) {
            const listing = await githubListFallback(projectId, userId, path);
            if (listing) {
              return NextResponse.json(listing, {
                headers: { "x-correlation-id": correlationId },
              });
            }
            return sleepingFileResponse(correlationId);
          }
          throw verifyErr;
        }
      } else {
        throw verifyErr;
      }
    }

    const { workspaceId } = verified;
    const { token } = createTerminalToken(userId);
    const upstreamPath = `/ws-files?path=${encodeURIComponent(path)}`;
    const upstreamUrl = new URL(upstreamPath, TERMINAL_BASE()).href;

    let resp: Response;
    try {
      resp = await upstreamTerminalFetch(upstreamUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Workspace-Id": workspaceId,
        },
      });
    } catch (upstreamErr) {
      const listing = await githubListFallback(projectId, userId, path);
      if (listing) {
        return NextResponse.json(listing, {
          headers: { "x-correlation-id": correlationId },
        });
      }
      if (isSleptServiceError(upstreamErr)) return sleepingFileResponse(correlationId);
      return terminalUnavailableResponse(correlationId, "files.list", workspaceId, upstreamUrl, upstreamErr);
    }

    if (await isSleptTerminalResponse(resp)) {
      const listing = await githubListFallback(projectId, userId, path);
      if (listing) {
        return NextResponse.json(listing, {
          headers: { "x-correlation-id": correlationId },
        });
      }
      return sleepingFileResponse(correlationId);
    }

    // Stale workspace recovery: if the terminal server says the workspace
    // doesn't exist (even though DB says ready), re-provision and retry once.
    // A file-level 404 is not a workspace failure — skip recovery for it.
    if (resp.status === 404 && (await isWorkspaceMissingResponse(resp))) {
      try {
        const recovered = await ensureWorkspaceAlive(projectId, userId, workspaceId);
        lastRecovery = recovered;
        if (recovered.reprepared) {
          const newToken = createTerminalToken(userId);
          resp = await upstreamTerminalFetch(upstreamUrl, {
            headers: {
              Authorization: `Bearer ${newToken.token}`,
              "X-Workspace-Id": recovered.workspaceId,
            },
          });
        } else if (recovered.healFailed) {
          // The bounded heal ran but did not restore a live workspace
          // (ensureWorkspaceAlive reports that truthfully now — the
          // mirror heal failed and merely served the existing, dead
          // ID). Escalate ONCE to a full prepare instead of passing
          // the terminal's 404 through to the user.
          const escalatedId = await reprepareWorkspace(projectId, userId);
          lastRecovery = { workspaceId: escalatedId, reprepared: true };
          const newToken = createTerminalToken(userId);
          resp = await upstreamTerminalFetch(upstreamUrl, {
            headers: {
              Authorization: `Bearer ${newToken.token}`,
              "X-Workspace-Id": escalatedId,
            },
          });
        }
      } catch (recoveryErr) {
        if (isSleptServiceError(recoveryErr)) {
          const listing = await githubListFallback(projectId, userId, path);
          if (listing) {
            return NextResponse.json(listing, {
              headers: { "x-correlation-id": correlationId },
            });
          }
          return sleepingFileResponse(correlationId);
        }
        const msg = plainFileError(recoveryErr, "Workspace recovery failed");
        console.error(JSON.stringify({
          correlationId,
          op: "files.list",
          workspaceId,
          upstream: upstreamUrl,
          upstreamStatus: "recovery-failed",
          error: sanitizedUpstreamError(recoveryErr),
        }));
        return NextResponse.json({ error: msg, code: "WORKSPACE_RECOVERY_FAILED", correlationId }, { status: 503, headers: { "x-correlation-id": correlationId } });
      }
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => "Unknown error");
      if (isSleptServiceResponse(resp.status, text)) {
        const listing = await githubListFallback(projectId, userId, path);
        if (listing) {
          return NextResponse.json(listing, {
            headers: { "x-correlation-id": correlationId },
          });
        }
        return sleepingFileResponse(correlationId);
      }
      console.error(JSON.stringify({
        correlationId,
        op: "files.list",
        workspaceId,
        upstream: upstreamUrl,
        upstreamStatus: resp.status,
        error: normalizeFileError(text),
      }));
      return NextResponse.json(
        { error: normalizeFileError(text), correlationId },
        { status: resp.status, headers: { "x-correlation-id": correlationId } },
      );
    }

    const listing: unknown = filterSecretEntries(await resp.json());
    // Honest recovery signal: when this request re-prepared a lost
    // workspace, say so on the listing — including whether the deployed
    // snapshot was restored over the re-seeded scaffold or the deployed
    // content is lost (contentLoss + the surviving deployment id).
    // Listings that needed no recovery are byte-identical to before.
    if (
      lastRecovery?.reprepared &&
      listing !== null &&
      typeof listing === "object" &&
      !Array.isArray(listing)
    ) {
      const { restoredFromDeploymentId, contentLoss, survivingDeploymentId } = lastRecovery;
      return NextResponse.json(
        {
          ...(listing as Record<string, unknown>),
          workspaceRecovery: {
            reprepared: true,
            ...(restoredFromDeploymentId ? { restoredFromDeploymentId } : {}),
            ...(contentLoss
              ? { contentLoss: true, survivingDeploymentId: survivingDeploymentId ?? null }
              : {}),
          },
        },
        { headers: { "x-correlation-id": correlationId } },
      );
    }
    return NextResponse.json(listing, { headers: { "x-correlation-id": correlationId } });
  } catch (err) {
    if (isSleptServiceError(err)) {
      const listing = await githubListFallback(projectId, userId, path);
      if (listing) {
        return NextResponse.json(listing, {
          headers: { "x-correlation-id": correlationId },
        });
      }
      return sleepingFileResponse(correlationId);
    }
    const msg = plainFileError(err, "Failed to list files");
    const code = (err as { code?: string }).code ?? null;
    // Map known workspace errors to proper status codes instead of 500
    const status =
      code === "PROJECT_NOT_FOUND" ? 404 :
      code === "FORBIDDEN" ? 403 :
      code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY" ? 409 :
      msg.includes("not found") ? 404 :
      msg.includes("Forbidden") ? 403 :
      500;
    console.error(JSON.stringify({
      correlationId,
      op: "files.list",
      upstreamStatus: "handler-error",
      error: sanitizedUpstreamError(err),
    }));
    return NextResponse.json({ error: msg, code, correlationId }, { status, headers: { "x-correlation-id": correlationId } });
  }
}

/**
 * POST /api/studio-projects/[projectId]/files
 * Body: { action: "read" | "write" | "delete", path: string, content?: string }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const correlationId = randomUUID();
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;

  let body: { action?: string; path?: string; newPath?: string; content?: string; encoding?: string; expectedSha256?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const action = body.action;
  const path = body.path ?? "";
  const newPath = body.newPath ?? "";

  if (!action || !path) {
    return NextResponse.json({ error: "Missing action or path" }, { status: 400 });
  }

  if (!["read", "write", "delete", "mkdir", "rename"].includes(action)) {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }

  const isSafeRelativePath = (value: string) => {
    const normalized = value.replace(/\\/g, "/");
    return normalized !== "." &&
      !normalized.startsWith("/") &&
      !normalized.split("/").some((segment) => segment === ".." || segment.includes("\u0000"));
  };

  if (!isSafeRelativePath(path) || (action === "rename" && !isSafeRelativePath(newPath))) {
    return NextResponse.json({ error: "Invalid workspace path" }, { status: 400 });
  }

  // Secret-pattern files (.env, private keys, credentials) are refused
  // on EVERY action through this surface — read, write, delete, rename,
  // mkdir — even when requested directly. They are hidden from listings
  // for the same reason; environment values belong to the project's
  // Secrets surface, not the file browser. See lib/studio/secret-files.ts.
  if (isSecretFilePath(path) || (action === "rename" && isSecretFilePath(newPath))) {
    return NextResponse.json(
      {
        error: "That file holds secrets and can't be opened or changed from the Files window. Use the project's Secrets settings instead.",
        code: "SECRET_FILE_PROTECTED",
        correlationId,
      },
      { status: 403, headers: { "x-correlation-id": correlationId } },
    );
  }

  // www-hosted static workspace: every action is served from the www
  // file store, before any terminal-config check — these projects do
  // not need the terminal service at all.
  const wwwProject = await wwwStaticProject(projectId, userId);
  if (wwwProject) {
    const wwwWorkspaceId = wwwProject.workspaceId ?? "unknown";
    try {
      await ensureWwwStaticProvisioned(wwwProject, userId);
      let result: unknown;
      if (action === "read") {
        result = await readWwwStaticFile(
          projectId,
          path,
          body.encoding === "base64" ? "base64" : "utf-8",
        );
      } else if (action === "write") {
        result = await writeWwwStaticFile(
          projectId,
          path,
          body.content ?? "",
          body.encoding === "base64" ? "base64" : "utf-8",
          body.expectedSha256,
        );
      } else if (action === "delete") {
        result = await deleteWwwStaticPath(projectId, path);
      } else if (action === "mkdir") {
        result = await mkdirWwwStaticPath(projectId, path);
      } else {
        result = await renameWwwStaticPath(projectId, path, newPath);
      }
      if (action !== "read") {
        await Promise.resolve(logFileOperation({
          userId,
          projectId,
          workspaceId: wwwWorkspaceId,
          action: action as "write" | "delete" | "mkdir" | "rename",
          path: action === "rename" ? `${path} -> ${newPath}` : path,
          contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
          source: "user",
          ok: true,
        })).catch(() => {});
      }
      return NextResponse.json(result, {
        headers: { "x-correlation-id": correlationId },
      });
    } catch (err) {
      if (action !== "read") {
        await Promise.resolve(logFileOperation({
          userId,
          projectId,
          workspaceId: wwwWorkspaceId,
          action: action as "write" | "delete" | "mkdir" | "rename",
          path: action === "rename" ? `${path} -> ${newPath}` : path,
          contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
          source: "user",
          ok: false,
          error: err instanceof Error ? err.message : "File operation failed",
        })).catch(() => {});
      }
      return wwwStaticErrorResponse(err, correlationId);
    }
  }

  if (terminalNotConfiguredResponse()) {
    if (action === "read") {
      const file = await githubReadFallback(projectId, userId, path, body.encoding);
      if (file) {
        return NextResponse.json(file, {
          headers: { "x-correlation-id": correlationId },
        });
      }
    } else {
      await Promise.resolve(logFileOperation({
        userId,
        projectId,
        workspaceId: "unknown",
        action: action as "write" | "delete" | "mkdir" | "rename",
        path: action === "rename" ? `${path} -> ${newPath}` : path,
        contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
        source: "user",
        ok: false,
        error: FILE_SERVICE_SLEEPING_MESSAGE,
      })).catch(() => {});
    }
    return sleepingFileResponse(correlationId);
  }

  let workspaceId = "unknown";
  try {
    // Auto-provision if workspace is not ready (same recovery as GET)
    try {
      workspaceId = (await verifyProjectWorkspace(projectId, userId)).workspaceId;
    } catch (verifyErr) {
      const code = (verifyErr as { code?: string }).code;
      if (code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY") {
        try {
          const project = await getProject(projectId, userId);
          if (project?.workspaceId) {
            workspaceId = project.workspaceId;
            await ensureWorkspaceAlive(projectId, userId, project.workspaceId);
          } else {
            await reprepareWorkspace(projectId, userId);
          }
          workspaceId = (await verifyProjectWorkspace(projectId, userId)).workspaceId;
        } catch (recoveryErr) {
          if (!isSleptServiceError(recoveryErr)) throw recoveryErr;
          if (action === "read") {
            const file = await githubReadFallback(projectId, userId, path, body.encoding);
            if (file) {
              return NextResponse.json(file, {
                headers: { "x-correlation-id": correlationId },
              });
            }
          } else {
            await Promise.resolve(logFileOperation({
              userId,
              projectId,
              workspaceId,
              action: action as "write" | "delete" | "mkdir" | "rename",
              path: action === "rename" ? `${path} -> ${newPath}` : path,
              contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
              source: "user",
              ok: false,
              error: FILE_SERVICE_SLEEPING_MESSAGE,
            })).catch(() => {});
          }
          return sleepingFileResponse(correlationId);
        }
      } else {
        throw verifyErr;
      }
    }
    let token = createTerminalToken(userId);
    const upstreamPath = `/ws-files/${action}`;
    const upstreamUrl = new URL(upstreamPath, TERMINAL_BASE()).href;

    const forwardBody = JSON.stringify({
      path,
      newPath: action === "rename" ? newPath : undefined,
      content: body.content,
      encoding: body.encoding,
      // CAS precondition forwarded verbatim; terminal-server rejects stale
      // writes with 409 REVISION_CONFLICT so visual edits can't clobber
      // concurrent agent/file changes.
      expectedSha256: action === "write" ? body.expectedSha256 : undefined,
    });

    let resp: Response;
    try {
      resp = await upstreamTerminalFetch(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token.token}`,
          "X-Workspace-Id": workspaceId,
        },
        body: forwardBody,
      });
    } catch (upstreamErr) {
      if (action === "read") {
        const file = await githubReadFallback(projectId, userId, path, body.encoding);
        if (file) {
          return NextResponse.json(file, {
            headers: { "x-correlation-id": correlationId },
          });
        }
      }
      if (isSleptServiceError(upstreamErr)) {
        if (action !== "read") {
          await Promise.resolve(logFileOperation({
            userId,
            projectId,
            workspaceId,
            action: action as "write" | "delete" | "mkdir" | "rename",
            path: action === "rename" ? `${path} -> ${newPath}` : path,
            contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
            source: "user",
            ok: false,
            error: FILE_SERVICE_SLEEPING_MESSAGE,
          })).catch(() => {});
        }
        return sleepingFileResponse(correlationId);
      }
      return terminalUnavailableResponse(correlationId, `files.${action}`, workspaceId, upstreamUrl, upstreamErr);
    }

    if (await isSleptTerminalResponse(resp)) {
      if (action === "read") {
        const file = await githubReadFallback(projectId, userId, path, body.encoding);
        if (file) {
          return NextResponse.json(file, {
            headers: { "x-correlation-id": correlationId },
          });
        }
      } else {
        await Promise.resolve(logFileOperation({
          userId,
          projectId,
          workspaceId,
          action: action as "write" | "delete" | "mkdir" | "rename",
          path: action === "rename" ? `${path} -> ${newPath}` : path,
          contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
          source: "user",
          ok: false,
          error: FILE_SERVICE_SLEEPING_MESSAGE,
        })).catch(() => {});
      }
      return sleepingFileResponse(correlationId);
    }

    // Stale workspace recovery for POST operations — workspace-level 404
    // only; a missing file is a normal not-found result, not a lost workspace.
    if (resp.status === 404 && (await isWorkspaceMissingResponse(resp))) {
      try {
        const recovered = await ensureWorkspaceAlive(projectId, userId, workspaceId);
        if (recovered.reprepared) {
          workspaceId = recovered.workspaceId;
          token = createTerminalToken(userId);
          resp = await upstreamTerminalFetch(upstreamUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token.token}`,
              "X-Workspace-Id": workspaceId,
            },
            body: forwardBody,
          });
        } else if (recovered.healFailed) {
          // Same escalation as the GET path: the bounded heal ran but
          // restored nothing live, so run one full prepare and retry
          // against its workspace instead of surfacing the 404.
          workspaceId = await reprepareWorkspace(projectId, userId);
          token = createTerminalToken(userId);
          resp = await upstreamTerminalFetch(upstreamUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token.token}`,
              "X-Workspace-Id": workspaceId,
            },
            body: forwardBody,
          });
        }
      } catch (recoveryErr) {
        if (isSleptServiceError(recoveryErr)) {
          if (action === "read") {
            const file = await githubReadFallback(projectId, userId, path, body.encoding);
            if (file) {
              return NextResponse.json(file, {
                headers: { "x-correlation-id": correlationId },
              });
            }
          } else {
            await Promise.resolve(logFileOperation({
              userId,
              projectId,
              workspaceId,
              action: action as "write" | "delete" | "mkdir" | "rename",
              path: action === "rename" ? `${path} -> ${newPath}` : path,
              contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
              source: "user",
              ok: false,
              error: FILE_SERVICE_SLEEPING_MESSAGE,
            })).catch(() => {});
          }
          return sleepingFileResponse(correlationId);
        }
        const msg = plainFileError(recoveryErr, "Workspace recovery failed");
        console.error(JSON.stringify({
          correlationId,
          op: `files.${action}`,
          workspaceId,
          upstream: upstreamUrl,
          upstreamStatus: "recovery-failed",
          error: sanitizedUpstreamError(recoveryErr),
        }));
        return NextResponse.json({ error: msg, code: "WORKSPACE_RECOVERY_FAILED", correlationId }, { status: 503, headers: { "x-correlation-id": correlationId } });
      }
    }

    const ok = resp.ok;

    // Audit log mutating operations (reads are non-mutating, skip)
    if (action === "write" || action === "delete" || action === "mkdir" || action === "rename") {
      await Promise.resolve(logFileOperation({
        userId,
        projectId,
        workspaceId,
        action: action as "write" | "delete" | "mkdir" | "rename",
        path: action === "rename" ? `${path} -> ${newPath}` : path,
        contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
        source: "user",
        ok,
        error: ok ? undefined : `HTTP ${resp.status}`,
      }));
    }

    if (!ok) {
      const text = await resp.text().catch(() => "Unknown error");
      if (isSleptServiceResponse(resp.status, text)) {
        if (action === "read") {
          const file = await githubReadFallback(projectId, userId, path, body.encoding);
          if (file) {
            return NextResponse.json(file, {
              headers: { "x-correlation-id": correlationId },
            });
          }
        }
        return sleepingFileResponse(correlationId);
      }
      console.error(JSON.stringify({
        correlationId,
        op: `files.${action}`,
        workspaceId,
        upstream: upstreamUrl,
        upstreamStatus: resp.status,
        error: normalizeFileError(text),
      }));
      return NextResponse.json(
        { error: normalizeFileError(text), correlationId },
        { status: resp.status, headers: { "x-correlation-id": correlationId } },
      );
    }

    return NextResponse.json(await resp.json(), { headers: { "x-correlation-id": correlationId } });
  } catch (err) {
    if (isSleptServiceError(err) && action === "read") {
      const file = await githubReadFallback(projectId, userId, path, body.encoding);
      if (file) {
        return NextResponse.json(file, {
          headers: { "x-correlation-id": correlationId },
        });
      }
      return sleepingFileResponse(correlationId);
    }
    const msg = plainFileError(err, "File operation failed");

    // Audit log failed operations
    if (action === "write" || action === "delete" || action === "mkdir" || action === "rename") {
      await Promise.resolve(logFileOperation({
        userId,
        projectId,
        workspaceId: workspaceId === "unknown" ? "unknown" : workspaceId,
        action: action as "write" | "delete" | "mkdir" | "rename",
        path: action === "rename" ? `${path} -> ${newPath}` : path,
        contentLength: action === "write" ? (body.content?.length ?? 0) : undefined,
        source: "user",
        ok: false,
        error: msg,
      })).catch(() => {});
    }

    const slept = isSleptServiceError(err);
    const code = slept ? "TERMINAL_UNAVAILABLE" : (err as { code?: string }).code ?? null;
    const status = slept ? 503 :
      code === "PROJECT_NOT_FOUND" ? 404 :
      code === "FORBIDDEN" ? 403 :
      code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY" ? 409 :
      msg.includes("not found") ? 404 :
      msg.includes("Forbidden") ? 403 :
      500;
    console.error(JSON.stringify({
      correlationId,
      op: `files.${action}`,
      upstreamStatus: "handler-error",
      error: sanitizedUpstreamError(err),
    }));
    return NextResponse.json({ error: msg, code, correlationId }, { status, headers: { "x-correlation-id": correlationId } });
  }
}
