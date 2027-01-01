import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Read-only local file index for the owner's Files & Documents page.
 *
 * SECURITY: the allowlist comes ONLY from OWNER_BRIDGE_APPROVED_PATHS
 * (server env, comma-separated absolute folder paths). The request itself
 * is never consulted for a path — there is deliberately no "path" request
 * param wired to anything, so this can never become an arbitrary-path
 * read primitive. Listing only; this handler never writes, moves, or
 * deletes anything.
 */
function approvedPaths(): string[] {
  return (process.env.OWNER_BRIDGE_APPROVED_PATHS ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

async function listFolder(root: string) {
  const out: Array<{ path: string; size: number; hash: string; mtime: string }> = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return out; // unreadable/missing approved folder — skip, don't fail the request
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(root, entry.name);
    const bytes = await readFile(full);
    const info = await stat(full);
    out.push({
      path: full,
      size: info.size,
      hash: createHash("sha256").update(bytes).digest("hex"),
      mtime: info.mtime.toISOString(),
    });
  }
  return out;
}

export async function GET(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isOwnerClerkId(userId)) {
    return NextResponse.json({ error: "Forbidden — owner access required" }, { status: 403 });
  }

  const paths = approvedPaths();
  const files = (await Promise.all(paths.map(listFolder))).flat();

  return NextResponse.json({ approvedPaths: paths, files });
}
