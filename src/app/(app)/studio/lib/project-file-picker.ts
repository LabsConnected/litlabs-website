/**
 * Project file picker — pure helpers for choosing an existing file
 * from the current project's workspace into a Studio chat.
 *
 * The gap this closes (staging 2026-12-05, candidate 52f96fc0): the
 * attach menu's "Choose project file" had no picker behind it — the
 * composer silently fell back to clicking its device file input, so
 * on mobile the user got the phone's storage (or nothing at all),
 * never the project's own files. The picker lists through the SAME
 * files API the workspace Files panel uses
 * (GET /api/studio-projects/[projectId]/files?path=…), whose route
 * verifies project ownership server-side (auth + verifyProjectWorkspace)
 * on every request — a listing can only ever contain the bound
 * project's files for the signed-in account. Attaching reads the
 * file's bytes through the same route (POST action "read",
 * encoding "base64") and hands a File to the ordinary attachment
 * pipeline (useStudioAttachments), so a picked file uploads, renders,
 * persists and reaches the vision/understanding wiring exactly like
 * an uploaded one. No parallel path is built here.
 */

import { getExtension } from "./attachment-types";

// ---------------------------------------------------------------------------
// Listing entries — mirrors the files API contract the workspace
// Files panel parses in StudioProjectFiles (payload.entries[] of
// { name, type: "file" | "folder", size? }); paths are built from the
// listed directory exactly the same way.
// ---------------------------------------------------------------------------

export interface ProjectFileEntry {
  name: string;
  type: "file" | "folder";
  size?: number;
  /** Workspace-relative path ("." root is never part of an entry path). */
  path: string;
}

export const PROJECT_FILES_ROOT = ".";

export function parseProjectFileEntries(
  payload: unknown,
  directory: string,
): ProjectFileEntry[] | null {
  if (!payload || typeof payload !== "object") return null;
  const entries = (payload as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;
  const parsed: ProjectFileEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as { name?: unknown; type?: unknown; size?: unknown };
    if (typeof raw.name !== "string" || (raw.type !== "file" && raw.type !== "folder")) {
      continue;
    }
    parsed.push({
      name: raw.name,
      type: raw.type,
      size: typeof raw.size === "number" ? raw.size : undefined,
      path: directory === PROJECT_FILES_ROOT ? raw.name : `${directory}/${raw.name}`,
    });
  }
  parsed.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1,
  );
  return parsed;
}

/** Parent directory of a workspace directory ("." at the root). */
export function parentDirectoryOf(directory: string): string {
  if (directory === PROJECT_FILES_ROOT) return PROJECT_FILES_ROOT;
  const idx = directory.lastIndexOf("/");
  return idx < 0 ? PROJECT_FILES_ROOT : directory.slice(0, idx);
}

/** Breadcrumb segments for a directory (empty at the root). */
export function directorySegments(directory: string): string[] {
  if (directory === PROJECT_FILES_ROOT) return [];
  return directory.split("/").filter(Boolean);
}

// ---------------------------------------------------------------------------
// MIME types for files constructed from workspace bytes. The upload
// pipeline classifies by MIME first and extension second
// (classifyFile), so an approximate type is safe — the extension map
// in attachment-types is the fallback — but a correct type keeps
// code/text files out of the generic document bucket.
// ---------------------------------------------------------------------------

const PROJECT_FILE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/x-m4a",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  rtf: "application/rtf",
  ts: "text/typescript",
  tsx: "text/tsx",
  js: "text/javascript",
  jsx: "text/jsx",
  css: "text/css",
  html: "text/html",
  xml: "text/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  py: "text/x-python",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java",
  c: "text/x-c",
  cpp: "text/x-cpp",
  h: "text/x-c",
  sh: "text/x-sh",
  sql: "text/x-sql",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
};

export function projectFileMimeType(name: string): string {
  return PROJECT_FILE_MIME[getExtension(name)] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Read-payload → File. The files route's POST read forwards the
// terminal server's response: with encoding "base64" requested, the
// content is base64 for ANY file type (the raw-file route relies on
// the same contract for binary files). A utf-8 response is honoured
// as text bytes so a text file still attaches truthfully if the
// upstream ignored the encoding request.
// ---------------------------------------------------------------------------

export interface ProjectFileReadPayload {
  content?: unknown;
  encoding?: unknown;
}

export function fileFromProjectReadPayload(
  name: string,
  payload: ProjectFileReadPayload | null,
): File | null {
  if (!payload || typeof payload.content !== "string") return null;
  const mimeType = projectFileMimeType(name);
  if (payload.encoding === "base64") {
    const binary = atob(payload.content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type: mimeType });
  }
  return new File([payload.content], name, { type: mimeType });
}
