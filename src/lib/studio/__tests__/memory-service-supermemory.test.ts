import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression coverage for defects #2 and #3 from the Brain V1 Slice 1
// write-path consolidation: syncToSupermemory() never captured the id
// sm.add() returned (so record.supermemory_id stayed null for every row),
// and resolveSupermemoryContainerTag() must pick the right tag for rows
// written through persistMemory (project_id present) vs legacy rows
// (project_id absent, scope-only). Neither was exercised by any prior test
// because SUPERMEMORY_API_KEY is unset in this environment by default —
// hasSupermemory() being false meant the whole code path silently never ran.

interface FakeRow {
  id: string;
  [key: string]: unknown;
}

function makeFakeSupabase() {
  const rows: FakeRow[] = [];
  let nextId = 1;

  function matches(row: FakeRow, filters: Array<[string, string, unknown]>) {
    return filters.every(([op, col, val]) => (op === "eq" ? row[col] === val : true));
  }

  function builder(table: string) {
    const filters: Array<[string, string, unknown]> = [];
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpsert: Record<string, unknown> | null = null;
    let pendingUpdate: Record<string, unknown> | null = null;
    let wantsSingle = false;

    const api: any = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push(["eq", col, val]);
        return api;
      },
      single: () => {
        wantsSingle = true;
        return api;
      },
      insert: (payload: Record<string, unknown>) => {
        pendingInsert = payload;
        return api;
      },
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return api;
      },
      upsert: (payload: Record<string, unknown>) => {
        pendingUpsert = payload;
        return api;
      },
      then: (resolve: (v: any) => void) => {
        if (table !== "memories") {
          resolve({ data: wantsSingle ? null : [], error: null });
          return;
        }
        if (pendingInsert) {
          const now = new Date().toISOString();
          const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingInsert };
          rows.push(row);
          resolve({ data: row, error: null });
          return;
        }
        if (pendingUpsert) {
          const now = new Date().toISOString();
          const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingUpsert };
          rows.push(row);
          resolve({ data: row, error: null });
          return;
        }
        if (pendingUpdate) {
          const targets = rows.filter((r) => matches(r, filters));
          for (const t of targets) Object.assign(t, pendingUpdate);
          resolve({ data: targets[0] ?? null, error: null });
          return;
        }
        const matched = rows.filter((r) => matches(r, filters));
        resolve({ data: wantsSingle ? matched[0] ?? null : matched, error: null });
      },
    };
    return api;
  }

  return { from: vi.fn((table: string) => builder(table)), __rows: rows };
}

let fakeSupabase: ReturnType<typeof makeFakeSupabase>;
let addMock: ReturnType<typeof vi.fn>;

vi.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return fakeSupabase;
  },
}));

vi.mock("supermemory", () => ({
  Supermemory: vi.fn().mockImplementation(() => ({
    add: (...args: unknown[]) => addMock(...args),
  })),
}));

describe("syncToSupermemory — id capture (defect #2)", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
    addMock = vi.fn().mockResolvedValue({ id: "doc_abc123", status: "queued" });
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stores the id sm.add() returns onto the row's supermemory_id, not just sync_status", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("A memory long enough to pass the length filter easily.", "owner_1", "proj_1", {});
    expect(result.id).not.toBeNull();

    // syncToSupermemory is fire-and-forget (void, non-blocking) — wait a tick.
    await new Promise((r) => setTimeout(r, 0));

    const row = fakeSupabase.__rows.find((r) => r.id === result.id);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(row?.sync_status).toBe("synced");
    expect(row?.supermemory_id).toBe("doc_abc123");
  });
});

describe("resolveSupermemoryContainerTag", () => {
  it("uses the new user:owner:project:project convention when project_id is present", async () => {
    const { resolveSupermemoryContainerTag } = await import("../memory-service");
    const tag = resolveSupermemoryContainerTag({ owner_id: "owner_1", project_id: "proj_1", scope: null });
    expect(tag).toBe("user:owner_1:project:proj_1");
  });

  it("falls back to the legacy owner:scope convention when project_id is absent", async () => {
    const { resolveSupermemoryContainerTag } = await import("../memory-service");
    const tag = resolveSupermemoryContainerTag({ owner_id: "owner_1", project_id: null, scope: "preference" });
    expect(tag).toBe("owner_1:preference");
  });

  it("defaults the legacy scope to 'profile' when both project_id and scope are absent", async () => {
    const { resolveSupermemoryContainerTag } = await import("../memory-service");
    const tag = resolveSupermemoryContainerTag({ owner_id: "owner_1", project_id: null, scope: null });
    expect(tag).toBe("owner_1:profile");
  });
});
