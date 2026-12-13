import { NextRequest, NextResponse } from "next/server";
import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";
import { withRateLimit } from "@/lib/rate-limiter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/discover/showcase
 * Publish -> Discover: every ready, URL-verified deployment is a showcase
 * card automatically. No fake projects: cards derive only from real
 * deployment + project rows; like/save/share counts come from the matching
 * public feed post when one exists.
 */
async function getHandler(_req: NextRequest) {
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ items: [], connected: false });
  }
  const sb = getAdminSupabase();
  const { data: deployments, error } = await sb
    .from("user_project_deployments")
    .select("id,user_id,project_id,public_url,created_at,updated_at")
    .eq("status", "ready")
    .eq("url_verified", true)
    .not("public_url", "is", null)
    .order("created_at", { ascending: false })
    .limit(120);
  if (error || !deployments) return NextResponse.json({ items: [], connected: true });

  const latest = new Map<string, (typeof deployments)[number]>();
  for (const d of deployments) if (!latest.has(d.project_id)) latest.set(d.project_id, d);
  const rows = [...latest.values()].slice(0, 60);
  if (rows.length === 0) return NextResponse.json({ items: [], connected: true });

  const projectIds = rows.map((r) => r.project_id);
  const ownerIds = [...new Set(rows.map((r) => r.user_id))];
  const [{ data: projects }, { data: users }, { data: posts }] = await Promise.all([
    sb.from("studio_projects").select("id,name,template_id,framework,updated_at").in("id", projectIds),
    sb.from("users").select("clerk_id,name,username,avatar_url").in("clerk_id", ownerIds),
    sb.from("posts").select("id,project_ref,likes_count,saves_count,shares_count").eq("post_type", "project").eq("visibility", "public").limit(300),
  ]);
  const projectById = new Map((projects ?? []).map((p) => [p.id, p]));
  const userByClerk = new Map((users ?? []).map((u) => [u.clerk_id, u]));
  const postByProject = new Map<string, { id: string; likes: number; saves: number; shares: number }>();
  for (const post of posts ?? []) {
    try {
      const ref = JSON.parse(post.project_ref ?? "{}") as { projectId?: string };
      if (ref.projectId && projectIds.includes(ref.projectId) && !postByProject.has(ref.projectId)) {
        postByProject.set(ref.projectId, {
          id: post.id,
          likes: post.likes_count ?? 0,
          saves: post.saves_count ?? 0,
          shares: post.shares_count ?? 0,
        });
      }
    } catch { /* malformed ref never becomes a card action */ }
  }

  const localRe = /spring lake|grand haven|muskegon|holland/i;
  const items = rows.flatMap((d) => {
    const project = projectById.get(d.project_id);
    if (!project || !d.public_url) return [];
    const creator = userByClerk.get(d.user_id);
    const post = postByProject.get(d.project_id) ?? null;
    return [{
      projectId: d.project_id,
      title: project.name,
      url: d.public_url,
      category: project.framework || project.template_id || "website",
      local: localRe.test(project.name),
      publishedAt: d.created_at,
      creator: {
        name: creator?.name || creator?.username || "LiTT creator",
        username: creator?.username ?? null,
        avatarUrl: creator?.avatar_url ?? null,
      },
      postId: post?.id ?? null,
      counts: { likes: post?.likes ?? 0, saves: post?.saves ?? 0, shares: post?.shares ?? 0 },
    }];
  });
  return NextResponse.json({ items, connected: true }, { headers: { "Cache-Control": "private, no-store" } });
}

export const GET = withRateLimit(getHandler, 100, 60);
