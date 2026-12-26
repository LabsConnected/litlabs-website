import { Supermemory } from "supermemory";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase";
import { withRateLimit } from "@/lib/rate-limiter";
import { persistMemory, resolveSupermemoryContainerTag, containsSecrets } from "@/lib/studio/memory-service";
import { getOrCreateGlobalLittProject } from "@/lib/studio/global-litt-project";
import type { MemoryType } from "@/lib/studio/types";
import {
  legacyGetMemory,
  legacyUpdateMemory,
  legacyDeleteMemory,
  legacyListMemories,
} from "@/lib/brain/legacy-tenant-store";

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
  if (!key) {
    throw new Error("SUPERMEMORY_API_KEY is not configured");
  }
  return new Supermemory({ apiKey: key });
}

function hasSupermemory() {
  return Boolean(process.env.SUPERMEMORY_API_KEY?.trim());
}

function getContainerTag(userId: string | null, scope?: string) {
  if (!userId) return "anonymous";
  return scope ? `${userId}:${scope}` : userId;
}

type MemoryScope = "profile" | "preference" | "agent" | "project" | "conversation" | "temporary";

const VALID_SCOPES: MemoryScope[] = [
  "profile",
  "preference",
  "agent",
  "project",
  "conversation",
  "temporary",
];

function normalizeScope(scope?: string): MemoryScope {
  return VALID_SCOPES.includes(scope as MemoryScope) ? (scope as MemoryScope) : "profile";
}

// Brain V1 Slice 1 write-path consolidation: this route's `scope` taxonomy
// (visibility/retention) and memory-service.ts's `MemoryType` taxonomy
// (content category) aren't a clean 1:1 mapping — this is a documented
// judgment call, not a guess buried in code. The original `scope` value is
// still written verbatim to the `scope` column (see extraColumns below), so
// no information is lost; this mapping only picks which of
// recallMemories()'s SHARED vs CONVERSATION-SCOPED buckets a legacy-route
// write falls into.
function scopeToMemoryType(scope: MemoryScope): MemoryType {
  switch (scope) {
    case "conversation":
      return "conversation_summary";
    case "project":
      return "project_fact";
    case "preference":
    case "profile":
      return "user_preference";
    case "agent":
    case "temporary":
    default:
      return "agent_note";
  }
}

async function postHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { content, scope, metadata, agentId, reason } = await req.json();

    if (!content || typeof content !== "string") {
      return NextResponse.json({ error: "content is required" }, { status: 400 });
    }
    if (content.length > 50_000) {
      return NextResponse.json({ error: "content is too large (50,000 character limit)" }, { status: 400 });
    }
    if (agentId !== undefined && (typeof agentId !== "string" || agentId.length > 200)) {
      return NextResponse.json({ error: "agentId must be a string under 200 characters" }, { status: 400 });
    }
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 2000)) {
      return NextResponse.json({ error: "reason must be a string under 2000 characters" }, { status: 400 });
    }
    // metadata is fully caller-controlled and flows straight into
    // scanForSecrets()'s recursive walk — bound its shape and size here,
    // at the edge, rather than relying solely on the scanner's internal
    // depth/node caps to fail safely on an oversized or malformed body.
    if (metadata !== undefined) {
      if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
        return NextResponse.json({ error: "metadata must be a plain object" }, { status: 400 });
      }
      if (JSON.stringify(metadata).length > 20_000) {
        return NextResponse.json({ error: "metadata is too large (20KB limit)" }, { status: 400 });
      }
    }

    const normalizedScope = normalizeScope(scope);

    // Brain V1 Slice 1 write-path consolidation: this route used to insert
    // directly with its own column shape (scope/source/reason/confidence/
    // agent_id), a second write path into the same `memories` table that
    // memory-service.ts's persistMemory() also writes to. Every write now
    // goes through persistMemory — the one place secret-scanning, dedupe,
    // and supersede discipline live — while the original request/response
    // shape below is unchanged for existing callers.
    //
    // This does NOT accept a projectId from the request body. An earlier
    // version of this change did (as unused, speculative forward-compat),
    // and automated review correctly flagged it as an IDOR: nothing
    // verified the caller actually owned that project, so any authenticated
    // user could have scoped a write into someone else's project. No
    // caller in this repo sends one anyway (checked) — removing the
    // acceptance entirely is simpler and safer than adding an ownership
    // check for a parameter nothing needs yet. Every write through this
    // route resolves to the caller's own Global LiTT system project, the
    // same "no specific project" home used elsewhere in Studio.
    const { project, error: projectError } = await getOrCreateGlobalLittProject(userId);
    if (projectError || !project) {
      return NextResponse.json({ error: projectError ?? "Could not resolve a project for this memory" }, { status: 500 });
    }
    const resolvedProjectId = project.id;

    const result = await persistMemory(content, userId, resolvedProjectId, {
      memoryType: scopeToMemoryType(normalizedScope),
      metadata,
      skipLengthFilter: true, // this route never had a short-content filter — don't introduce one now
      extraColumns: {
        agent_id: agentId || null,
        scope: normalizedScope,
        source: metadata?.source || "studio",
        source_id: metadata?.sourceId || null,
        reason: reason || metadata?.reason || null,
        confidence: metadata?.confidence ?? 1.0,
      },
    });

    if (result.blocked) {
      return NextResponse.json({ error: result.error ?? "Content was not stored" }, { status: 400 });
    }
    if (!result.id) {
      return NextResponse.json({ error: result.error ?? "Failed to create memory record" }, { status: 500 });
    }

    const rpcRecord = await legacyGetMemory(supabaseAdmin, userId, result.id);
    if (rpcRecord.handled) {
      if (rpcRecord.error || !rpcRecord.data) {
        return NextResponse.json(
          { error: rpcRecord.error?.message ?? "Memory was written but could not be re-read" },
          { status: 500 },
        );
      }
      return NextResponse.json({ memory: rpcRecord.data, supermemory: null });
    }

    const { data: record, error: fetchError } = await supabaseAdmin
      .from("memories")
      .select("*")
      .eq("id", result.id)
      .single();

    if (fetchError || !record) {
      return NextResponse.json({ error: fetchError?.message ?? "Memory was written but could not be re-read" }, { status: 500 });
    }

    return NextResponse.json({ memory: record, supermemory: null });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to add memory";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function getHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const query = searchParams.get("q") || "";
    const scope = searchParams.get("scope") || undefined;
    const limit = Math.min(Number(searchParams.get("limit")) || 20, 100);
    const normalizedScope = scope ? normalizeScope(scope) : undefined;

    // Health check / recent list: return Supabase memories when no semantic query is provided.
    if (!query.trim()) {
      try {
        const listViaRpc = await legacyListMemories(supabaseAdmin, userId, {
          scope: normalizedScope ?? null,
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
          return NextResponse.json({
            memories: rows,
            count: rows.length,
            source: "supabase",
          });
        }
        let db = supabaseAdmin
          .from("memories")
          .select("*")
          .eq("owner_id", userId)
          .order("created_at", { ascending: false })
          .limit(limit);
        if (normalizedScope) db = db.eq("scope", normalizedScope);
        const { data, error } = await db;
        if (error) {
          // Table might not exist yet — return empty instead of 500
          return NextResponse.json({
            memories: [],
            count: 0,
            source: "supabase",
            warning: "Memory table not initialized",
          });
        }

        return NextResponse.json({
          memories: data || [],
          count: (data || []).length,
          source: "supabase",
        });
      } catch {
        // DB not configured or table missing — return empty so connector shows green
        return NextResponse.json({
          memories: [],
          count: 0,
          source: "none",
          warning: "Memory storage not configured",
        });
      }
    }

    // Semantic search via Supermemory, then enrich with Supabase records.
    const containerTag = getContainerTag(userId, normalizedScope);
    let supermemoryResults: { memories?: unknown[]; results?: unknown[] } = {};
    let supermemoryError: string | null = null;
    let source = hasSupermemory() ? "supermemory+supabase" : "supabase";
    if (hasSupermemory()) {
      try {
        supermemoryResults = (await getSupermemory().search.memories({
          q: query,
          containerTag,
          limit,
        })) as { memories?: unknown[]; results?: unknown[] };
      } catch (err) {
        supermemoryError = err instanceof Error ? err.message : "Supermemory search failed";
        source = "supabase";
      }
    }

    const rawHits = supermemoryResults.memories || supermemoryResults.results || [];
    const supabaseIds = rawHits
      .map((hit: unknown) => {
        if (!hit || typeof hit !== "object") return null;
        const h = hit as Record<string, unknown>;
        const metadata = h.metadata as Record<string, unknown> | undefined;
        return (metadata?.supabaseMemoryId as string) || null;
      })
      .filter(Boolean) as string[];

    let memories: unknown[] = [];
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

    // Fallback: if Supermemory is unconfigured, failed, or returned no matches,
    // search Supabase content directly and then fall back to recent memories.
    if (!memories.length) {
      source = "supabase";
      const textViaRpc = await legacyListMemories(supabaseAdmin, userId, {
        query,
        scope: normalizedScope ?? null,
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
          .ilike("content", `%${query}%`)
          .order("created_at", { ascending: false })
          .limit(limit);
        textMatches = direct.data as MemoryRow[] | null;
        textError = direct.error;
      }
      const textResults = textError
        ? []
        : (textMatches || []).filter((m) => (normalizedScope ? m.scope === normalizedScope : true));

      if (textResults.length) {
        memories = textResults;
      } else {
        const recentViaRpc = await legacyListMemories(supabaseAdmin, userId, {
          scope: normalizedScope ?? null,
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
          : (recent || []).filter((m) => (normalizedScope ? m.scope === normalizedScope : true));
      }
    }

    return NextResponse.json({
      query,
      memories,
      hits: rawHits,
      count: memories.length,
      supermemoryError,
      source,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to search memories";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function deleteHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await req.json();

    if (!id) {
      return NextResponse.json({ error: "id is required" }, { status: 400 });
    }

    // Resolve the Supabase memory first.
    const rpcRecord = await legacyGetMemory(supabaseAdmin, userId, id);
    let record: MemoryRow;
    if (rpcRecord.handled) {
      if (rpcRecord.error || !rpcRecord.data) {
        return NextResponse.json({ error: "Memory not found" }, { status: 404 });
      }
      record = rpcRecord.data as unknown as MemoryRow;
    } else {
      const { data, error: fetchError } = await supabaseAdmin
        .from("memories")
        .select("*")
        .eq("id", id)
        .eq("owner_id", userId)
        .single();
      if (fetchError || !data) {
        return NextResponse.json({ error: "Memory not found" }, { status: 404 });
      }
      record = data as MemoryRow;
    }

    // Derive the tag this row was actually indexed under — not from the
    // scope in this request, which may not match how the row was written.
    const containerTag = resolveSupermemoryContainerTag(record);

    // Best-effort delete from Supermemory. Gate on "Supermemory is
    // configured", not on "we happen to have a stored id" — a row without
    // one (e.g. synced before supermemory_id capture existed) must still
    // get a cleanup attempt, not a silent skip that still reports success.
    //
    // record.supermemory_id is a Documents.add() document id (checked
    // against the installed SDK's own .d.ts) — the correct, reliable way
    // to remove it is documents.delete(id), by that same id. It is NOT the
    // "memory entry" id that memories.forget()'s `id` param expects, so it
    // must never be passed there. Only when no document id was ever
    // captured (legacy rows) does this fall back to forget()'s content-only
    // exact match, which is best-effort rather than a guaranteed hit.
    let supermemoryWarning: string | null = null;
    if (hasSupermemory()) {
      try {
        if (record.supermemory_id) {
          await getSupermemory().documents.delete(record.supermemory_id);
        } else {
          await getSupermemory().memories.forget({ containerTag, content: record.content });
        }
      } catch (err) {
        // Log the real error server-side only — never reflect an upstream
        // SDK error's raw message back to the client.
        console.error("[memory:delete] Supermemory removal failed:", {
          memoryId: record.id,
          errorName: err instanceof Error ? err.name : "unknown",
        });
        supermemoryWarning = "Deleted from primary storage, but the external index entry could not be removed.";
      }
    }

    // Delete from Supabase (source of truth).
    const deleteViaRpc = await legacyDeleteMemory(supabaseAdmin, userId, id);
    if (deleteViaRpc.handled) {
      if (deleteViaRpc.error) {
        return NextResponse.json({ error: deleteViaRpc.error.message ?? "Delete failed" }, { status: 500 });
      }
    } else {
      const { error } = await supabaseAdmin.from("memories").delete().eq("id", id).eq("owner_id", userId);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ deleted: id, supermemoryWarning });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to forget memory";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function patchHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { id, newContent } = await req.json();

    if (!id || !newContent || typeof newContent !== "string") {
      return NextResponse.json({ error: "id and newContent are required" }, { status: 400 });
    }
    if (newContent.length > 50_000) {
      return NextResponse.json({ error: "newContent is too large (50,000 character limit)" }, { status: 400 });
    }

    // Secrets never enter the Brain applies to every write path, including
    // an update to existing content — POST already enforced this; PATCH did
    // not (caught by automated review), which meant a secret could reach
    // storage by writing innocuous content first and then patching it in.
    if (containsSecrets(newContent)) {
      return NextResponse.json({ error: "Content contains secrets and was not stored" }, { status: 400 });
    }

    const rpcRecord = await legacyGetMemory(supabaseAdmin, userId, id);
    let record: MemoryRow;
    if (rpcRecord.handled) {
      if (rpcRecord.error || !rpcRecord.data) {
        return NextResponse.json({ error: "Memory not found" }, { status: 404 });
      }
      record = rpcRecord.data as unknown as MemoryRow;
    } else {
      const { data, error: fetchError } = await supabaseAdmin
        .from("memories")
        .select("*")
        .eq("id", id)
        .eq("owner_id", userId)
        .single();
      if (fetchError || !data) {
        return NextResponse.json({ error: "Memory not found" }, { status: 404 });
      }
      record = data as MemoryRow;
    }

    const containerTag = resolveSupermemoryContainerTag(record);

    // Best-effort update in Supermemory — same document-id-vs-memory-id and
    // fail-open/info-leak fixes as DELETE.
    let supermemoryWarning: string | null = null;
    if (hasSupermemory()) {
      try {
        if (record.supermemory_id) {
          await getSupermemory().documents.update(record.supermemory_id, { content: newContent });
        } else {
          await getSupermemory().memories.updateMemory({ containerTag, content: record.content, newContent });
        }
      } catch (err) {
        console.error("[memory:patch] Supermemory update failed:", {
          memoryId: record.id,
          errorName: err instanceof Error ? err.name : "unknown",
        });
        supermemoryWarning = "Updated in primary storage, but the external index entry could not be updated.";
      }
    }

    const patch = {
      content: newContent,
      sync_status: "synced",
      updated_at: new Date().toISOString(),
    };
    const updateViaRpc = await legacyUpdateMemory(supabaseAdmin, userId, id, patch);
    if (updateViaRpc.handled) {
      if (updateViaRpc.error) {
        return NextResponse.json(
          { error: updateViaRpc.error.message ?? "Update failed" },
          { status: 500 },
        );
      }
      return NextResponse.json({ memory: updateViaRpc.data, supermemoryWarning });
    }

    const { data, error } = await supabaseAdmin
      .from("memories")
      .update(patch)
      .eq("id", id)
      .eq("owner_id", userId)
      .select()
      .single();

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    return NextResponse.json({ memory: data, supermemoryWarning });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to update memory";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const POST = withRateLimit(postHandler, 30, 60);
export const GET = withRateLimit(getHandler, 60, 60);
export const DELETE = withRateLimit(deleteHandler, 20, 60);
export const PATCH = withRateLimit(patchHandler, 30, 60);
