import { describe, it, expect, vi, beforeEach } from "vitest";

// This is the fix for the third persistMemory reimplementation found during
// the endpoint audit (src/app/api/agents/chat/route.ts used to have its own
// unscanned, independent copy). The real question these tests answer: does
// a secret now actually get blocked on this path, and does it correctly
// resolve the caller's Global LiTT project the same way /api/memory/route.ts
// does.

interface FakeRow {
  id: string;
  [key: string]: unknown;
}

function makeFakeSupabase() {
  const tables: Record<string, FakeRow[]> = { memories: [], studio_projects: [] };
  let nextId = 1;

  function matches(row: FakeRow, filters: Array<[string, string, unknown]>) {
    return filters.every(([op, col, val]) => {
      if (op === "eq") return row[col] === val;
      if (op === "in") return (val as unknown[]).includes(row[col]);
      if (op === "is") return val === null ? row[col] == null : row[col] === val;
      return true;
    });
  }

  function builder(table: string) {
    const filters: Array<[string, string, unknown]> = [];
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpsert: Record<string, unknown> | null = null;
    let wantsSingle = false;
    let wantsMaybeSingle = false;

    const rows = () => tables[table] ?? (tables[table] = []);

    const api: any = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push(["eq", col, val]);
        return api;
      },
      in: (col: string, val: unknown[]) => {
        filters.push(["in", col, val]);
        return api;
      },
      is: (col: string, val: unknown) => {
        filters.push(["is", col, val]);
        return api;
      },
      ilike: () => api,
      order: () => api,
      limit: () => api,
      single: () => {
        wantsSingle = true;
        return api;
      },
      maybeSingle: () => {
        wantsMaybeSingle = true;
        return api;
      },
      insert: (payload: Record<string, unknown>) => {
        pendingInsert = payload;
        return api;
      },
      upsert: (payload: Record<string, unknown>) => {
        pendingUpsert = payload;
        return api;
      },
      then: (resolve: (v: any) => void) => {
        if (pendingInsert) {
          const now = new Date().toISOString();
          const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingInsert };
          rows().push(row);
          resolve({ data: row, error: null });
          return;
        }
        if (pendingUpsert) {
          const now = new Date().toISOString();
          const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingUpsert };
          rows().push(row);
          resolve({ data: row, error: null });
          return;
        }
        const matched = rows().filter((r) => matches(r, filters));
        if (wantsSingle) {
          resolve({ data: matched[0] ?? null, error: matched[0] ? null : { message: "not found" } });
        } else if (wantsMaybeSingle) {
          resolve({ data: matched[0] ?? null, error: null });
        } else {
          resolve({ data: matched, error: null });
        }
      },
    };
    return api;
  }

  return { from: vi.fn((table: string) => builder(table)), __tables: tables };
}

let fakeSupabase: ReturnType<typeof makeFakeSupabase>;

vi.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return fakeSupabase;
  },
}));

describe("agents/chat director-memory consolidation", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
  });

  it("persistMemory resolves the caller's Global LiTT project and writes via the canonical path", async () => {
    const { persistMemory } = await import("../director-memory");
    const id = await persistMemory("owner_1", "User said: hello there, this is a normal chat message.", {
      agentId: "director",
      scope: "conversation",
      source: "agent-chat",
      reason: "user chat",
    });

    expect(id).not.toBeNull();
    const row = fakeSupabase.__tables.memories.find((r) => r.id === id);
    expect(row?.project_id).toBe(fakeSupabase.__tables.studio_projects[0].id);
    expect(row?.memory_type).toBe("conversation_summary");
    expect(row?.agent_id).toBe("director");
    expect(row?.scope).toBe("conversation");
  });

  it("blocks a secret pasted into chat — the actual bug this fixes", async () => {
    const { persistMemory } = await import("../director-memory");
    const fakeStripeLive = ["sk", "live", "abc123def456ghi789jkl012mno345pqr"].join("_");
    const id = await persistMemory("owner_1", `User said: here's my key ${fakeStripeLive}`, {
      agentId: "director",
      scope: "conversation",
      source: "agent-chat",
    });

    expect(id).toBeNull();
    expect(fakeSupabase.__tables.memories).toHaveLength(0);
  });

  it("never silently drops a short message (no length filter on this path, same as before)", async () => {
    const { persistMemory } = await import("../director-memory");
    const id = await persistMemory("owner_1", "Hi.", { agentId: "director", scope: "conversation" });
    expect(id).not.toBeNull();
  });

  it("recallMemories resolves the same Global LiTT project and returns stored memories", async () => {
    const { persistMemory, recallMemories } = await import("../director-memory");
    await persistMemory("owner_1", "User said: I prefer dark mode for everything going forward.", {
      agentId: "director",
      scope: "conversation",
    });

    const results = await recallMemories("owner_1", "dark mode", 5);
    expect(results.length).toBeGreaterThan(0);
    expect(fakeSupabase.__tables.studio_projects).toHaveLength(1); // reused, not recreated
  });
});
