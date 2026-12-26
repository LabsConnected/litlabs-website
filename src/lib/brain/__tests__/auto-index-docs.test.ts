import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

import {
  buildRepoDocFacts,
  extractDeployedCommitFromDocs,
  extractOpenItemsFromChecklist,
  extractOpenItemsFromLedger,
  indexProjectKnowledgeFromDocs,
  loadDocFactsFromRepo,
  readRepoDocs,
} from "../auto-index-docs";
import { runAutoIndexTrigger } from "../auto-index-trigger";

const LEDGER = `
# LEDGER

| Task | Priority | Status | Files | Git commit | Test evidence | Remaining blocker | Required approval | Next action |
|---|---|---|---|---|---|---|---|---|
| Alpha fix | P0 | IN PROGRESS | a.ts | abc1234 | tests green | review pending | None | finish |
| Beta wiring | P1 | BLOCKED | b.ts | def5678 | none | owner approval required | Larry | wait |
| Gamma done | P0 | VERIFIED COMPLETE | c.ts | 9999999 | passed | None | None | keep |
| P0-4 parked item | P1 | IN PROGRESS | d.ts | 1111111 | none | parked | None | leave parked |
| Gamma done | P0 | VERIFIED COMPLETE | c.ts | 9999999 | passed | None | None | duplicate |
`;

const CHECKLIST = `
- [ ] Voice test (P1)
- [x] Already shipped (P0)
- [ ] P0-4 parked work (P0)
`;

function fakeKnowledgeService() {
  const records: Array<Record<string, any>> = [];
  let seq = 0;
  return {
    records,
    async search(ownerId: string, projectId: string, options: { category?: string } = {}) {
      return records.filter(
        (r) =>
          r.ownerId === ownerId &&
          r.projectId === projectId &&
          (!options.category || r.category === options.category),
      );
    },
    async store(input: Record<string, any>) {
      const id = `k-${++seq}`;
      records.push({ id, ...input });
      return { id };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ledger / checklist parsing walk", () => {
  it("turns non-done, non-parked ledger rows into open items with their status text", () => {
    const items = extractOpenItemsFromLedger(LEDGER);
    expect(items).toEqual([
      "Alpha fix — IN PROGRESS",
      "Beta wiring — BLOCKED",
    ]);
  });

  it("excludes checked and parked checklist rows and dedupes", () => {
    expect(extractOpenItemsFromChecklist(CHECKLIST)).toEqual(["Voice test (P1)"]);
    expect(extractOpenItemsFromLedger(LEDGER).length).toBe(2);
  });

  it("treats only an explicit deployed-commit statement as deployment proof", () => {
    expect(
      extractDeployedCommitFromDocs("Current commit: abc1234. Deployed commit: `abc1234`."),
    ).toBe("abc1234");
    expect(
      extractDeployedCommitFromDocs("Production deployment: def5678901"),
    ).toBe("def5678901");
    expect(
      extractDeployedCommitFromDocs("We discussed commit abc1234 in the notes."),
    ).toBeUndefined();
  });

  it("builds facts with merged open items and no deployed commit unless stated", () => {
    const facts = buildRepoDocFacts({
      commitSha: "abc1234def56",
      branch: "main",
      ledgerMarkdown: LEDGER,
      checklistMarkdown: CHECKLIST,
    });
    expect(facts.openItems).toEqual([
      "Alpha fix — IN PROGRESS",
      "Beta wiring — BLOCKED",
      "Voice test (P1)",
    ]);
    expect(facts.deployedCommitSha).toBeUndefined();
    expect(facts.sourceReference).toBe("repo-docs@abc1234def56");
  });

  it("indexes docs idempotently through the existing KnowledgeService contract", async () => {
    const service = fakeKnowledgeService();
    const input = {
      commitSha: "abc1234def56",
      branch: "main",
      ledgerMarkdown: LEDGER.replace("| Task", "Deployed commit: abc1234def56\n\n| Task"),
      checklistMarkdown: CHECKLIST,
    };
    const first = await indexProjectKnowledgeFromDocs("owner_1", "proj_1", input, service as never);
    expect(first.written).toBe(4); // release_state + 3 open items
    expect(first.skippedUnchanged).toBe(0);
    expect(service.records.some((r) => r.category === "release_state" && /Deployed commit: abc1234def56/.test(r.content))).toBe(true);

    const second = await indexProjectKnowledgeFromDocs("owner_1", "proj_1", input, service as never);
    expect(second.written).toBe(0);
    expect(second.skippedUnchanged).toBe(4);
  });
});

describe("repo doc reader", () => {
  it("reads ledger + checklist from a checkout and confines paths to it", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-docs-"));
    try {
      writeFileSync(join(dir, "RELEASE-COMPLETION-LEDGER.md"), LEDGER);
      writeFileSync(join(dir, "ACCEPTANCE-MATRIX.md"), CHECKLIST);
      const docs = readRepoDocs(dir);
      expect(docs.ledgerMarkdown).toContain("Alpha fix");
      expect(docs.checklistMarkdown).toContain("Voice test");

      const escaped = readRepoDocs(dir, { ledgerPath: "../outside.md" });
      expect(escaped.ledgerMarkdown).toBeNull();

      const facts = loadDocFactsFromRepo(dir);
      expect(facts.openItems).toContain("Voice test (P1)");
      expect(facts.deployedCommitSha).toBeUndefined();
      expect(facts.openItemsComplete).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks the snapshot incomplete when a source doc is unreadable or missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-docs-"));
    try {
      // Neither doc readable.
      expect(loadDocFactsFromRepo(dir).openItemsComplete).toBe(false);
      // Only one doc readable — partial, must not retire the other's items.
      writeFileSync(join(dir, "RELEASE-COMPLETION-LEDGER.md"), LEDGER);
      const partial = loadDocFactsFromRepo(dir);
      expect(partial.openItems).toContain("Alpha fix — IN PROGRESS");
      expect(partial.openItemsComplete).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Same rule for facts built from markdown directly.
    expect(buildRepoDocFacts({
      commitSha: "abc1234", branch: "main", ledgerMarkdown: LEDGER, checklistMarkdown: null,
    }).openItemsComplete).toBe(false);
    expect(buildRepoDocFacts({
      commitSha: "abc1234", branch: "main", ledgerMarkdown: LEDGER, checklistMarkdown: CHECKLIST,
    }).openItemsComplete).toBe(true);
  });

  it("marks the snapshot incomplete when the 25-item cap drops items", () => {
    const many = Array.from({ length: 30 }, (_, i) => `- [ ] Item ${i} (P1)`).join("\n");
    const facts = buildRepoDocFacts({
      commitSha: "abc1234", branch: "main", ledgerMarkdown: "", checklistMarkdown: many,
    });
    expect(facts.openItems).toHaveLength(25);
    expect(facts.openItemsComplete).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "brain-docs-"));
    try {
      writeFileSync(join(dir, "RELEASE-COMPLETION-LEDGER.md"), LEDGER);
      writeFileSync(join(dir, "ACCEPTANCE-MATRIX.md"), many);
      const loaded = loadDocFactsFromRepo(dir);
      expect(loaded.openItems).toHaveLength(25);
      expect(loaded.openItemsComplete).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("auto-index trigger doc enrichment", () => {
  const PUSH = {
    repository: { full_name: "LabsConnected/litlabs-website" },
    ref: "refs/heads/main",
    head_commit: { id: "abc1234def5678" },
  };

  it("merges ledger doc facts into commit facts when provided", async () => {
    const index = vi.fn().mockResolvedValue({ written: 3, skippedUnchanged: 0, recordIds: [] });
    const outcome = await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      loadDocFacts: async () => ({
        openItems: ["Alpha fix — IN PROGRESS"],
        deployedCommitSha: "old0001",
      }),
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(outcome.status).toBe("indexed");
    expect(index).toHaveBeenCalledWith(
      "owner_1",
      "proj_1",
      expect.objectContaining({
        commitSha: "abc1234def5678",
        openItems: ["Alpha fix — IN PROGRESS"],
        deployedCommitSha: "old0001",
      }),
    );
  });

  it("still indexes commit facts when doc loading fails", async () => {
    const index = vi.fn().mockResolvedValue({ written: 1, skippedUnchanged: 0, recordIds: [] });
    const outcome = await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      loadDocFacts: async () => {
        throw new Error("docs unreadable");
      },
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(outcome.status).toBe("indexed");
    const facts = index.mock.calls[0][2];
    expect(facts.commitSha).toBe("abc1234def5678");
    expect(facts.deployedCommitSha).toBeUndefined();
  });

  it("propagates an incomplete doc snapshot so the indexer skips retirement", async () => {
    const index = vi.fn().mockResolvedValue({ written: 1, skippedUnchanged: 0, recordIds: [] });
    await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      loadDocFacts: async () => ({ openItems: [], openItemsComplete: false }),
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(index.mock.calls[0][2].openItemsComplete).toBe(false);
  });

  it("sends no open-item snapshot when doc facts carry none (nothing retires)", async () => {
    const index = vi.fn().mockResolvedValue({ written: 1, skippedUnchanged: 0, recordIds: [] });
    await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      loadDocFacts: async () => ({}),
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(index.mock.calls[0][2].openItems).toBeUndefined();
  });

  it("marks the snapshot incomplete when merging hits the 25-item cap", async () => {
    const index = vi.fn().mockResolvedValue({ written: 1, skippedUnchanged: 0, recordIds: [] });
    await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      loadDocFacts: async () => ({
        openItems: Array.from({ length: 30 }, (_, i) => `Item ${i}`),
        openItemsComplete: true,
      }),
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(index.mock.calls[0][2].openItems).toHaveLength(25);
    expect(index.mock.calls[0][2].openItemsComplete).toBe(false);
  });
});
