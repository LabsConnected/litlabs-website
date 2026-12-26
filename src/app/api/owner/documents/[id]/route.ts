// src/app/api/owner/documents/[id]/route.ts
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";
import { OWNER_DOCUMENTS_BUCKET } from "@/lib/owner/documents-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function requireOwner(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!isOwnerClerkId(userId)) {
    return { error: NextResponse.json({ error: "Forbidden — owner access required" }, { status: 403 }) };
  }
  return { userId };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireOwner(req);
  if (gate.error) return gate.error;
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }
  const { id } = await params;
  const sb = getAdminSupabase();
  const { data: row, error } = await sb.from("owner_documents").select("*").eq("id", id).single();
  if (error || !row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { data: signed, error: signError } = await sb.storage
    .from(OWNER_DOCUMENTS_BUCKET)
    .createSignedUrl(row.storage_path, 60);
  if (signError || !signed) {
    return NextResponse.json({ error: signError?.message ?? "Failed to sign URL" }, { status: 500 });
  }

  return NextResponse.json({ document: row, downloadUrl: signed.signedUrl });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireOwner(req);
  if (gate.error) return gate.error;
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }
  const { id } = await params;
  const sb = getAdminSupabase();
  const { data: row, error } = await sb.from("owner_documents").select("*").eq("id", id).single();
  if (error || !row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { error: removeError } = await sb.storage
    .from(OWNER_DOCUMENTS_BUCKET)
    .remove([row.storage_path]);
  if (removeError) {
    return NextResponse.json({ error: removeError.message ?? "Failed to remove storage object" }, { status: 500 });
  }

  const { error: deleteError } = await sb.from("owner_documents").delete().eq("id", id);
  if (deleteError) {
    return NextResponse.json({ error: deleteError.message ?? "Failed to delete document row" }, { status: 500 });
  }

  return NextResponse.json({ deleted: true });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireOwner(req);
  if (gate.error) return gate.error;
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }
  const { id } = await params;
  const body = await req.json();
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (typeof body.isFavorite === "boolean") patch.is_favorite = body.isFavorite;
  if (Array.isArray(body.tags)) patch.tags = body.tags;
  if (body.category === null || typeof body.category === "string") patch.category = body.category;

  const sb = getAdminSupabase();
  const { data, error } = await sb
    .from("owner_documents")
    .update(patch)
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) return NextResponse.json({ error: error?.message ?? "Not found" }, { status: 404 });

  return NextResponse.json({ document: data });
}
