import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { Supermemory } from "supermemory";
import { supabaseAdmin } from "@/lib/supabase";
import { legacyListMemories } from "@/lib/brain/legacy-tenant-store";

/** A memories table row as returned by the actor RPC or direct select. */
type MemoryRow = {
  id: string;
  owner_id: string;
  project_id?: string | null;
  scope?: string | null;
  content: string;
  supermemory_id?: string | null;
  [key: string]: unknown;
};


function getSupermemory() {
  const key = process.env.SUPERMEMORY_API_KEY;
  if (!key) throw new Error("SUPERMEMORY_API_KEY is not configured");
  return new Supermemory({ apiKey: key });
}

function hasSupermemory() {
  return Boolean(process.env.SUPERMEMORY_API_KEY?.trim());
}

function getContainerTag(userId: string, scope?: string) {
  return scope ? `${userId}:${scope}` : userId;
}

export async function GET(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const q = searchParams.get("q") || "";
    const scope = searchParams.get("scope") || undefined;
    const limit = Math.min(Number(searchParams.get("limit")) || 20, 100);

    if (!q.trim()) {
      try {
        const listViaRpc = await legacyListMemories(supabaseAdmin, userId, {
          scope: scope ?? null,
          limit,
          includeSuperseded: true,
        });
        if (listViaRpc.handled) {
          if (listViaRpc.error) {
            return NextResponse.json({
              memories: [],
              count: 0,
              source: "supabase",
              warning: "Memory table not initialized",
            });
          }
          const rows = listViaRpc.data ?? [];
          return NextResponse.json({ memories: rows, count: rows.length, source: "supabase" });
        }
        const { data, error } = await supabaseAdmin
          .from("memories")
          .select("*")
          .eq("owner_id", userId)
          .order("created_at", { ascending: false })
          .limit(limit);
        if (error) {
          return NextResponse.json({
            memories: [],
            count: 0,
            source: "supabase",
            warning: "Memory table not initialized",
          });
        }
        return NextResponse.json({ memories: data || [], count: (data || []).length, source: "supabase" });
      } catch {
        return NextResponse.json({
          memories: [],
          count: 0,
          source: "none",
          warning: "Memory storage not configured",
        });
      }
    }

    let rawHits: unknown[] = [];
    let supermemoryError: string | null = null;
    let memories: unknown[] = [];
    let source = hasSupermemory() ? "supermemory+supabase" : "supabase";

    if (hasSupermemory()) {
      try {
        const results = (await getSupermemory().search.memories({
          q,
          containerTag: getContainerTag(userId, scope),
          limit,
        })) as { memories?: unknown[]; results?: unknown[] };
        rawHits = results.memories || results.results || [];
      } catch (err) {
        supermemoryError = err instanceof Error ? err.message : "Supermemory search failed";
        source = "supabase";
      }
    }

    const supabaseIds = rawHits
      .map((hit: unknown) => {
        if (!hit || typeof hit !== "object") return null;
        const h = hit as Record<string, unknown>;
        const metadata = h.metadata as Record<string, unknown> | undefined;
        return (metadata?.supabaseMemoryId as string) || null;
      })
      .filter(Boolean) as string[];

    if (supabaseIds.length) {
      const idsViaRpc = await legacyListMemories(supabaseAdmin, userId, {
        ids: supabaseIds,
        includeSuperseded: true,
        limit: Math.min(Math.max(limit, supabaseIds.length), 1000),
      });
      if (idsViaRpc.handled) {
        if (!idsViaRpc.error) memories = idsViaRpc.data ?? [];
      } else {
        const { data, error } = await supabaseAdmin
          .from("memories")
          .select("*")
          .in("id", supabaseIds)
          .eq("owner_id", userId);
        if (!error) memories = data || [];
      }
    }

    // Fallback: if Supermemory is missing, failed, or returned no matches,
    // search Supabase content directly and then fall back to recent memories.
    if (!memories.length) {
      source = "supabase";
      const textViaRpc = await legacyListMemories(supabaseAdmin, userId, {
        query: q,
        scope: scope ?? null,
        limit,
        includeSuperseded: true,
      });
      let textMatches: MemoryRow[] | null = null;
      let textError: { message?: string } | null = null;
      if (textViaRpc.handled) {
        textMatches = textViaRpc.error ? null : (textViaRpc.data as MemoryRow[] | null);
        textError = textViaRpc.error;
      } else {
        const direct = await supabaseAdmin
          .from("memories")
          .select("*")
          .eq("owner_id", userId)
          .ilike("content", `%${q}%`)
          .order("created_at", { ascending: false })
          .limit(limit);
        textMatches = direct.data as MemoryRow[] | null;
        textError = direct.error;
      }
      const textResults = textError
        ? []
        : (textMatches || []).filter((m) => (scope ? m.scope === scope : true));

      if (textResults.length) {
        memories = textResults;
      } else {
        const recentViaRpc = await legacyListMemories(supabaseAdmin, userId, {
          scope: scope ?? null,
          limit,
          includeSuperseded: true,
        });
        let recent: MemoryRow[] | null = null;
        let recentError: { message?: string } | null = null;
        if (recentViaRpc.handled) {
          recent = recentViaRpc.error ? null : (recentViaRpc.data as MemoryRow[] | null);
          recentError = recentViaRpc.error;
        } else {
          const direct = await supabaseAdmin
            .from("memories")
            .select("*")
            .eq("owner_id", userId)
            .order("created_at", { ascending: false })
            .limit(limit);
          recent = direct.data as MemoryRow[] | null;
          recentError = direct.error;
        }
        memories = recentError
          ? []
          : (recent || []).filter((m) => (scope ? m.scope === scope : true));
      }
    }

    return NextResponse.json({
      query: q,
      memories,
      hits: rawHits,
      count: memories.length,
      supermemoryError,
      source,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Search failed";
    // Return 200 with empty results instead of 500 — DB may not be configured
    return NextResponse.json({
      query: "",
      memories: [],
      hits: [],
      count: 0,
      source: "none",
      error: message,
      warning: "Memory storage not configured",
    });
  }
}
