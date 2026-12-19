import "server-only";
import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase";
import {
  isManagedSourceType,
  isStaticTemplateId,
} from "@/lib/projects/project-source";
import type { CanonicalProject } from "@/lib/projects/types";
import { isSecretFileName } from "./secret-files";

/**
 * www-hosted static workspaces (Option B, 2026-12-17).
 *
 * Diagnosis: every workspace — including a brand-new blank static
 * site — was created, stored, and served by the terminal service, so
 * with that service asleep a new project could never provision, show
 * files, save files, or preview. Static sites have no build step and
 * need no server to hold their files, so this module gives
 * static-template, LiTT-managed projects a file layer that lives with
 * www: rows in the existing `project_files` table (content columns
 * added by migration 20261217120000), served entirely from the web
 * process. Per Larry's clean-start ruling (2026-12-17), a www
 * workspace starts COMPLETELY EMPTY — the old "Welcome to LiTT"
 * starter scaffold is not seeded here; the first file in a new
 * project is the first file the build actually writes.
 *
 * The terminal stays the workspace host for everything that truly
 * needs execution (framework projects, GitHub mirrors, dev servers,
 * checkpoints). A project that already has a live terminal workspace
 * keeps it — eligibility below is only ever applied to projects that
 * do not, so no existing project's files are ever stranded by the
 * switch.
 *
 * The response shapes mirror the terminal server's /ws-files
 * contract exactly ({ entries, workspaceId }, { content, size,
 * encoding, workspaceId }, { saved }, { deleted }, { created },
 * { renamed }) so the files route, the preview routes, and the agent
 * transport can serve a www workspace without client changes.
 */

export const WWW_STATIC_WORKSPACE_ID_PREFIX = "www-static-";

const SCAFFOLD_DIR_NAME = ".litt";

/** Same caps the terminal enforces (WorkspaceSecurity.validateWritePayload). */
const MAX_TEXT_WRITE_BYTES = 1 * 1024 * 1024;
const MAX_BINARY_WRITE_BYTES = 50 * 1024 * 1024;
/** Terminal /ws-files read cap (MAX_READ_SIZE). */
const MAX_READ_BYTES = 2 * 1024 * 1024;

export function wwwStaticWorkspaceId(projectId: string): string {
  return `${WWW_STATIC_WORKSPACE_ID_PREFIX}${projectId}`;
}

export function isWwwStaticWorkspaceId(
  workspaceId: string | null | undefined,
): boolean {
  return (
    typeof workspaceId === "string" &&
    workspaceId.startsWith(WWW_STATIC_WORKSPACE_ID_PREFIX)
  );
}

/** Synthetic root recorded on the project row. Not a filesystem path —
 * verifyProjectWorkspace only requires a non-empty root, and the
 * terminal adoption logic ignores roots that do not exist on disk. */
export function wwwStaticWorkspaceRoot(projectId: string): string {
  return `www-static/${projectId}`;
}

/**
 * Whether a project belongs on the www static path: LiTT-managed
 * source, no GitHub repository bound, and a static (gitless) template.
 * Framework templates and GitHub-backed projects are excluded — they
 * genuinely need the terminal.
 */
export function isWwwStaticProject(
  project: Pick<CanonicalProject, "sourceType" | "githubFullName" | "templateId">,
): boolean {
  return (
    isManagedSourceType(project.sourceType) &&
    !project.githubFullName &&
    isStaticTemplateId(project.templateId)
  );
}

// ─── Errors ─────────────────────────────────────────────────────────

export class WwwStaticFileError extends Error {
  status: number;
  code?: string;
  currentSha256?: string;
  constructor(
    message: string,
    status: number,
    opts?: { code?: string; currentSha256?: string },
  ) {
    super(message);
    this.status = status;
    this.code = opts?.code;
    this.currentSha256 = opts?.currentSha256;
  }
}

// ─── Row access ─────────────────────────────────────────────────────

interface ProjectFileRow {
  path: string;
  content: string | null;
  content_encoding: string;
  size_bytes: number | null;
  sha: string | null;
  file_type: string | null;
}

const DIRECTORY_FILE_TYPE = "directory";

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rowBytes(row: ProjectFileRow): Buffer {
  const content = row.content ?? "";
  return row.content_encoding === "base64"
    ? Buffer.from(content, "base64")
    : Buffer.from(content, "utf-8");
}

async function fetchAllRows(projectId: string): Promise<ProjectFileRow[]> {
  const { data, error } = await supabaseAdmin
    .from("project_files")
    .select("path, content, content_encoding, size_bytes, sha, file_type")
    .eq("project_id", projectId)
    .order("path", { ascending: true });
  if (error) {
    throw new Error(`Failed to load project files: ${error.message}`);
  }
  return (data ?? []) as ProjectFileRow[];
}

async function fetchRow(
  projectId: string,
  path: string,
): Promise<ProjectFileRow | null> {
  const { data, error } = await supabaseAdmin
    .from("project_files")
    .select("path, content, content_encoding, size_bytes, sha, file_type")
    .eq("project_id", projectId)
    .eq("path", path)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to load project file: ${error.message}`);
  }
  return (data as ProjectFileRow | null) ?? null;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function assertSafePath(path: string): void {
  if (
    !path ||
    path === "." ||
    path.startsWith("/") ||
    path.split("/").some((seg) => seg === ".." || seg.includes("\u0000"))
  ) {
    throw new WwwStaticFileError("Invalid workspace path", 400);
  }
}

// ─── Provisioning ───────────────────────────────────────────────────

/**
 * Provision the www static workspace for a project. CLEAN START
 * (Larry, 2026-12-17): a new www workspace holds NO files at all —
 * in particular the terminal path's "Welcome to LiTT" starter
 * scaffold (terminal-server/workspace/welcome-screen.ts) is NOT
 * seeded here. Larry hates that screen, and the clean-start rules
 * say a new project starts completely fresh: empty files, no
 * inherited content. The first file in the project is the first
 * file the build writes; until then the preview honestly reports
 * not-started and the file list is empty.
 *
 * Nothing is written here by design — provisioning only names the
 * workspace (the caller stamps the ID/root on the project row).
 * Existing rows are never touched: a re-provision of a project that
 * already has files is a no-op by construction.
 */
export async function seedWwwStaticWorkspace(
  project: Pick<CanonicalProject, "id" | "templateId">,
): Promise<{ workspaceId: string; root: string }> {
  return {
    workspaceId: wwwStaticWorkspaceId(project.id),
    root: wwwStaticWorkspaceRoot(project.id),
  };
}

// ─── File operations (terminal /ws-files response shapes) ───────────

export async function listWwwStaticFiles(
  projectId: string,
  dirPath: string,
): Promise<{ entries: Array<{ name: string; type: string }>; workspaceId: string }> {
  const workspaceId = wwwStaticWorkspaceId(projectId);
  const dir = dirPath === "." ? "" : normalizePath(dirPath);
  const rows = await fetchAllRows(projectId);

  // The listed directory must exist (as the root, a directory marker,
  // or a prefix of real files) — the terminal 404s a missing path and
  // the files route relies on that distinction.
  if (dir) {
    const exists =
      rows.some((r) => r.path === dir && r.file_type === DIRECTORY_FILE_TYPE) ||
      rows.some((r) => r.path.startsWith(`${dir}/`));
    if (!exists) {
      throw new WwwStaticFileError("Path not found", 404);
    }
  }

  const entries = new Map<string, { name: string; type: string }>();
  for (const row of rows) {
    if (dir && !row.path.startsWith(`${dir}/`)) continue;
    const rest = dir ? row.path.slice(dir.length + 1) : row.path;
    if (!rest) continue;
    const [head, ...tail] = rest.split("/");
    // The .litt system dir is platform state, not project content.
    if (!dir && head === SCAFFOLD_DIR_NAME) continue;
    if (tail.length > 0) {
      if (!entries.has(head)) entries.set(head, { name: head, type: "folder" });
    } else if (row.file_type === DIRECTORY_FILE_TYPE) {
      entries.set(head, { name: head, type: "folder" });
    } else {
      // Secret files never appear in a listing (walk2 D3,
      // 2026-12-19): #1332 hid them from the Files UI, but this
      // listing also feeds the agent loop's model context, where
      // the bare name leaks into answers. The .env.example family
      // is not secret (isSecretFileName excludes it) and stays.
      if (isSecretFileName(head)) continue;
      entries.set(head, { name: head, type: "file" });
    }
  }
  return { entries: [...entries.values()], workspaceId };
}

export async function readWwwStaticFile(
  projectId: string,
  path: string,
  encoding: "utf-8" | "base64" = "utf-8",
): Promise<{ content: string; size: number; encoding: string; workspaceId: string }> {
  const normalized = normalizePath(path);
  assertSafePath(normalized);
  const row = await fetchRow(projectId, normalized);
  if (!row || row.file_type === DIRECTORY_FILE_TYPE) {
    throw new WwwStaticFileError(
      row ? "Not a file" : "File not found",
      row ? 400 : 404,
    );
  }
  const bytes = rowBytes(row);
  if (bytes.length > MAX_READ_BYTES) {
    throw new WwwStaticFileError(
      `File exceeds max read size (${MAX_READ_BYTES} bytes)`,
      413,
    );
  }
  return {
    content: encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf-8"),
    size: bytes.length,
    encoding,
    workspaceId: wwwStaticWorkspaceId(projectId),
  };
}

/** Text read for preview manifest/asset readers: null when absent. */
export async function readWwwStaticText(
  projectId: string,
  path: string,
): Promise<string | null> {
  try {
    const file = await readWwwStaticFile(projectId, path, "utf-8");
    return file.content;
  } catch {
    return null;
  }
}

/** Binary/text read for the preview serving route: null when absent. */
export async function readWwwStaticFileForPreview(
  projectId: string,
  path: string,
  encoding: "utf-8" | "base64",
): Promise<{ content: string } | null> {
  try {
    const file = await readWwwStaticFile(projectId, path, encoding);
    return { content: file.content };
  } catch {
    return null;
  }
}

export async function writeWwwStaticFile(
  projectId: string,
  path: string,
  content: string,
  encoding: "utf-8" | "base64" = "utf-8",
  expectedSha256?: string,
): Promise<{ saved: boolean; workspaceId: string }> {
  const normalized = normalizePath(path);
  assertSafePath(normalized);
  const workspaceId = wwwStaticWorkspaceId(projectId);

  // Size enforcement mirrors the terminal: text capped at 1MB, binary
  // (base64) measured on decoded bytes against the 50MB media cap.
  let bytes: Buffer;
  if (encoding === "base64") {
    bytes = Buffer.from(content, "base64");
    if (bytes.length === 0) {
      throw new WwwStaticFileError("Decoded binary content is empty", 400);
    }
    if (bytes.length > MAX_BINARY_WRITE_BYTES) {
      throw new WwwStaticFileError(
        `Decoded binary exceeds max write size (${MAX_BINARY_WRITE_BYTES} bytes)`,
        413,
      );
    }
  } else {
    if (Buffer.byteLength(content, "utf8") > MAX_TEXT_WRITE_BYTES) {
      throw new WwwStaticFileError(
        `Content exceeds max write size (${MAX_TEXT_WRITE_BYTES} bytes)`,
        413,
      );
    }
    bytes = Buffer.from(content, "utf-8");
  }

  // Compare-and-swap: a pinned revision refuses the write when the
  // file changed since, same as the terminal's REVISION_CONFLICT.
  const existing = await fetchRow(projectId, normalized);
  if (expectedSha256 !== undefined) {
    if (!existing) {
      throw new WwwStaticFileError(
        `Revision conflict: "${normalized}" does not exist`,
        409,
        { code: "REVISION_CONFLICT" },
      );
    }
    const currentSha256 = sha256Hex(rowBytes(existing));
    if (currentSha256 !== expectedSha256) {
      throw new WwwStaticFileError(
        `Revision conflict: "${normalized}" changed since it was read`,
        409,
        { code: "REVISION_CONFLICT", currentSha256 },
      );
    }
  }
  if (existing?.file_type === DIRECTORY_FILE_TYPE) {
    throw new WwwStaticFileError("Not a file", 400);
  }

  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from("project_files").upsert(
    {
      project_id: projectId,
      path: normalized,
      file_type: "file",
      size_bytes: bytes.length,
      sha: sha256Hex(bytes),
      content,
      content_encoding: encoding,
      is_generated: false,
      updated_at: now,
    },
    { onConflict: "project_id,path" },
  );
  if (error) {
    throw new Error(`Failed to write project file: ${error.message}`);
  }
  return { saved: true, workspaceId };
}

export async function deleteWwwStaticPath(
  projectId: string,
  path: string,
): Promise<{ deleted: boolean; workspaceId: string }> {
  const normalized = normalizePath(path);
  assertSafePath(normalized);
  const rows = await fetchAllRows(projectId);
  const targets = rows.filter(
    (r) => r.path === normalized || r.path.startsWith(`${normalized}/`),
  );
  if (targets.length === 0) {
    throw new WwwStaticFileError("Path not found", 404);
  }
  const { error } = await supabaseAdmin
    .from("project_files")
    .delete()
    .eq("project_id", projectId)
    .in("path", targets.map((r) => r.path));
  if (error) {
    throw new Error(`Failed to delete project path: ${error.message}`);
  }
  return { deleted: true, workspaceId: wwwStaticWorkspaceId(projectId) };
}

export async function mkdirWwwStaticPath(
  projectId: string,
  path: string,
): Promise<{ created: boolean; workspaceId: string }> {
  const normalized = normalizePath(path);
  assertSafePath(normalized);
  const rows = await fetchAllRows(projectId);
  const exists =
    rows.some((r) => r.path === normalized) ||
    rows.some((r) => r.path.startsWith(`${normalized}/`));
  if (exists) {
    throw new WwwStaticFileError("Path already exists", 409);
  }
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from("project_files").insert({
    project_id: projectId,
    path: normalized,
    file_type: DIRECTORY_FILE_TYPE,
    content: "",
    content_encoding: "utf-8",
    size_bytes: 0,
    is_generated: false,
    created_at: now,
    updated_at: now,
  });
  if (error) {
    throw new Error(`Failed to create project folder: ${error.message}`);
  }
  return { created: true, workspaceId: wwwStaticWorkspaceId(projectId) };
}

export async function renameWwwStaticPath(
  projectId: string,
  path: string,
  newPath: string,
): Promise<{ renamed: boolean; workspaceId: string }> {
  const from = normalizePath(path);
  const to = normalizePath(newPath);
  assertSafePath(from);
  assertSafePath(to);
  const rows = await fetchAllRows(projectId);
  const sources = rows.filter(
    (r) => r.path === from || r.path.startsWith(`${from}/`),
  );
  if (sources.length === 0) {
    throw new WwwStaticFileError("Source path not found", 404);
  }
  const destExists =
    rows.some((r) => r.path === to) || rows.some((r) => r.path.startsWith(`${to}/`));
  if (destExists) {
    throw new WwwStaticFileError("Destination path already exists", 409);
  }
  for (const row of sources) {
    const target = to + row.path.slice(from.length);
    const { error } = await supabaseAdmin
      .from("project_files")
      .update({ path: target, updated_at: new Date().toISOString() })
      .eq("project_id", projectId)
      .eq("path", row.path);
    if (error) {
      throw new Error(`Failed to rename project path: ${error.message}`);
    }
  }
  return { renamed: true, workspaceId: wwwStaticWorkspaceId(projectId) };
}

/** Every stored file path (for the agent transport's code search). */
export async function listAllWwwStaticPaths(projectId: string): Promise<string[]> {
  const rows = await fetchAllRows(projectId);
  return rows
    .filter((r) => r.file_type !== DIRECTORY_FILE_TYPE)
    .map((r) => r.path);
}
