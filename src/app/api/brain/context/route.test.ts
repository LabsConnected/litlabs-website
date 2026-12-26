import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Brain V1 Slice 3 — GET /api/brain/context. Mocks each collaborator at its
// own module boundary (auth, project ownership, memory recall, knowledge
// search) rather than a fake Supabase client, since this route is a thin
// aggregator over three already-tested services, not a new data-access path.

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/studio/memory-service", () => ({ recallMemories: vi.fn() }));
vi.mock("@/lib/studio/global-litt-project", () => ({ getOrCreateGlobalLittProject: vi.fn() }));
vi.mock("@/lib/projects/project-repository", () => ({ getProject: vi.fn() }));
vi.mock("@/lib/litt-intelligence/knowledge-service", () => ({
  KnowledgeService: vi.fn().mockImplementation(() => ({ search: vi.fn() })),
}));

import { auth } from "@/lib/auth";
import { recallMemories } from "@/lib/studio/memory-service";
import { getOrCreateGlobalLittProject } from "@/lib/studio/global-litt-project";
import { getProject } from "@/lib/projects/project-repository";
import { KnowledgeService } from "@/lib/litt-intelligence/knowledge-service";

function makeRequest(query = "") {
  return new NextRequest(`http://localhost/api/brain/context${query}`);
}

describe("GET /api/brain/context", () => {
  let searchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ userId: "owner_1" } as any);
    vi.mocked(recallMemories).mockResolvedValue([]);
    vi.mocked(getOrCreateGlobalLittProject).mockResolvedValue({
      project: { id: "global_1", name: "Global LiTT", slug: "global-litt", created_at: "", updated_at: "" },
      error: null,
    });
    searchMock = vi.fn().mockResolvedValue([]);
    vi.mocked(KnowledgeService).mockImplementation(() => ({ search: searchMock }) as any);
  });

  it("requires authentication", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null } as any);
    const { GET } = await import("./route");
    const res = await GET(makeRequest());
    expect(res.status).toBe(401);
  });

  it("resolves the caller's Global LiTT project when no projectId is given", async () => {
    const { GET } = await import("./route");
    const res = await GET(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.project).toEqual({ id: "global_1", name: "Global LiTT" });
    expect(getProject).not.toHaveBeenCalled();
  });

  it("verifies ownership via getProject when a projectId is given, never trusting it directly", async () => {
    vi.mocked(getProject).mockResolvedValue({ id: "proj_42", name: "My Project" } as any);
    const { GET } = await import("./route");
    const res = await GET(makeRequest("?projectId=proj_42"));
    const json = await res.json();

    expect(getProject).toHaveBeenCalledWith("proj_42", "owner_1");
    expect(json.project).toEqual({ id: "proj_42", name: "My Project" });
  });

  it("404s when the given projectId isn't owned by the caller", async () => {
    vi.mocked(getProject).mockResolvedValue(null);
    const { GET } = await import("./route");
    const res = await GET(makeRequest("?projectId=someone-elses-project"));
    expect(res.status).toBe(404);
  });

  it("includes only project_decision memories as decisions, with their decided_at", async () => {
    vi.mocked(recallMemories).mockResolvedValue([
      { id: "m1", memory_type: "project_decision", content: "Free-first only.", decided_at: "2026-12-25T00:00:00Z", created_at: "2026-12-20T00:00:00Z" } as any,
      { id: "m2", memory_type: "agent_note", content: "Not a decision.", created_at: "2026-12-20T00:00:00Z" } as any,
    ]);
    const { GET } = await import("./route");
    const res = await GET(makeRequest());
    const json = await res.json();

    expect(json.decisions).toHaveLength(1);
    expect(json.decisions[0].content).toBe("Free-first only.");
    expect(json.decisions[0].decidedAt).toBe("2026-12-25T00:00:00Z");
    expect(recallMemories).toHaveBeenCalledWith("", "owner_1", "global_1", {
      limit: 10, memoryTypes: ["project_decision"],
    });
  });

  it("separates release_state, open_question, and other knowledge categories", async () => {
    searchMock.mockResolvedValue([
      { id: Math.random().toString(), category: "release_state", content: "main @ abc123", sourceReference: "git:HEAD", sourceRevision: "abc123", updatedAt: "t1" },
      { id: Math.random().toString(), category: "open_question", content: "Search logic is duplicated.", sourceReference: "ledger", updatedAt: "t2" },
      { id: Math.random().toString(), category: "architecture_fact", content: "Next.js 16 app router.", sourceReference: "docs", updatedAt: "t3" },
    ]);
    const { GET } = await import("./route");
    const res = await GET(makeRequest());
    const json = await res.json();

    expect(json.releaseState).toEqual({ content: "main @ abc123", source: "git:HEAD", revision: "abc123", updatedAt: "t1" });
    expect(json.openItems).toEqual([{ content: "Search logic is duplicated.", source: "ledger", updatedAt: "t2" }]);
    expect(json.projectFacts).toEqual([{ category: "architecture_fact", content: "Next.js 16 app router.", source: "docs", updatedAt: "t3" }]);
  });

  it("trims projectFacts first, then openItems, to fit a small budget — never drops decisions/release state", async () => {
    searchMock.mockResolvedValue([
      { id: Math.random().toString(), category: "release_state", content: "main @ abc123", sourceReference: "git:HEAD", sourceRevision: "abc123", updatedAt: "t1" },
      { id: Math.random().toString(), category: "open_question", content: "x".repeat(200), sourceReference: "ledger", updatedAt: "t2" },
      { id: Math.random().toString(), category: "architecture_fact", content: "y".repeat(2000), sourceReference: "docs", updatedAt: "t3" },
      { id: Math.random().toString(), category: "dependency_fact", content: "z".repeat(2000), sourceReference: "docs", updatedAt: "t4" },
    ]);
    vi.mocked(recallMemories).mockResolvedValue([
      { id: "m1", memory_type: "project_decision", content: "Free-first only.", decided_at: "t0", created_at: "t0" } as any,
    ]);
    const { GET } = await import("./route");
    const res = await GET(makeRequest("?budget=500"));
    const json = await res.json();

    expect(json.decisions).toHaveLength(1);
    expect(json.releaseState).toBeTruthy();
    expect(json.projectFacts.length).toBeLessThan(2); // trimmed before openItems
  });
});
