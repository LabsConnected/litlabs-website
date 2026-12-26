import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Brain V1 Slice 1 write-path consolidation — this route's POST handler now
// delegates to memory-service.ts's persistMemory() instead of inserting
// directly with its own column shape. These tests exercise the real chain
// (route -> persistMemory -> supabaseAdmin) against one in-memory fake
// Supabase client covering both `memories` and `studio_projects`, the same
// style as src/__tests__/billing-state-machine.test.ts.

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
    let pendingUpdate: Record<string, unknown> | null = null;
    let wantsSingle = false;
    let wantsMaybeSingle = false;
    let wantsDelete = false;

    const rows = () => tables[table] ?? (tables[table] = []);

    const api: any = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push(["eq", col, val]);
        return api;
      },
      in: (col: string, val: unknown[]) => {
        filters.push(["in" as any, col, val]);
        return api;
      },
      is: (col: string, val: unknown) => {
        filters.push(["is", col, val]);
        return api;
      },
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
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return api;
      },
      upsert: (payload: Record<string, unknown>) => {
        pendingUpsert = payload;
        return api;
      },
      delete: () => {
        wantsDelete = true;
        return api;
      },
      then: (resolve: (v: any) => void) => {
        if (wantsDelete) {
          const before = rows().length;
          tables[table] = rows().filter((r) => !matches(r, filters));
          resolve({ data: null, error: null, count: before - tables[table].length });
          return;
        }
        if (pendingInsert) {
          const now = new Date().toISOString();
          const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingInsert };
          rows().push(row);
          resolve({ data: row, error: null });
          return;
        }
        if (pendingUpsert) {
          const existing = rows().find((r) =>
            ["owner_id", "project_id", "agent_slug", "memory_type", "dedupe_key"].every(
              (k) => r[k] === ((pendingUpsert as Record<string, unknown>)[k] ?? null),
            ),
          );
          const now = new Date().toISOString();
          if (existing) {
            Object.assign(existing, pendingUpsert, { updated_at: now });
            resolve({ data: existing, error: null });
          } else {
            const row: FakeRow = { id: String(nextId++), created_at: now, updated_at: now, ...pendingUpsert };
            rows().push(row);
            resolve({ data: row, error: null });
          }
          return;
        }
        if (pendingUpdate) {
          const targets = rows().filter((r) => matches(r, filters));
          for (const t of targets) Object.assign(t, pendingUpdate, { updated_at: new Date().toISOString() });
          resolve({ data: targets[0] ?? null, error: null });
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
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: unknown) => handler,
}));

const smDocumentsDelete = vi.fn().mockResolvedValue(undefined);
const smDocumentsUpdate = vi.fn().mockResolvedValue({ id: "doc_1" });
const smMemoriesForget = vi.fn().mockResolvedValue({ id: "mem_x", forgotten: true });
const smMemoriesUpdateMemory = vi.fn().mockResolvedValue({ id: "mem_y" });

vi.mock("supermemory", () => ({
  Supermemory: vi.fn().mockImplementation(() => ({
    documents: { delete: smDocumentsDelete, update: smDocumentsUpdate },
    memories: { forget: smMemoriesForget, updateMemory: smMemoriesUpdateMemory },
  })),
}));

import { auth } from "@/lib/auth";

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/memory", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("POST /api/memory (consolidated write path)", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
    vi.mocked(auth).mockResolvedValue({ userId: "owner_1" } as any);
  });

  it("resolves the Global LiTT project when no projectId is given, and writes via persistMemory", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "Remember I prefer dark mode.", scope: "preference" }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.memory.content).toBe("Remember I prefer dark mode.");
    expect(json.memory.scope).toBe("preference");
    expect(json.memory.memory_type).toBe("user_preference");

    const project = fakeSupabase.__tables.studio_projects[0];
    expect(project).toBeTruthy();
    expect(project.system_type).toBe("global_litt");
    expect(json.memory.project_id).toBe(project.id);
  });

  it("reuses an existing Global LiTT project on a second call instead of creating another", async () => {
    const { POST } = await import("./route");
    await POST(makeRequest({ content: "First memory.", scope: "profile" }));
    await POST(makeRequest({ content: "Second memory.", scope: "profile" }));

    expect(fakeSupabase.__tables.studio_projects).toHaveLength(1);
    expect(fakeSupabase.__tables.memories).toHaveLength(2);
  });

  it("still writes legacy columns (scope/source/reason/confidence/agent_id) for back-compat readers", async () => {
    const { POST } = await import("./route");
    const res = await POST(
      makeRequest({
        content: "Decision: ship free-first only.",
        scope: "project",
        agentId: "agent_42",
        reason: "owner directive",
        metadata: { confidence: 0.9, source: "voice" },
      }),
    );
    const json = await res.json();

    expect(json.memory.agent_id).toBe("agent_42");
    expect(json.memory.reason).toBe("owner directive");
    expect(json.memory.confidence).toBe(0.9);
    expect(json.memory.source).toBe("voice");
  });

  it("rejects content under 50 chars without silently dropping it (no length filter on this route)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "Short.", scope: "profile" }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.memory.content).toBe("Short.");
  });

  it("blocks and returns 400 when content contains a secret", async () => {
    const { POST } = await import("./route");
    const fakeStripeLive = ["sk", "live", "abc123def456ghi789jkl012mno345pqr"].join("_");
    const res = await POST(makeRequest({ content: `Use key ${fakeStripeLive}`, scope: "profile" }));
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error).toBeTruthy();
    expect(fakeSupabase.__tables.memories).toHaveLength(0);
  });

  it("rejects a non-object metadata value", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "Ordinary content here.", scope: "profile", metadata: "not an object" }));
    expect(res.status).toBe(400);
  });

  it("rejects an array as metadata", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "Ordinary content here.", scope: "profile", metadata: ["a", "b"] }));
    expect(res.status).toBe(400);
  });

  it("rejects metadata over the size limit", async () => {
    const { POST } = await import("./route");
    const big = { blob: "x".repeat(25_000) };
    const res = await POST(makeRequest({ content: "Ordinary content here.", scope: "profile", metadata: big }));
    expect(res.status).toBe(400);
  });

  it("rejects content over the length limit", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "x".repeat(60_000), scope: "profile" }));
    expect(res.status).toBe(400);
  });

  it("requires authentication", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null } as any);
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ content: "Anything.", scope: "profile" }));
    expect(res.status).toBe(401);
  });

  it("ignores a client-supplied projectId rather than trusting it (IDOR fix)", async () => {
    const { POST } = await import("./route");
    const res = await POST(
      makeRequest({ content: "Trying to write into someone else's project.", scope: "profile", projectId: "someone-elses-project" }),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.memory.project_id).not.toBe("someone-elses-project");
    const project = fakeSupabase.__tables.studio_projects[0];
    expect(json.memory.project_id).toBe(project.id);
  });
});

function makePatchRequest(body: unknown) {
  return new NextRequest("http://localhost/api/memory", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/memory", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
    vi.mocked(auth).mockResolvedValue({ userId: "owner_1" } as any);
  });

  it("blocks an update whose newContent contains a secret", async () => {
    const { PATCH } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Old content.",
      scope: "profile",
    } as any);

    const fakeGithubPat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz123456"].join("_");
    const res = await PATCH(makePatchRequest({ id: "mem_1", newContent: `New content with ${fakeGithubPat}` }));

    expect(res.status).toBe(400);
    expect(fakeSupabase.__tables.memories[0].content).toBe("Old content.");
  });

  it("allows an ordinary content update", async () => {
    const { PATCH } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Old content.",
      scope: "profile",
    } as any);

    const res = await PATCH(makePatchRequest({ id: "mem_1", newContent: "New, perfectly ordinary content." }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.memory.content).toBe("New, perfectly ordinary content.");
  });

  it("with Supermemory configured and a document id present, calls documents.update by that id, never memories.updateMemory", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsUpdate.mockClear();
    smMemoriesUpdateMemory.mockClear();
    const { PATCH } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Old content.",
      project_id: "proj_1",
      supermemory_id: "doc_1",
    } as any);

    const res = await PATCH(makePatchRequest({ id: "mem_1", newContent: "Updated content." }));
    expect(res.status).toBe(200);
    expect(smDocumentsUpdate).toHaveBeenCalledWith("doc_1", { content: "Updated content." });
    expect(smMemoriesUpdateMemory).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("with Supermemory configured and no document id, falls back to memories.updateMemory by content match", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsUpdate.mockClear();
    smMemoriesUpdateMemory.mockClear();
    const { PATCH } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Old content.",
      scope: "preference",
      project_id: null,
    } as any);

    const res = await PATCH(makePatchRequest({ id: "mem_1", newContent: "Updated content." }));
    expect(res.status).toBe(200);
    expect(smDocumentsUpdate).not.toHaveBeenCalled();
    expect(smMemoriesUpdateMemory).toHaveBeenCalledWith({
      containerTag: "owner_1:preference",
      content: "Old content.",
      newContent: "Updated content.",
    });
    vi.unstubAllEnvs();
  });

  it("surfaces a generic warning (not the raw SDK error) when the Supermemory update throws", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsUpdate.mockRejectedValueOnce(new Error("upstream 500: internal provider trace xyz"));
    const { PATCH } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Old content.",
      project_id: "proj_1",
      supermemory_id: "doc_1",
    } as any);

    const res = await PATCH(makePatchRequest({ id: "mem_1", newContent: "Updated content." }));
    const json = await res.json();

    expect(res.status).toBe(200); // primary storage update still succeeds
    expect(json.memory.content).toBe("Updated content."); // Supabase is the source of truth
    expect(json.supermemoryWarning).toBe("Updated in primary storage, but the external index entry could not be updated.");
    expect(json.supermemoryWarning).not.toMatch(/upstream 500|internal provider trace/);
    vi.unstubAllEnvs();
  });
});

function makeDeleteRequest(body: unknown) {
  return new NextRequest("http://localhost/api/memory", {
    method: "DELETE",
    body: JSON.stringify(body),
  });
}

describe("DELETE /api/memory", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
    vi.mocked(auth).mockResolvedValue({ userId: "owner_1" } as any);
  });

  it("deletes the Supabase row even when Supermemory is not configured", async () => {
    const { DELETE } = await import("./route");
    fakeSupabase.__tables.memories.push({ id: "mem_1", owner_id: "owner_1", content: "Gone soon." } as any);

    const res = await DELETE(makeDeleteRequest({ id: "mem_1" }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.deleted).toBe("mem_1");
    expect(fakeSupabase.__tables.memories).toHaveLength(0);
  });

  it("with a document id present, calls documents.delete by that id, never memories.forget", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsDelete.mockClear();
    smMemoriesForget.mockClear();
    const { DELETE } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Gone soon.",
      project_id: "proj_1",
      supermemory_id: "doc_1",
    } as any);

    const res = await DELETE(makeDeleteRequest({ id: "mem_1" }));
    expect(res.status).toBe(200);
    expect(smDocumentsDelete).toHaveBeenCalledWith("doc_1");
    expect(smMemoriesForget).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("with no document id (legacy row), falls back to memories.forget by content match — the fail-open fix", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsDelete.mockClear();
    smMemoriesForget.mockClear();
    const { DELETE } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Gone soon.",
      scope: "project",
      project_id: null,
      supermemory_id: null,
    } as any);

    const res = await DELETE(makeDeleteRequest({ id: "mem_1" }));
    expect(res.status).toBe(200);
    expect(smDocumentsDelete).not.toHaveBeenCalled();
    expect(smMemoriesForget).toHaveBeenCalledWith({ containerTag: "owner_1:project", content: "Gone soon." });
    vi.unstubAllEnvs();
  });

  it("still deletes from Supabase and surfaces a generic warning when the Supermemory removal throws", async () => {
    vi.stubEnv("SUPERMEMORY_API_KEY", "test-key-not-real");
    smDocumentsDelete.mockRejectedValueOnce(new Error("upstream 503: internal provider trace abc"));
    const { DELETE } = await import("./route");
    fakeSupabase.__tables.memories.push({
      id: "mem_1",
      owner_id: "owner_1",
      content: "Gone soon.",
      project_id: "proj_1",
      supermemory_id: "doc_1",
    } as any);

    const res = await DELETE(makeDeleteRequest({ id: "mem_1" }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(fakeSupabase.__tables.memories).toHaveLength(0); // Supabase deletion still proceeds
    expect(json.supermemoryWarning).toBe("Deleted from primary storage, but the external index entry could not be removed.");
    expect(json.supermemoryWarning).not.toMatch(/upstream 503|internal provider trace/);
    vi.unstubAllEnvs();
  });

  it("requires authentication", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null } as any);
    const { DELETE } = await import("./route");
    const res = await DELETE(makeDeleteRequest({ id: "mem_1" }));
    expect(res.status).toBe(401);
  });
});
