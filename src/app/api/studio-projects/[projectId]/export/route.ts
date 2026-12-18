import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getProject, verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { createTerminalToken } from "@/lib/terminal-auth";
import { requireTerminalBaseUrl, terminalNotConfiguredResponse } from "@/lib/terminal-config";
import { ensureWorkspaceAlive, normalizeFileError, reprepareWorkspace } from "@/lib/studio/workspace-recovery";
import { buildZip, type ZipEntryInput } from "@/lib/studio/zip";
import {
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  listAllWwwStaticPaths,
  readWwwStaticFile,
} from "@/lib/studio/www-static-workspace";
import type { CanonicalProject } from "@/lib/projects/types";

/**
 * GET /api/studio-projects/[projectId]/export
 *
 * Downloads the project workspace as a real ZIP archive. Terminal-backed
 * projects are walked recursively over the terminal-server workspace, as
 * before. www-hosted static projects (Option B, 2026-12-17 — files live
 * in `project_files.content`, no terminal workspace at all) are read
 * straight from that table instead; the terminal path is untouched and
 * still the only path for GitHub/framework projects. Every entry still
 * passes the same traversal/size/ownership checks regardless of source.
 */

/**
 * www-hosted static workspace branch — mirrors files/route.ts's own
 * `wwwStaticProject` helper exactly: ownership comes from `getProject`
 * (throws/returns null for a project the caller does not own), and a
 * project already holding a real terminal workspace is excluded so its
 * files are never read from the wrong store.
 */
async function wwwStaticExportProject(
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

const TERMINAL_BASE = () => requireTerminalBaseUrl();

const MAX_FILES = 2000;
const MAX_WALK_DEPTH = 10;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024; // 128MB uncompressed
const FILE_READ_TIMEOUT_MS = 30_000;

/** Directories that are environment state, not project content. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".turbo"]);

class ExportError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

interface ListedEntry {
  name: string;
  type: string;
}

function isSafeRelativePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized !== "" &&
    normalized !== "." &&
    !normalized.startsWith("/") &&
    !normalized.split("/").some((segment) => segment === ".." || segment.includes("\u0000"))
  );
}

async function terminalList(
  dir: string,
  workspaceId: string,
  token: string,
): Promise<{ entries: ListedEntry[] }> {
  const resp = await fetch(`${TERMINAL_BASE()}/ws-files?path=${encodeURIComponent(dir)}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Workspace-Id": workspaceId },
    signal: AbortSignal.timeout(FILE_READ_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "list failed");
    const err = new Error(text) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return resp.json() as Promise<{ entries: ListedEntry[] }>;
}

async function terminalRead(
  path: string,
  workspaceId: string,
  token: string,
): Promise<Buffer> {
  const resp = await fetch(`${TERMINAL_BASE()}/ws-files/read`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Workspace-Id": workspaceId,
    },
    body: JSON.stringify({ path, encoding: "base64" }),
    signal: AbortSignal.timeout(FILE_READ_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "read failed");
    const err = new Error(text) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  const data = (await resp.json()) as { content?: string; encoding?: string };
  if (data.encoding !== "base64" || typeof data.content !== "string") {
    throw new Error("terminal server did not honor base64 encoding");
  }
  return Buffer.from(data.content, "base64");
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "project";
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;

  // www-hosted static workspace: read every file straight from
  // project_files — before the terminal-config check on purpose, since
  // these projects never have (and never need) a terminal workspace.
  const wwwProject = await wwwStaticExportProject(projectId, userId);
  if (wwwProject) {
    try {
      const allPaths = (await listAllWwwStaticPaths(projectId)).filter(isSafeRelativePath);
      if (allPaths.length === 0) {
        return NextResponse.json(
          { error: "The project workspace has no files to export yet." },
          { status: 409 },
        );
      }
      if (allPaths.length > MAX_FILES) {
        return NextResponse.json(
          { error: "Project has too many files to export safely." },
          { status: 413 },
        );
      }
      const zipEntries: ZipEntryInput[] = [];
      let totalBytes = 0;
      for (const rel of allPaths) {
        const file = await readWwwStaticFile(projectId, rel, "base64");
        const data = Buffer.from(file.content, "base64");
        totalBytes += data.length;
        if (totalBytes > MAX_TOTAL_BYTES) {
          return NextResponse.json(
            { error: "Project exceeds the export size limit." },
            { status: 413 },
          );
        }
        zipEntries.push({ name: rel, data });
      }
      const zip = buildZip(zipEntries);
      const filename = `${slugify(wwwProject.name ?? projectId)}-export.zip`;
      return new NextResponse(new Uint8Array(zip), {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(zip.length),
          "Cache-Control": "no-store",
          "X-Export-File-Count": String(zipEntries.length),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Export failed";
      const status = (err as { status?: number }).status ?? 500;
      return NextResponse.json({ error: normalizeFileError(msg) }, { status });
    }
  }

  const terminalUnavailable = terminalNotConfiguredResponse();
  if (terminalUnavailable) return terminalUnavailable;

  try {
    // Same verification + auto-recovery contract as /files.
    let verified;
    try {
      verified = await verifyProjectWorkspace(projectId, userId);
    } catch (verifyErr) {
      const code = (verifyErr as { code?: string }).code;
      if (code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY") {
        try {
          const { getProject } = await import("@/lib/projects/project-repository");
          const project = await getProject(projectId, userId);
          if (project?.workspaceId) {
            await ensureWorkspaceAlive(projectId, userId, project.workspaceId);
          } else {
            await reprepareWorkspace(projectId, userId);
          }
          verified = await verifyProjectWorkspace(projectId, userId);
        } catch {
          throw verifyErr;
        }
      } else {
        throw verifyErr;
      }
    }

    const { project } = verified;
    let { workspaceId } = verified;
    let { token } = createTerminalToken(userId);

    // Recursive walk — folders are descended, skipped-dir names excluded,
    // everything else is a file to pack.
    const filePaths: string[] = [];
    let totalBytes = 0;

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > MAX_WALK_DEPTH) {
        throw new ExportError("Project files are nested too deeply to export safely.", 413);
      }
      const { entries } = await terminalList(dir, workspaceId, token);
      for (const e of entries ?? []) {
        const rel = dir === "." ? e.name : `${dir}/${e.name}`;
        if (!isSafeRelativePath(rel)) continue;
        const isDir = e.type === "directory" || e.type === "dir" || e.type === "folder";
        if (isDir) {
          if (SKIP_DIRS.has(e.name)) continue;
          await walk(rel, depth + 1);
        } else {
          if (filePaths.length >= MAX_FILES) {
            throw new ExportError("Project has too many files to export safely.", 413);
          }
          filePaths.push(rel);
        }
      }
    }

    try {
      await walk(".", 0);
    } catch (err) {
      const status = (err as { status?: number }).status;
      // Stale-workspace recovery: re-prepare once and retry the walk.
      if (status === 404) {
        const recovered = await ensureWorkspaceAlive(projectId, userId, workspaceId);
        if (recovered.reprepared) {
          workspaceId = recovered.workspaceId;
          token = createTerminalToken(userId).token;
          filePaths.length = 0;
          await walk(".", 0);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (filePaths.length === 0) {
      return NextResponse.json(
        { error: "The project workspace has no files to export yet." },
        { status: 409 },
      );
    }

    const zipEntries: ZipEntryInput[] = [];
    for (const rel of filePaths) {
      try {
        const data = await terminalRead(rel, workspaceId, token);
        totalBytes += data.length;
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new ExportError("Project exceeds the export size limit.", 413);
        }
        zipEntries.push({ name: rel, data });
      } catch (err) {
        if (err instanceof ExportError) throw err;
        throw new ExportError(`Could not read ${rel} for export. Retry after checking the file.`, 409);
      }
    }

    const zip = buildZip(zipEntries);
    const filename = `${slugify(project?.name ?? projectId)}-export.zip`;

    return new NextResponse(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(zip.length),
        "Cache-Control": "no-store",
        "X-Export-File-Count": String(zipEntries.length),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Export failed";
    const code = (err as { code?: string }).code;
    const status =
      err instanceof ExportError ? err.status :
      code === "PROJECT_NOT_FOUND" ? 404 :
      code === "FORBIDDEN" ? 403 :
      code === "WORKSPACE_NOT_PROVISIONED" || code === "WORKSPACE_NOT_READY" ? 409 :
      msg.includes("not found") ? 404 :
      msg.includes("Forbidden") ? 403 :
      500;
    return NextResponse.json({ error: normalizeFileError(msg), code: code ?? null }, { status });
  }
}
