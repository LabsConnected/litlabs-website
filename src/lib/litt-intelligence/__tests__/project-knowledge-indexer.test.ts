import { describe, it, expect, vi, beforeEach } from "vitest";
import { indexProjectKnowledge, type RepositoryFacts } from "../project-knowledge-indexer";
import type { KnowledgeRecord } from "../types";
import type { StoreKnowledgeInput } from "../knowledge-service";

function makeFakeKnowledgeService() {
  const records: KnowledgeRecord[] = [];
  let nextId = 1;

  return {
    records,
    search: vi.fn(async (ownerId: string, projectId: string, options: { category?: string } = {}) => {
      return records.filter(
        (r) => r.ownerId === ownerId && r.projectId === projectId && (!options.category || r.category === options.category),
      );
    }),
    store: vi.fn(async (input: StoreKnowledgeInput) => {
      const id = `know-${nextId++}`;
      const now = new Date().toISOString();
      records.push({
        id,
        ownerId: input.ownerId,
        projectId: input.projectId,
        category: input.category,
        content: input.content,
        sourceType: input.sourceType,
        sourceReference: input.sourceReference,
        sourceRevision: input.sourceRevision,
        confidence: input.confidence ?? 0.5,
        verificationStatus: input.verificationStatus ?? "unverified",
        metadata: input.metadata ?? {},
        createdAt: now,
        updatedAt: now,
      });
      return { id };
    }),
    updateVerification: vi.fn(async (id: string, status: string) => {
      const r = records.find((x) => x.id === id);
      if (r) r.verificationStatus = status as never;
    }),
  };
}

const baseFacts: RepositoryFacts = {
  commitSha: "abc1234",
  branch: "main",
  sourceReference: "git:HEAD",
};

describe("indexProjectKnowledge", () => {
  let fake: ReturnType<typeof makeFakeKnowledgeService>;

  beforeEach(() => {
    fake = makeFakeKnowledgeService();
  });

  it("writes a release_state record from commit/branch facts", async () => {
    const result = await indexProjectKnowledge("owner_1", "proj_1", baseFacts, fake);

    expect(result.written).toBe(1);
    expect(result.skippedUnchanged).toBe(0);
    expect(fake.records).toHaveLength(1);
    expect(fake.records[0].category).toBe("release_state");
    expect(fake.records[0].content).toContain("abc1234");
    expect(fake.records[0].content).toContain("main");
    expect(fake.records[0].content).toContain("Deploy state unknown");
    expect(fake.records[0].sourceRevision).toBe("abc1234");
  });

  it("includes deploy state when provided", async () => {
    await indexProjectKnowledge(
      "owner_1",
      "proj_1",
      { ...baseFacts, deployedCommitSha: "abc1234", deployedUrl: "https://example.com" },
      fake,
    );

    expect(fake.records[0].content).toContain("Deployed commit: abc1234");
    expect(fake.records[0].content).toContain("Deployed at https://example.com");
  });

  it("writes one open_question record per open item", async () => {
    const result = await indexProjectKnowledge(
      "owner_1",
      "proj_1",
      { ...baseFacts, openItems: ["Weather day-param fix is stranded off main.", "Search logic is duplicated."] },
      fake,
    );

    expect(result.written).toBe(3); // 1 release_state + 2 open_question
    const openQuestions = fake.records.filter((r) => r.category === "open_question");
    expect(openQuestions).toHaveLength(2);
  });

  it("is idempotent — re-indexing identical facts writes nothing new", async () => {
    await indexProjectKnowledge("owner_1", "proj_1", baseFacts, fake);
    fake.store.mockClear();

    const second = await indexProjectKnowledge("owner_1", "proj_1", baseFacts, fake);

    expect(second.written).toBe(0);
    expect(second.skippedUnchanged).toBe(1);
    expect(fake.store).not.toHaveBeenCalled();
    expect(fake.records).toHaveLength(1); // still just the one record
  });

  it("writes a new release_state record when the commit changes", async () => {
    await indexProjectKnowledge("owner_1", "proj_1", baseFacts, fake);
    const second = await indexProjectKnowledge(
      "owner_1",
      "proj_1",
      { ...baseFacts, commitSha: "def5678" },
      fake,
    );

    expect(second.written).toBe(1);
    expect(fake.records).toHaveLength(2);
    expect(fake.records[1].content).toContain("def5678");
  });

  it("never mixes facts across different projects", async () => {
    await indexProjectKnowledge("owner_1", "proj_1", baseFacts, fake);
    await indexProjectKnowledge("owner_1", "proj_2", { ...baseFacts, commitSha: "zzz9999" }, fake);

    const proj1Records = fake.records.filter((r) => r.projectId === "proj_1");
    const proj2Records = fake.records.filter((r) => r.projectId === "proj_2");
    expect(proj1Records).toHaveLength(1);
    expect(proj2Records).toHaveLength(1);
    expect(proj1Records[0].content).toContain("abc1234");
    expect(proj2Records[0].content).toContain("zzz9999");
  });
});

describe("resolved open items retire", () => {
  it("supersedes open_question rows absent from the next snapshot", async () => {
    const fake = makeFakeKnowledgeService();
    await indexProjectKnowledge("owner_1", "proj_1",
      { ...baseFacts, openItems: ["Still open.", "Now resolved."] }, fake);
    await indexProjectKnowledge("owner_1", "proj_1",
      { ...baseFacts, commitSha: "def5678", openItems: ["Still open."] }, fake);
    const resolved = fake.records.find((r) => r.content === "Now resolved.");
    expect(resolved?.verificationStatus).toBe("superseded");
    expect(fake.updateVerification).toHaveBeenCalledWith(resolved?.id, "superseded", "owner_1");
  });

  it("does not retire items absent from an incomplete snapshot (unreadable/partial/capped docs)", async () => {
    const fake = makeFakeKnowledgeService();
    await indexProjectKnowledge("owner_1", "proj_1",
      { ...baseFacts, openItems: ["Still open.", "Maybe still open."] }, fake);
    // Docs failed to read completely: the empty/partial list is not proof
    // of resolution, so nothing retires — but items present still index.
    await indexProjectKnowledge("owner_1", "proj_1",
      { ...baseFacts, commitSha: "def5678", openItems: ["Still open.", "New item."], openItemsComplete: false }, fake);
    const maybe = fake.records.find((r) => r.content === "Maybe still open.");
    expect(maybe?.verificationStatus).not.toBe("superseded");
    expect(fake.updateVerification).not.toHaveBeenCalled();
    expect(fake.records.some((r) => r.content === "New item.")).toBe(true);

    // A later complete snapshot retires it as before.
    await indexProjectKnowledge("owner_1", "proj_1",
      { ...baseFacts, commitSha: "ghi9012", openItems: ["Still open.", "New item."], openItemsComplete: true }, fake);
    expect(maybe?.verificationStatus).toBe("superseded");
  });
});
