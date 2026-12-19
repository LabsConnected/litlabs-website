import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getProject, verifyProjectWorkspace } from "@/lib/projects/project-repository";
import type { CanonicalProject } from "@/lib/projects/types";
import {
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  readWwwStaticFile,
  WwwStaticFileError,
} from "@/lib/studio/www-static-workspace";
import { createTerminalToken } from "@/lib/terminal-auth";
import { requireTerminalBaseUrl, terminalNotConfiguredResponse } from "@/lib/terminal-config";
import { isSecretFilePath } from "@/lib/studio/secret-files";

/**
 * GET /api/studio-projects/[projectId]/files/raw?path=...
 *
 * Streams a binary/media file from the workspace with auth and path traversal protection.
 * Returns the file with appropriate Content-Type and Content-Disposition headers.
 */
const TERMINAL_BASE = () => requireTerminalBaseUrl();

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

const MIME_MAP: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ico: "image/x-icon",
  bmp: "image/bmp",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
};

function getMimeType(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_MAP[ext] ?? "application/octet-stream";
}

function isSafeRelativePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return normalized !== "." &&
    !normalized.startsWith("/") &&
    !normalized.split("/").some((segment) => segment === ".." || segment.includes("\u0000"));
}

/**
 * The www-static twin of the files route's gate (walk fix,
 * 2026-12-18): a managed static project's files live in the www file
 * store, not on the terminal volume. Returns the project when it
 * belongs on the www-static path, null when the terminal path
 * applies. getProject enforces ownership (null for anyone else's
 * project).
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

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { projectId } = await params;
  const filePath = request.nextUrl.searchParams.get("path");

  if (!filePath || !isSafeRelativePath(filePath)) {
    return NextResponse.json({ error: "Invalid or missing path" }, { status: 400 });
  }

  // Secret-pattern files (.env, private keys, credentials) are never
  // served through the file surface — see lib/studio/secret-files.ts.
  if (isSecretFilePath(filePath)) {
    return NextResponse.json(
      { error: "That file holds secrets and can't be opened from the Files window.", code: "SECRET_FILE_PROTECTED" },
      { status: 403 },
    );
  }

  const mime = getMimeType(filePath);
  const binaryMime = mime !== "application/octet-stream" &&
    !mime.startsWith("text/") && mime !== "image/svg+xml" &&
    !mime.includes("charset");

  // www-static branch (walk fix, 2026-12-18): this route was
  // terminal-only — it bailed on an unconfigured terminal and then
  // verifyProjectWorkspace threw for www-static projects, whose
  // files live in the www file store (Option B). The Media/Images
  // window's thumbnails resolve project images through THIS route
  // (workspaceRawFileUrl), so every image of a www-static project —
  // the dog grooming project's gallery and hero included — rendered
  // as a broken picture while the preview route (which has the
  // branch) showed the same images fine. Serve from the www store
  // with the same response contract as the terminal path below.
  const wwwProject = await wwwStaticProject(projectId, userId);
  if (wwwProject) {
    try {
      const file = await readWwwStaticFile(
        projectId,
        filePath,
        binaryMime ? "base64" : "utf-8",
      );
      if (binaryMime) {
        const bytes = new Uint8Array(Buffer.from(file.content, "base64"));
        const fileName = filePath.split("/").pop() ?? filePath;
        return new NextResponse(bytes, {
          status: 200,
          headers: {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            "Content-Disposition": `inline; filename="${fileName}"`,
            "X-File-Size": String(file.size),
          },
        });
      }
      if (mime === "image/svg+xml" || mime === "text/html") {
        return new NextResponse(file.content, {
          status: 200,
          headers: {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            "X-File-Size": String(file.size),
          },
        });
      }
      return NextResponse.json({
        path: filePath,
        content: file.content,
        size: file.size,
        mimeType: mime,
      });
    } catch (err) {
      if (err instanceof WwwStaticFileError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      const msg = err instanceof Error ? err.message : "Failed to read file";
      return NextResponse.json({ error: msg }, { status: 500 });
    }
  }

  const terminalUnavailable = terminalNotConfiguredResponse();
  if (terminalUnavailable) return terminalUnavailable;

  try {
    const { workspaceId } = await verifyProjectWorkspace(projectId, userId);
    const { token } = createTerminalToken(userId);

    // Fetch the raw file from the terminal server's ws-files endpoint.
    // Binary types are requested as base64 — a utf-8 decode corrupts them.
    const resp = await fetch(
      `${TERMINAL_BASE()}/ws-files/read`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Workspace-Id": workspaceId,
        },
        body: JSON.stringify({ path: filePath, encoding: binaryMime ? "base64" : "utf-8" }),
      },
    );

    if (!resp.ok) {
      const text = await resp.text().catch(() => "Unknown error");
      return NextResponse.json({ error: text }, { status: resp.status });
    }

    // The terminal server returns JSON with content for text files.
    // For binary files, we need to check if the response contains binary data.
    const contentType = resp.headers.get("content-type") ?? "";

    // If the terminal server returned JSON, it's a text file read
    if (contentType.includes("application/json")) {
      const data = await resp.json().catch(() => null) as { content?: string; error?: string; size?: number; encoding?: string } | null;
      if (!data || data.error) {
        return NextResponse.json({ error: data?.error ?? "Failed to read file" }, { status: 500 });
      }

      // Binary read honored: decode base64 and serve the real bytes.
      if (binaryMime && data.encoding === "base64" && typeof data.content === "string") {
        const bytes = new Uint8Array(Buffer.from(data.content, "base64"));
        const fileName = filePath.split("/").pop() ?? filePath;
        return new NextResponse(bytes, {
          status: 200,
          headers: {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            "Content-Disposition": `inline; filename="${fileName}"`,
            "X-File-Size": String(data.size ?? bytes.length),
          },
        });
      }

      // For SVG and HTML, return the content directly with proper content type
      if (mime === "image/svg+xml" || mime === "text/html") {
        return new NextResponse(data.content ?? "", {
          status: 200,
          headers: {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            "X-File-Size": String(data.size ?? (data.content?.length ?? 0)),
          },
        });
      }

      // For other text files, return as JSON with metadata
      return NextResponse.json({
        path: filePath,
        content: data.content ?? "",
        size: data.size ?? (data.content?.length ?? 0),
        mimeType: mime,
      });
    }

    // Binary response — stream it through with proper headers
    const contentLength = resp.headers.get("content-length");
    if (contentLength && parseInt(contentLength, 10) > MAX_FILE_SIZE) {
      return NextResponse.json({ error: "File exceeds 50MB limit" }, { status: 413 });
    }

    const fileName = filePath.split("/").pop() ?? filePath;
    const headers = new Headers({
      "Content-Type": mime,
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="${fileName}"`,
    });
    if (contentLength) headers.set("Content-Length", contentLength);

    return new NextResponse(resp.body, { status: 200, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to read file";
    const status = msg.includes("not found") ? 404 : msg.includes("Forbidden") ? 403 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
