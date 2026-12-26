import { supabaseAdmin } from "@/lib/supabase";
import {
  legacyListMemories,
  legacyUpsertMemory,
  legacySupersedeMemory,
  legacyUpdateMemory,
} from "@/lib/brain/legacy-tenant-store";
import type { AgentSlug, MemoryType } from "./types";

// Schema drift cache: agent_mode column may not exist yet if migration
// 20260805000000_litt_agent_identity.sql hasn't been applied. Once we detect
// the column is missing, we skip mode-scoped filtering for the rest of the
// process lifetime. Reset to false after applying the migration + redeploy.
let agentModeColumnExists = true;

export interface MemoryRecord {
  id: string;
  owner_id: string;
  project_id: string | null;
  conversation_id: string | null;
  agent_slug: AgentSlug | null;
  memory_type: MemoryType | null;
  dedupe_key: string | null;
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  decided_at?: string | null;
  scope_statement?: string | null;
  superseded_by?: string | null;
}

const SECRET_PATTERNS = [
  /(?:sk|pk)_(?:live|test)_[a-zA-Z0-9]{20,}/i,
  /gh[pousr]_[A-Za-z0-9]{36,}/i,
  /github_pat_[A-Za-z0-9_]{82,}/i,
  /AIza[a-zA-Z0-9_\-]{35}/i,
  // Bounded segment lengths, not an unbounded `+` — this caps the cost of
  // an attempted match at each starting position to a constant instead of
  // scaling with the full string length. (A left-boundary lookbehind was
  // tried first and reverted: it blocks real matches like `jwt_eyJ...` or
  // `x-eyJ...`, where the character immediately before "eyJ" is itself
  // alphanumeric/`_`/`-` — a genuine coverage regression, not just a
  // theoretical one, since JWTs are routinely embedded right after a
  // variable-name or header-name prefix.)
  /eyJ[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{10,2048}/i,
  /xox[baprs]-[a-zA-Z0-9-]+/i,
  /\b(?:password|passwd|pwd|secret|token|api_key|apikey|private_key)\s*[:=]\s*\S+/i,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i,
  // Bounded gaps ({0,40} chars, not `\n`), not `.*` — an unbounded wildcard
  // chained three times is a ReDoS surface against a long, adversarial,
  // no-match string (this runs against every string leaf scanForSecrets
  // visits, so it's reachable with caller-controlled metadata). {0,3} was
  // tried first and was too narrow (missed parenthesised/prose forms with
  // punctuation outside \s_-); {0,40} keeps the original "any text between
  // the words" coverage while still being bounded, not unbounded.
  /supabase[^\n]{0,40}service[^\n]{0,20}role[^\n]{0,20}key/i,
  // Value-shape check for the current Supabase secret-key format, so
  // detection doesn't depend solely on the words "service role key"
  // appearing nearby.
  /sb_secret_[A-Za-z0-9_-]{20,}/i,
  /NEXT_PUBLIC_SUPABASE_ANON_KEY/i,
  /CLERK_SECRET_KEY/i,
  /STRIPE_SECRET_KEY/i,
];

export function containsSecrets(content: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(content));
}

// Credential-indicating word segments, matched against a NORMALIZED key
// name (camelCase/snake_case/kebab-case/acronyms and fully-merged compounds
// all reduced to lowercase words), never against a concatenated "key: value"
// string — that only ever matched a bare, correctly-bounded keyword
// ("password" matched, "dbPassword" or "access_token" never could, since
// regex `\b` word boundaries don't split camelCase). Multi-word terms are
// listed as the words in order; single words (including merged compounds
// like "apikey") match if present anywhere in the normalized word list.
const CREDENTIAL_KEY_TERMS: Array<string[]> = [
  ["password"], ["passwords"], ["passwd"], ["pwd"], ["secret"], ["secrets"], ["token"], ["tokens"],
  ["credential"], ["credentials"],
  ["api", "key"], ["apikey"],
  ["private", "key"], ["privatekey"],
  ["access", "key"], ["accesskey"],
  ["access", "token"], ["accesstoken"],
  ["client", "secret"], ["clientsecret"],
  ["secret", "key"], ["secretkey"],
  ["auth", "token"], ["authtoken"],
];

// Explicit exceptions: a normalized key that would otherwise match a term
// above (e.g. "tokens" matches ["tokens"]) but is benign in ordinary usage.
const CREDENTIAL_KEY_ALLOWLIST = new Set([
  "token count", "token limit", "token usage", "max tokens", "max token", "token budget",
]);

function normalizeKeyWords(key: string): string[] {
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // acronym boundary: "APIKey" -> "API Key"
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // camelCase boundary: "dbPassword" -> "db Password"
    .replace(/[^A-Za-z0-9]+/g, " ") // any non-alphanumeric separator (_, -, ., space, ...)
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Is this field name itself shaped like something that holds a credential? */
export function isCredentialKey(key: string): boolean {
  const words = normalizeKeyWords(key);
  const normalized = words.join(" ");
  if (CREDENTIAL_KEY_ALLOWLIST.has(normalized)) return false;
  return CREDENTIAL_KEY_TERMS.some((term) => {
    if (term.length === 1) return words.includes(term[0]);
    for (let i = 0; i + term.length <= words.length; i++) {
      if (term.every((w, j) => words[i + j] === w)) return true;
    }
    return false;
  });
}

const SCAN_MAX_DEPTH = 12;
const SCAN_MAX_NODES = 2000;
// Generous enough for any realistic single field (a long conversation
// summary, a decision's scope statement) while still bounding the cost of
// running SECRET_PATTERNS' regexes against any one string.
const SCAN_MAX_STRING_LENGTH = 50_000;

/**
 * Generic, recursive secret scan over an entire payload. Every field added
 * to what persistMemory writes is covered automatically — no per-field list
 * to fall out of date, and no reliance on a leaf's IMMEDIATE key alone (a
 * value nested inside an array or sub-object under a credential-named key —
 * `{password: ["hunter2"]}`, `{password: {value: "hunter2"}}` — is still
 * caught via that ancestor, not just a direct parent).
 *
 * Two independent signals:
 *   1. Value shape — does the string itself look like a token (Stripe key,
 *      JWT, GitHub PAT, ...), regardless of what it's named. `containsSecrets()`.
 *   2. Key name — is any key on the path to this leaf shaped like a
 *      credential field, in which case any non-empty primitive leaf under
 *      it is sensitive regardless of its own shape. `isCredentialKey()`.
 *      Classified once per key on descent via a boolean carried down the
 *      recursion, not re-tested against every ancestor at every leaf — an
 *      earlier version accumulated the full ancestor-key array and
 *      re-scanned all of it per leaf, which is quadratic in a deep or wide
 *      caller-controlled object (metadata is fully caller-controlled).
 *
 * `metadata` can be attacker-shaped (arbitrary depth/width from an HTTP
 * body), so traversal is bounded: past SCAN_MAX_DEPTH or SCAN_MAX_NODES
 * this fails CLOSED (treated as containing a secret) rather than silently
 * scanning only part of the structure and reporting clean.
 */
export function scanForSecrets(value: unknown): boolean {
  let nodeCount = 0;

  function walk(v: unknown, depth: number, underCredentialKey: boolean): boolean {
    nodeCount++;
    if (depth > SCAN_MAX_DEPTH || nodeCount > SCAN_MAX_NODES) return true;

    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      const text = String(v);
      if (text === "") return false;
      // Fail closed on a pathologically long single string rather than
      // run regex matching against it — bounds per-leaf cost in addition
      // to the overall node/depth caps above.
      if (text.length > SCAN_MAX_STRING_LENGTH) return true;
      if (typeof v === "string" && containsSecrets(text)) return true;
      return underCredentialKey;
    }
    if (Array.isArray(v)) {
      return v.some((item) => walk(item, depth + 1, underCredentialKey));
    }
    if (v && typeof v === "object") {
      return Object.entries(v as Record<string, unknown>).some(([k, val]) => {
        if (containsSecrets(k)) return true;
        return walk(val, depth + 1, underCredentialKey || isCredentialKey(k));
      });
    }
    return false;
  }

  return walk(value, 0, false);
}

function normalizeDedupeKey(content: string): string {
  return content
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

function hasSupermemory(): boolean {
  return Boolean(process.env.SUPERMEMORY_API_KEY?.trim());
}

async function getSupermemory() {
  const key = process.env.SUPERMEMORY_API_KEY;
  if (!key) throw new Error("SUPERMEMORY_API_KEY is not configured");
  const { Supermemory } = await import("supermemory");
  return new Supermemory({ apiKey: key });
}

/**
 * Recall memories scoped by owner_id, project_id, and optionally agent_slug.
 *
 * MEMORY ISOLATION RULES:
 * - user_preference and project_fact memories are shared across conversations
 *   within the same project (scoped by owner_id + project_id).
 * - conversation_summary and agent_note memories are scoped by conversation_id
 *   — they never leak from one conversation to another.
 * - agent_mode further scopes the retrieval — Spark mode memories don't
 *   leak into Standard mode and vice versa.
 *
 * Never returns memories from a different project.
 * Falls back to Supabase text search when Supermemory is unavailable.
 */
async function recallMemoriesViaRpc(
  query: string,
  ownerId: string,
  projectId: string,
  options: {
    agentSlug?: AgentSlug;
    memoryNamespace?: string;
    conversationId?: string;
    agentMode?: string;
    limit?: number;
    includeSuperseded?: boolean;
    memoryTypes?: string[];
  },
): Promise<MemoryRecord[] | null> {
  const limit = options.limit ?? 5;
  const sharedTypes = options.memoryTypes ?? ["user_preference", "project_fact", "project_decision", "architecture", "workflow", "constraint"];
  const base = {
    projectId,
    agentSlug: options.agentSlug ?? null,
    agentMode: options.agentMode && agentModeColumnExists ? options.agentMode : null,
    memoryNamespace: options.memoryNamespace ?? null,
    includeSuperseded: options.includeSuperseded ?? false,
  };

  if (hasSupermemory()) {
    try {
      const sm = await getSupermemory();
      const containerTag = `user:${ownerId}:project:${projectId}`;
      const results = await sm.search.memories({ q: query, containerTag, limit });
      const hits = (results.results || []) as Array<{ metadata?: { supabaseMemoryId?: string } }>;
      const ids = hits.map((h) => h.metadata?.supabaseMemoryId).filter(Boolean) as string[];
      if (ids.length > 0) {
        const byId = await legacyListMemories(supabaseAdmin, ownerId, {
          projectId,
          agentSlug: options.agentSlug ?? null,
          includeSuperseded: options.includeSuperseded ?? false,
          ids,
          limit,
        });
        if (!byId.handled) return null;
        if (!byId.error && byId.data && byId.data.length > 0) {
          const rows = byId.data as unknown as MemoryRecord[];
          const filtered = options.memoryTypes
            ? rows.filter((r) => r.memory_type != null && options.memoryTypes!.includes(r.memory_type))
            : rows;
          if (filtered.length > 0) return filtered;
        }
      }
    } catch (err) {
      console.error("[memory:recall] Supermemory search failed:", err instanceof Error ? err.message : String(err));
    }
  }

  const sharedText = await legacyListMemories(supabaseAdmin, ownerId, {
    ...base,
    memoryTypes: sharedTypes,
    query,
    limit: options.memoryTypes ? limit : Math.ceil(limit / 2),
  });
  if (!sharedText.handled) return null;
  if (sharedText.error) {
    console.error("[memory:recall] Supabase shared text search error:", sharedText.error.message ?? "unknown");
  }
  const convBase = {
    ...base,
    conversationId: options.conversationId ?? null,
    conversationNull: !options.conversationId,
  };
  const convText = options.memoryTypes
    ? { handled: true, error: null, data: [] }
    : await legacyListMemories(supabaseAdmin, ownerId, {
        ...convBase,
        query,
        limit: Math.ceil(limit / 2),
      });
  if (!convText.handled) return null;
  if (convText.error) {
    console.error("[memory:recall] Supabase conversation text search error:", convText.error.message ?? "unknown");
  }

  const allResults = [
    ...((sharedText.data ?? []) as unknown as MemoryRecord[]),
    ...((convText.data ?? []) as unknown as MemoryRecord[]),
  ];
  const seen = new Set<string>();
  const deduped = allResults.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
  if (deduped.length > 0) return deduped.slice(0, limit);

  const recentShared = await legacyListMemories(supabaseAdmin, ownerId, {
    ...base,
    memoryTypes: sharedTypes,
    limit,
  });
  if (!recentShared.handled) return null;
  if (!recentShared.error && recentShared.data && recentShared.data.length > 0) {
    return recentShared.data as unknown as MemoryRecord[];
  }
  if (options.memoryTypes) return [];
  const recent = await legacyListMemories(supabaseAdmin, ownerId, { ...convBase, limit });
  if (!recent.handled) return null;
  if (recent.error) return [];
  return (recent.data ?? []) as unknown as MemoryRecord[];
}

export async function recallMemories(
  query: string,
  ownerId: string,
  projectId: string,
  options: {
    agentSlug?: AgentSlug;
    agentInstanceId?: string;
    memoryNamespace?: string;
    conversationId?: string;
    agentMode?: string;
    limit?: number;
    /** Include superseded decisions/facts (history view). Default: live-only. */
    includeSuperseded?: boolean;
    /** Restrict recall to these memory_type values (filter before limit). */
    memoryTypes?: string[];
  } = {},
): Promise<MemoryRecord[]> {
  const limit = options.limit ?? 5;

  const viaRpc = await recallMemoriesViaRpc(query, ownerId, projectId, options);
  if (viaRpc !== null) return viaRpc;

  // SHARED memories: user_preference and project_fact — scoped by owner + project only
  // These are the only memories that cross conversation boundaries.
  const sharedTypes = options.memoryTypes ?? ["user_preference", "project_fact", "project_decision", "architecture", "workflow", "constraint"];

  let sharedFilter = supabaseAdmin
    .from("memories")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("project_id", projectId)
    .in("memory_type", sharedTypes);

  // CONVERSATION-SCOPED memories: conversation_summary and agent_note
  // These are scoped by conversation_id — they never leak across conversations.
  let conversationFilter = supabaseAdmin
    .from("memories")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("project_id", projectId);
  if (options.memoryTypes) {
    conversationFilter = conversationFilter.in("memory_type", options.memoryTypes);
  }

  if (options.conversationId) {
    conversationFilter = conversationFilter.eq("conversation_id", options.conversationId);
  } else {
    // If no conversation ID, only return shared memories
    // Slice 1 residual fix: this used to search for a sentinel UUID here
    // while persistMemory() (below) defaults a missing conversationId to
    // real SQL `null` — the two never agreed, so conversation-scoped recall
    // without an explicit conversationId could never find what it wrote.
    // `.is(..., null)` is the correct way to match NULL in Postgres (a
    // plain `.eq(..., null)` generates `= NULL`, which never matches
    // anything) — no sentinel value needed on either side.
    conversationFilter = conversationFilter.is("conversation_id", null);
  }

  if (options.agentSlug) {
    sharedFilter = sharedFilter.eq("agent_slug", options.agentSlug);
    conversationFilter = conversationFilter.eq("agent_slug", options.agentSlug);
  }
  if (options.agentMode && agentModeColumnExists) {
    // Further scope by agent_mode to prevent Spark creative context from
    // leaking into Standard mode and vice versa.
    // If the column doesn't exist (schema drift), the query will fail with
    // 42703 and the error handler below will set agentModeColumnExists = false.
    sharedFilter = sharedFilter.eq("agent_mode", options.agentMode);
    conversationFilter = conversationFilter.eq("agent_mode", options.agentMode);
  }
  if (options.memoryNamespace) {
    sharedFilter = sharedFilter.eq("memory_namespace", options.memoryNamespace);
    conversationFilter = conversationFilter.eq("memory_namespace", options.memoryNamespace);
  }
  if (!options.includeSuperseded) {
    // Later rulings win — a superseded decision never answers a fresh question
    // unless history was explicitly requested.
    sharedFilter = sharedFilter.is("superseded_by", null);
    conversationFilter = conversationFilter.is("superseded_by", null);
  }

  // Try Supermemory first for semantic search
  if (hasSupermemory()) {
    try {
      const sm = await getSupermemory();
      const containerTag = `user:${ownerId}:project:${projectId}`;
      const results = await sm.search.memories({
        q: query,
        containerTag,
        limit,
      });
      const hits = (results.results || []) as Array<{ metadata?: { supabaseMemoryId?: string }; memory?: string; chunk?: string }>;
      const ids = hits
        .map((h) => h.metadata?.supabaseMemoryId)
        .filter(Boolean) as string[];

      if (ids.length > 0) {
        let idQuery = supabaseAdmin
          .from("memories")
          .select("*")
          .in("id", ids)
          .eq("owner_id", ownerId)
          .eq("project_id", projectId);
        if (options.agentSlug) {
          idQuery = idQuery.eq("agent_slug", options.agentSlug);
        }
        if (!options.includeSuperseded) {
          idQuery = idQuery.is("superseded_by", null);
        }
        const { data } = await idQuery.limit(limit);
        if (data && data.length > 0) {
          return data as unknown[] as MemoryRecord[];
        }
      }
    } catch (err) {
      console.error("[memory:recall] Supermemory search failed:", err instanceof Error ? err.message : String(err));
    }
  }

  // Fallback: Supabase text search
  // Search shared memories first, then conversation-scoped memories
  try {
    // Search shared memories (user_preference, project_fact, etc.)
    const sharedTextQuery = sharedFilter
      .ilike("content", `%${query}%`)
      .order("created_at", { ascending: false })
      .limit(Math.ceil(limit / 2));

    const { data: sharedData, error: sharedError } = await sharedTextQuery;
    if (sharedError) {
      if (sharedError.code === "42703") agentModeColumnExists = false;
      console.error("[memory:recall] Supabase shared text search error:", sharedError.message);
    }

    // Search conversation-scoped memories (conversation_summary, agent_note)
    const convTextQuery = conversationFilter
      .ilike("content", `%${query}%`)
      .order("created_at", { ascending: false })
      .limit(Math.ceil(limit / 2));

    const { data: convData, error: convError } = await convTextQuery;
    if (convError) {
      if (convError.code === "42703") agentModeColumnExists = false;
      console.error("[memory:recall] Supabase conversation text search error:", convError.message);
    }

    // Merge and deduplicate by id
    const allResults = [...(sharedData ?? []), ...(convData ?? [])];
    const seenIds = new Set<string>();
    const deduped = allResults.filter((r) => {
      const id = (r as { id: string }).id;
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    if (deduped.length > 0) {
      return deduped.slice(0, limit) as unknown[] as MemoryRecord[];
    }

    // Final fallback: recent shared memories for this project
    const { data: recentShared } = await sharedFilter
      .order("created_at", { ascending: false })
      .limit(limit);

    if (recentShared && recentShared.length > 0) {
      return recentShared as unknown[] as MemoryRecord[];
    }

    // Final fallback: recent conversation-scoped memories
    const { data: recent } = await conversationFilter
      .order("created_at", { ascending: false })
      .limit(limit);
    return (recent || []) as unknown[] as MemoryRecord[];
  } catch (err) {
    console.error("[memory:recall] Fallback search failed:", err instanceof Error ? err.message : String(err));
    return [];
  }
}

/**
 * Persist a memory with project scoping, agent slug, and dedupe.
 * Blocks content containing secrets.
 * Uses upsert on (owner_id, project_id, agent_slug, memory_type, dedupe_key).
 */
async function persistMemoryViaRpc(
  basePayload: Record<string, unknown>,
  content: string,
  ownerId: string,
  projectId: string,
  metadata: Record<string, unknown>,
  supersedesId: string | undefined,
): Promise<{ id: string | null; blocked: boolean; error: string | null; supersedeWarning?: string | null } | null> {
  const up = await legacyUpsertMemory(supabaseAdmin, ownerId, basePayload);
  if (!up.handled) return null;
  if (up.error || !up.data || typeof up.data.id !== "string") {
    const message = up.error?.message || "Insert failed";
    console.error("[memory:persist] Insert failed:", message);
    return { id: null, blocked: false, error: message };
  }
  const resultId = up.data.id as string;
  if (hasSupermemory()) {
    void syncToSupermemory(resultId, content, ownerId, projectId, metadata);
  }

  let supersedeWarning: string | null = null;
  if (supersedesId) {
    const sup = await legacySupersedeMemory(supabaseAdmin, ownerId, supersedesId, resultId);
    if (sup.handled) {
      if (sup.error) {
        supersedeWarning = `Decision recorded, but could not mark the prior ruling superseded: ${sup.error.message ?? "unknown error"}`;
        console.error("[memory:persist] Failed to mark prior decision superseded:", sup.error.message ?? "unknown error");
      } else if (sup.data === false) {
        supersedeWarning =
          "Decision recorded, but the prior ruling was not marked superseded — it may not exist, belong to a different owner, or have already been superseded by a concurrent write.";
        console.warn(`[memory:persist] Supersede lost a race or target was invalid: ${supersedesId}`);
      }
    } else {
      supersedeWarning = "Decision recorded, but the prior ruling could not be marked superseded (RPC unavailable).";
    }
  }
  return { id: resultId, blocked: false, error: null, supersedeWarning };
}

export async function persistMemory(
  content: string,
  ownerId: string,
  projectId: string,
  options: {
    agentSlug?: AgentSlug;
    agentInstanceId?: string;
    memoryNamespace?: string;
    conversationId?: string;
    memoryType?: MemoryType;
    metadata?: Record<string, unknown>;
    /** Decision discipline (Brain V1 Slice 1) — see captureDecision(). */
    decidedAt?: string;
    scopeStatement?: string;
    supersedesId?: string;
    /**
     * Skip the "trivially short exchange" filter below. An explicit, deliberate
     * write (a decision, a direct API call) must never be silently dropped just
     * because it's short — "No paid services." is 18 characters and must be
     * stored. Only opportunistic harvesting from casual chat should ever rely
     * on the length filter.
     */
    skipLengthFilter?: boolean;
    /**
     * Legacy write-path consolidation (Brain V1 Slice 1): extra columns a
     * caller needs populated on the same row, merged into the insert/upsert
     * payload. Used only by /api/memory/route.ts to keep writing its
     * pre-existing `scope`/`source`/`source_id`/`reason`/`confidence`/
     * `agent_id` columns — so existing readers of that API keep seeing the
     * same shape — while every write still goes through this one function's
     * secret-scanning, dedupe, and supersede logic. New code should use
     * `memoryType`/`metadata` instead of adding more extraColumns callers.
     */
    extraColumns?: Record<string, unknown>;
  } = {},
): Promise<{ id: string | null; blocked: boolean; error: string | null; supersedeWarning?: string | null }> {
  const agentSlug = options.agentSlug ?? null;
  const agentInstanceId = options.agentInstanceId ?? null;
  const memoryNamespace = options.memoryNamespace ?? null;
  const memoryType = options.memoryType ?? "agent_note";
  const dedupeKey = normalizeDedupeKey(content);
  const metadata = options.metadata ?? {};

  try {
    // Build the complete outgoing payload FIRST, then run one generic
    // secret scan over the whole thing — see scanForSecrets()'s comment for
    // why this replaced a list of named-field checks.
    const basePayload: Record<string, unknown> = {
      owner_id: ownerId,
      project_id: projectId,
      conversation_id: options.conversationId ?? null,
      agent_slug: agentSlug,
      memory_type: memoryType,
      dedupe_key: dedupeKey,
      content,
      metadata,
      sync_status: "pending",
    };
    if (agentInstanceId != null) basePayload.agent_instance_id = agentInstanceId;
    if (memoryNamespace != null) basePayload.memory_namespace = memoryNamespace;
    if (options.decidedAt != null) basePayload.decided_at = options.decidedAt;
    if (options.scopeStatement != null) basePayload.scope_statement = options.scopeStatement;
    if (options.extraColumns) {
      // Defense in depth: extraColumns is only ever called with a fixed,
      // hardcoded key set by its one current caller (route.ts), so this
      // isn't exploitable today — but Object.assign would silently let a
      // future caller override owner_id/project_id/content and bypass every
      // scoping/secret check above it runs through this same function.
      const PROTECTED_KEYS = new Set(["owner_id", "project_id", "content", "memory_type", "dedupe_key"]);
      for (const [key, value] of Object.entries(options.extraColumns)) {
        if (!PROTECTED_KEYS.has(key)) basePayload[key] = value;
      }
    }

    if (scanForSecrets(basePayload)) {
      console.warn(`[memory:persist] Blocked attempt to store content with secrets for user ${ownerId}`);
      return { id: null, blocked: true, error: "Content contains secrets and was not stored" };
    }

    // Selective extraction: skip trivially short exchanges (opportunistic
    // harvesting only). Must run AFTER the secret scan above, never before —
    // short content containing a secret ("key=sk_live_...") must still be
    // blocked, not silently waved through because it happens to be brief.
    if (!options.skipLengthFilter && content.trim().length < 50) {
      return { id: null, blocked: false, error: null };
    }

    const viaRpc = await persistMemoryViaRpc(
      basePayload,
      content,
      ownerId,
      projectId,
      metadata,
      options.supersedesId,
    );
    if (viaRpc) return viaRpc;

    // Try upsert by dedupe key
    const { data, error } = await supabaseAdmin
      .from("memories")
      .upsert(
        basePayload,
        {
          onConflict: "owner_id,project_id,agent_slug,memory_type,dedupe_key",
        },
      )
      .select()
      .single();

    let resultId: string | null = null;

    if (error || !data) {
      // If upsert failed (e.g., dedupe index doesn't exist yet), try plain insert
      const { data: insertData, error: insertError } = await supabaseAdmin
        .from("memories")
        .insert(basePayload)
        .select()
        .single();

      if (insertError || !insertData) {
        console.error("[memory:persist] Insert failed:", insertError?.message || "unknown");
        return { id: null, blocked: false, error: insertError?.message || "Insert failed" };
      }

      resultId = insertData.id;

      // Sync to Supermemory (non-blocking)
      if (hasSupermemory()) {
        void syncToSupermemory(insertData.id, content, ownerId, projectId, metadata);
      }
    } else {
      resultId = data.id;

      // Sync to Supermemory (non-blocking)
      if (hasSupermemory()) {
        void syncToSupermemory(data.id, content, ownerId, projectId, metadata);
      }
    }

    // Later rulings win; history stays readable. Mark the superseded record
    // as such — never silently overwritten or deleted, just no longer "live".
    //
    // NOT fully atomic with the insert/upsert above: these are two separate
    // round trips, not one transaction. If the process dies between them,
    // the new decision exists but the old one is never marked superseded —
    // recallMemories would then return BOTH as "live", which is wrong. True
    // atomicity needs a Postgres function wrapping both writes in one
    // transaction; that requires a live database to design and verify
    // safely and wasn't written blind here (see the Brain V1 ledger).
    //
    // What IS fixed here: a concurrent-write race on the SAME old record.
    // `.is("superseded_by", null)` makes this an optimistic-concurrency
    // update — it only succeeds if nothing else has already superseded this
    // record. Without it, two decisions racing to supersede the same prior
    // ruling would silently both "succeed" from the caller's point of view,
    // whichever wrote last winning with no detection that the other lost.
    let supersedeWarning: string | null = null;
    if (options.supersedesId && resultId) {
      const { data: supersedeData, error: supersedeError } = await supabaseAdmin
        .from("memories")
        .update({ superseded_by: resultId, updated_at: new Date().toISOString() })
        .eq("id", options.supersedesId)
        .eq("owner_id", ownerId)
        .is("superseded_by", null)
        .select("id");

      if (supersedeError) {
        supersedeWarning = `Decision recorded, but could not mark the prior ruling superseded: ${supersedeError.message}`;
        console.error("[memory:persist] Failed to mark prior decision superseded:", supersedeError.message);
      } else if (!supersedeData || supersedeData.length === 0) {
        supersedeWarning =
          "Decision recorded, but the prior ruling was not marked superseded — it may not exist, belong to a different owner, or have already been superseded by a concurrent write.";
        console.warn(`[memory:persist] Supersede lost a race or target was invalid: ${options.supersedesId}`);
      }
    }

    return { id: resultId, blocked: false, error: null, supersedeWarning };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[memory:persist] Unexpected error:", msg);
    return { id: null, blocked: false, error: msg };
  }
}

/**
 * Capture a decision or standing preference Larry (or another authorized
 * surface) states, with supersede discipline. This is the one write path for
 * decisions — callers never write `memory_type: "project_decision"` through
 * persistMemory directly, so capture logic (required scope statement, decided_at
 * default, bypassing the short-content filter) lives in exactly one place.
 */
export async function captureDecision(
  content: string,
  ownerId: string,
  projectId: string,
  options: {
    scopeStatement: string;
    decidedAt?: string;
    supersedesId?: string;
    agentSlug?: AgentSlug;
    conversationId?: string;
  },
): Promise<{ id: string | null; blocked: boolean; error: string | null; supersedeWarning?: string | null }> {
  return persistMemory(content, ownerId, projectId, {
    agentSlug: options.agentSlug,
    conversationId: options.conversationId,
    memoryType: "project_decision",
    decidedAt: options.decidedAt ?? new Date().toISOString(),
    scopeStatement: options.scopeStatement,
    supersedesId: options.supersedesId,
    skipLengthFilter: true,
  });
}

/**
 * sm.add() is Supermemory's Documents.add() under the hood (checked against
 * the installed SDK's own .d.ts files) — it returns a DOCUMENT id, not the
 * "memory entry" id that Memories.forget()/updateMemory() match on; those
 * are a different, server-derived id space the add() response never
 * exposes. Storing add()'s id and later passing it to forget({id: ...})
 * would silently fail to match anything.
 *
 * The SDK's own forget/updateMemory params document the real fix: both
 * accept `content` (exact match) "when you don't have the ID" — which is
 * always, here. So this id is kept only as a diagnostic/provenance pointer
 * to the source document, and DELETE/PATCH (route.ts) address Supermemory
 * by containerTag + content, never by this id.
 */
function extractSupermemoryId(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  const candidate = r.id || r.memoryId || r.memory_id || r.supermemoryId || r.externalId;
  return typeof candidate === "string" ? candidate : null;
}

/**
 * The container tag a row is actually indexed under in Supermemory. Rows
 * written through persistMemory/captureDecision use `user:{owner}:project:{project}`
 * (below); rows written by the pre-consolidation /api/memory POST handler
 * (Brain V1 Slice 1 — see route.ts) used `{owner}:{scope}` and never had a
 * project_id. Any caller that needs to address an existing row's Supermemory
 * entry (delete, update) must derive the tag from the row's own stored shape,
 * not from whatever the current request happens to pass — using the wrong
 * tag means the external index entry is silently never found.
 */
export function resolveSupermemoryContainerTag(record: {
  owner_id: string;
  project_id?: string | null;
  scope?: string | null;
}): string {
  if (record.project_id) {
    return `user:${record.owner_id}:project:${record.project_id}`;
  }
  return `${record.owner_id}:${record.scope ?? "profile"}`;
}

async function syncToSupermemory(
  memoryId: string,
  content: string,
  ownerId: string,
  projectId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    const sm = await getSupermemory();
    const containerTag = `user:${ownerId}:project:${projectId}`;
    const addResult = await sm.add({
      content,
      containerTag,
      metadata: {
        ...metadata,
        supabaseMemoryId: memoryId,
        ownerId,
        projectId,
      },
    });
    const supermemoryId = extractSupermemoryId(addResult);

    // Update sync status AND the external id — without the id, a later
    // delete/update of this row can never find its Supermemory counterpart.
    const viaRpc = await legacyUpdateMemory(supabaseAdmin, ownerId, memoryId, {
      sync_status: "synced",
      supermemory_id: supermemoryId,
      updated_at: new Date().toISOString(),
    });
    if (!viaRpc.handled) {
      await supabaseAdmin
        .from("memories")
        .update({ sync_status: "synced", supermemory_id: supermemoryId, updated_at: new Date().toISOString() })
        .eq("id", memoryId)
        .eq("owner_id", ownerId);
    }
  } catch (err) {
    console.error("[memory:sync] Supermemory sync failed:", err instanceof Error ? err.message : String(err));
    // Mark as failed but don't throw — the Supabase record is still valid
    void (async () => {
      try {
        const viaRpc = await legacyUpdateMemory(supabaseAdmin, ownerId, memoryId, {
          sync_status: "failed",
          updated_at: new Date().toISOString(),
        });
        if (!viaRpc.handled) {
          await supabaseAdmin
            .from("memories")
            .update({ sync_status: "failed", updated_at: new Date().toISOString() })
            .eq("id", memoryId)
            .eq("owner_id", ownerId);
        }
      } catch {
        // ignore
      }
    })();
  }
}

/**
 * Format memories into a context block for the LLM prompt.
 */
export function formatMemoryContext(memories: MemoryRecord[]): string {
  if (!memories.length) return "";
  const lines = memories.map((m) => `- ${m.content}`);
  return `\n\nRELEVANT MEMORIES (project-scoped):\n${lines.join("\n")}\n---`;
}

// ─── User Preference Harvesting ──────────────────────────────────

const CITY_PATTERNS: RegExp[] = [
  /\bi(?:'m| am)?\s+(?:in|from|live in)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})/,
  /\bmy\s+(?:city|town)\s+is\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})/i,
  /\bi(?:'m| am)?\s+in\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})\s+(?:right now|currently)/i,
];

const NAME_PATTERNS: RegExp[] = [
  /\bmy\s+name\s+is\s+([A-Z][a-zA-Z]+)/i,
  /\bi(?:'m| am)\s+([A-Z][a-zA-Z]+)\b/,
  /\bcall\s+me\s+([A-Z][a-zA-Z]+)/i,
];

const TIMEZONE_PATTERNS: RegExp[] = [
  /\bmy\s+timezone\s+is\s+(UTC[+-]\d+|[A-Za-z_]+\/[A-Za-z_]+)/i,
  /\bi(?:'m| am)\s+in\s+(UTC[+-]\d+|[A-Za-z_]+\/[A-Za-z_]+)\s+time/i,
];

/**
 * Harvest user preferences from a conversation message and store them
 * as user_preference memories. Uses simple pattern matching — no LLM call.
 * Only stores new info that isn't already known.
 */
export async function harvestUserPreferences(
  message: string,
  ownerId: string,
  projectId: string,
  options: {
    agentSlug?: AgentSlug;
    conversationId?: string;
  } = {},
): Promise<void> {
  const found: string[] = [];

  for (const pattern of CITY_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1]) {
      found.push(`User's city: ${match[1].trim()}`);
      break;
    }
  }

  for (const pattern of NAME_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1] && match[1].length >= 2 && !["LiTT", "Spark", "The"].includes(match[1])) {
      found.push(`User's name: ${match[1].trim()}`);
      break;
    }
  }

  for (const pattern of TIMEZONE_PATTERNS) {
    const match = message.match(pattern);
    if (match?.[1]) {
      found.push(`User's timezone: ${match[1].trim()}`);
      break;
    }
  }

  if (found.length === 0) return;

  for (const pref of found) {
    try {
      await persistMemory(pref, ownerId, projectId, {
        agentSlug: options.agentSlug,
        conversationId: options.conversationId,
        memoryType: "user_preference",
      });
    } catch {
      // Best-effort — don't let preference harvesting break chat
    }
  }
}
