import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

const knowledgeMock = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("@/lib/litt-intelligence/knowledge-service", () => ({
  KnowledgeService: class {
    search(...args: unknown[]) {
      return knowledgeMock.search(...args);
    }
  },
}));

import { evidenceFromReleaseState } from "../studio-brain-block";
import {
  applyFinalClaimCheck,
  loadFinalClaimEvidence,
} from "../final-claim-check";

function builtOnlyEvidence(subject = "Brain V1") {
  return [
    evidenceFromReleaseState({
      subject,
      content: "Current commit: abc1234 on branch fix/brain. Deploy state unknown.",
      source: "github:repo@abc1234",
      observedAt: "2026-12-25T00:00:00Z",
    }),
  ];
}

describe("final-text claim verification", () => {
  it("appends a correction for a deployed claim contradicted by built-only evidence", () => {
    const result = applyFinalClaimCheck(
      "Brain V1 is deployed to production.",
      builtOnlyEvidence(),
    );
    expect(result.appended).toContain("Evidence check (stored records):");
    expect(result.appended).toContain("Brain V1 is built, not deployed");
    expect(result.text).toContain("Brain V1 is deployed to production.");
    expect(result.verdicts[0].kind).toBe("contradicted");
  });

  it("leaves supported claims, ordinary prose, and empty evidence unchanged", () => {
    expect(applyFinalClaimCheck("Brain V1 is built.", builtOnlyEvidence()).text).toBe(
      "Brain V1 is built.",
    );
    expect(applyFinalClaimCheck("Nice weather today.", builtOnlyEvidence()).text).toBe(
      "Nice weather today.",
    );
    const noEvidence = applyFinalClaimCheck("Brain V1 is deployed.", []);
    expect(noEvidence.text).toBe("Brain V1 is deployed.");
    expect(noEvidence.appended).toBeNull();
  });

  it("appends an uncertainty note for a state no record proves", () => {
    const unknown = [
      evidenceFromReleaseState({
        subject: "Brain V1",
        content: "Something else entirely.",
        source: "ledger",
        observedAt: "2026-12-25T00:00:00Z",
      }),
    ];
    const result = applyFinalClaimCheck("Brain V1 is live-proven.", unknown);
    expect(result.verdicts[0].kind).toBe("unverified");
    expect(result.appended).toContain("No record proves Brain V1 is live-proven");
    expect(result.appended).toContain("Treat that as unverified");
  });

  it("is idempotent and does not append the same correction twice", () => {
    const first = applyFinalClaimCheck("Brain V1 is deployed.", builtOnlyEvidence());
    const second = applyFinalClaimCheck(first.text, builtOnlyEvidence());
    expect(second.text).toBe(first.text);
    expect(second.appended).toBeNull();
    const blockCount = second.text.split("Evidence check (stored records):").length - 1;
    expect(blockCount).toBe(1);
  });

  it("loads conservative evidence from release_state rows only, and fails soft", async () => {
    knowledgeMock.search.mockReset();
    knowledgeMock.search.mockResolvedValue([
      {
        category: "release_state",
        content: "Current commit: abc1234 on branch main. Deploy state unknown.",
        sourceReference: "github:repo@abc1234",
        updatedAt: "2026-12-25T00:00:00Z",
      },
      {
        category: "open_question",
        content: "Should we prune old tasks?",
        sourceReference: "ledger",
        updatedAt: "2026-12-25T00:00:00Z",
      },
      {
        category: "release_state",
        content: "Current commit: abc1234. Deployed commit: abc1234.",
        sourceReference: "health",
        updatedAt: "2026-12-25T00:00:00Z",
      },
    ]);
    const records = await loadFinalClaimEvidence("owner_1", "proj_1", "Brain V1");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ subject: "Brain V1", provenState: "built" });
    expect(records[1]).toMatchObject({ subject: "Brain V1", provenState: "deployed" });

    knowledgeMock.search.mockRejectedValue(new Error("db down"));
    await expect(loadFinalClaimEvidence("owner_1", "proj_1", "Brain V1")).resolves.toEqual([]);
  });

  it("is wired into both V1 and V2 finalization paths of the messages route", () => {
    const routeSource = fs.readFileSync(
      path.join(
        process.cwd(),
        "src/app/api/studio/conversations/[conversationId]/messages/route.ts",
      ),
      "utf8",
    );
    const calls = routeSource.match(/await applyFinalClaims\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(routeSource).toContain("const v2ClaimCheck = await applyFinalClaims(assistantText)");
    expect(routeSource).toContain("const v1ClaimCheck = await applyFinalClaims(v1FinalContent)");
    const v2Pos = routeSource.indexOf("v2ClaimCheck");
    const v2PersistPos = routeSource.indexOf("const v2Sources = v2Result?.sources");
    expect(v2Pos).toBeGreaterThan(0);
    expect(v2Pos).toBeLessThan(v2PersistPos);
    const v1Pos = routeSource.indexOf("v1ClaimCheck");
    const v1PersistPos = routeSource.indexOf("if (v1Sources) {", v1Pos);
    expect(v1Pos).toBeGreaterThan(0);
    expect(v1Pos).toBeLessThan(v1PersistPos);
  });
});
