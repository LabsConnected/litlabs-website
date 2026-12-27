import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";
import { OWNER_DOCUMENTS_BUCKET, ensureOwnerDocumentsBucket } from "@/lib/owner/documents-storage";
import { computeContentHash } from "@/lib/owner/document-hash";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Next's request proxy (src/proxy.ts) truncates request bodies at 10MB by
// default (experimental.proxyClientMaxBodySize isn't set project-wide, and
// raising it there would affect the whole app). A truncated multipart body
// makes req.formData() throw rather than yield an oversized file, so this
// route must self-limit comfortably below that 10MB ceiling instead of
// trusting its own stated limit.
const OWNER_DOCUMENT_MAX_BYTES = 9 * 1024 * 1024; // 9 MB

const MIME_TO_FILE_TYPE: Record<string, string> = {
  "application/pdf": "pdf",
  "text/html": "html",
  "application/json": "json",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "text/markdown": "markdown",
  "text/x-markdown": "markdown",
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
};

/**
 * Sanitizes a client-supplied filename before it is used to build a
 * Supabase Storage object key. Mirrors src/app/api/upload/route.ts's
 * uploadObjectPath() — strips anything that isn't alphanumeric, '.', '_'
 * or '-' and caps the length, so a crafted name (e.g. containing `..` or
 * `/`) can't escape the intended `owner/<id>/` prefix (Supabase Storage's
 * client does not strip `..` segments on its own). Also guards against a
 * name that sanitizes down to empty or to dots only (e.g. "..", "...")
 * which would otherwise still resolve as a traversal segment.
 */
function sanitizeFileName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-120);
  return !safe || /^\.+$/.test(safe) ? "upload" : safe;
}

interface OwnerDocumentRow {
  id: string; title: string; storage_path: string; mime_type: string;
  file_type: string; category: string | null; tags: string[]; is_favorite: boolean;
  project_id: string | null; agent_id: string | null; source: string;
  content_hash: string; version_of: string | null; created_by: string;
  created_at: string; updated_at: string;
}

function toOwnerDocument(row: OwnerDocumentRow) {
  return {
    id: row.id, title: row.title, storagePath: row.storage_path,
    mimeType: row.mime_type, fileType: row.file_type, category: row.category,
    tags: row.tags, isFavorite: row.is_favorite, projectId: row.project_id,
    agentId: row.agent_id, source: row.source, contentHash: row.content_hash,
    versionOf: row.version_of, createdBy: row.created_by,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function requireOwner(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!isOwnerClerkId(userId)) {
    return { error: NextResponse.json({ error: "Forbidden — owner access required" }, { status: 403 }) };
  }
  return { userId };
}

export async function GET(req: NextRequest) {
  const gate = await requireOwner(req);
  if (gate.error) return gate.error;
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }

  const { searchParams } = new URL(req.url);
  const category = searchParams.get("category");
  const tag = searchParams.get("tag");
  const favoriteOnly = searchParams.get("favorite") === "true";
  const q = searchParams.get("q");

  const sb = getAdminSupabase();
  let query = sb.from("owner_documents").select("*").order("created_at", { ascending: false });
  if (category) query = query.eq("category", category);
  if (tag) query = query.contains("tags", [tag]);
  if (favoriteOnly) query = query.eq("is_favorite", true);
  if (q) query = query.ilike("title", `%${q}%`);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ documents: (data ?? []).map(toOwnerDocument) });
}

export async function POST(req: NextRequest) {
  const gate = await requireOwner(req);
  if (gate.error) return gate.error;
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    // A body truncated upstream (e.g. by the proxy's default 10MB cap) makes
    // formData() throw while parsing the malformed multipart payload rather
    // than surfacing a clean oversized-file error — report it as such instead
    // of letting it fall through to an unhandled 500.
    return NextResponse.json({ error: "Upload too large or malformed (max 9MB)" }, { status: 413 });
  }
  const file = form.get("file");
  const title = String(form.get("title") ?? "");
  if (!(file instanceof File) || !title) {
    return NextResponse.json({ error: "file and title are required" }, { status: 400 });
  }

  const fileType = MIME_TO_FILE_TYPE[file.type];
  if (!fileType) {
    return NextResponse.json({ error: `Unsupported file type: ${file.type}` }, { status: 400 });
  }
  if (file.size > OWNER_DOCUMENT_MAX_BYTES) {
    return NextResponse.json({ error: "Upload too large or malformed (max 9MB)" }, { status: 413 });
  }

  const category = (form.get("category") as string | null) ?? null;
  const tagsRaw = (form.get("tags") as string | null) ?? "";
  const tags = tagsRaw.split(",").map((t) => t.trim()).filter(Boolean);
  const projectId = (form.get("projectId") as string | null) ?? null;
  const agentId = (form.get("agentId") as string | null) ?? null;
  const source = (form.get("source") as string | null) ?? "upload";

  const bytes = Buffer.from(await file.arrayBuffer());
  const contentHash = computeContentHash(bytes);

  const sb = getAdminSupabase();
  await ensureOwnerDocumentsBucket(sb);

  const { data: dupRows } = await sb
    .from("owner_documents")
    .select("id")
    .eq("content_hash", contentHash)
    .limit(1);
  const duplicateOf = dupRows?.[0]?.id ?? null;

  const id = randomUUID();
  const storagePath = `owner/${id}/${sanitizeFileName(file.name)}`;
  const { error: uploadError } = await sb.storage
    .from(OWNER_DOCUMENTS_BUCKET)
    .upload(storagePath, bytes, { contentType: file.type, upsert: false });
  if (uploadError) {
    return NextResponse.json({ error: uploadError.message }, { status: 500 });
  }

  const { data: inserted, error: insertError } = await sb
    .from("owner_documents")
    .insert({
      id, title, storage_path: storagePath, mime_type: file.type, file_type: fileType,
      category, tags, project_id: projectId, agent_id: agentId, source,
      content_hash: contentHash, created_by: gate.userId,
    })
    .select("*")
    .single();
  if (insertError) {
    // The upload above already succeeded and left a real object at
    // storagePath in this same bucket, under our own service-role client —
    // there's no distributed-transaction ambiguity here, so clean it up
    // rather than leaving an orphan. Best-effort: if this second call also
    // fails (rare double-failure), still return the original insert error
    // rather than masking it with a cleanup error.
    await sb.storage.from(OWNER_DOCUMENTS_BUCKET).remove([storagePath]).catch(() => {});
    return NextResponse.json({ error: insertError.message }, { status: 500 });
  }

  return NextResponse.json({ document: toOwnerDocument(inserted), duplicateOf });
}
