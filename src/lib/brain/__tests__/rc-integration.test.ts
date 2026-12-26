import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

import {
  extractAutoIndexEvent,
  runAutoIndexTrigger,
} from "../auto-index-trigger";
import {
  checkStatusClaims,
  evidenceFromReleaseState,
  formatStudioBrainBlock,
  getStudioBrainBlock,
} from "../studio-brain-block";
import { listBrainTasks, seedBrainTasks } from "../brain-tasks";
import { queryLatestLiveCheck, saveLiveCheck } from "../live-check-store";
import { isMissingTenantRpcError, isTenantDenialError } from "../tenant-isolation";

const PUSH = {
  repository: { full_name: "LabsConnected/litlabs-website" },
  ref: "refs/heads/main",
  head_commit: { id: "abc1234def5678" },
};

describe("auto-index trigger", () => {
  it("extracts push facts without claiming deployment", () => {
    const event = extractAutoIndexEvent("push", PUSH, "owner_1");
    expect(event?.facts.commitSha).toBe("abc1234def5678");
    expect(event?.facts.branch).toBe("main");
    expect(event?.facts.deployedCommitSha).toBeUndefined();
  });

  it("extracts merged PR facts; unmerged close and branch deletion index nothing", () => {
    const merged = extractAutoIndexEvent(
      "pull_request",
      {
        repository: { full_name: "LabsConnected/litlabs-website" },
        action: "closed",
        pull_request: { merged: true, merge_commit_sha: "fff000111", number: 42, base: { ref: "main" } },
      },
      "owner_1",
    );
    expect(merged?.facts.commitSha).toBe("fff000111");
    expect(
      extractAutoIndexEvent(
        "pull_request",
        {
          repository: { full_name: "LabsConnected/litlabs-website" },
          action: "closed",
          pull_request: { merged: false, merge_commit_sha: "fff000111" },
        },
        "owner_1",
      ),
    ).toBeNull();
    expect(extractAutoIndexEvent("push", { ...PUSH, deleted: true }, "owner_1")).toBeNull();
    expect(extractAutoIndexEvent("push", PUSH, "")).toBeNull();
  });

  it("is disabled by default and never calls the indexer", async () => {
    const index = vi.fn();
    const outcome = await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      env: {},
    });
    expect(outcome.status).toBe("disabled");
    expect(index).not.toHaveBeenCalled();
  });

  it("indexes under the single resolved studio project when enabled", async () => {
    const index = vi.fn().mockResolvedValue({ written: 1, skippedUnchanged: 0, recordIds: ["k1"] });
    const outcome = await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index,
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(outcome.status).toBe("indexed");
    expect(index).toHaveBeenCalledWith(
      "owner_1",
      "proj_1",
      expect.objectContaining({ commitSha: "abc1234def5678" }),
    );
  });

  it("refuses ambiguous or missing studio-project resolution", async () => {
    const index = vi.fn();
    const env = { LITT_BRAIN_V1_AUTO_INDEX: "1" };
    expect(
      (await runAutoIndexTrigger("push", PUSH, "owner_1", {
        resolveStudioProjectIds: async () => [],
        index,
        env,
      })).status,
    ).toBe("no_studio_project");
    expect(
      (await runAutoIndexTrigger("push", PUSH, "owner_1", {
        resolveStudioProjectIds: async () => ["a", "b"],
        index,
        env,
      })).status,
    ).toBe("ambiguous_studio_project");
    expect(index).not.toHaveBeenCalled();
  });

  it("fail-soft: indexer errors report failed, never throw", async () => {
    const outcome = await runAutoIndexTrigger("push", PUSH, "owner_1", {
      resolveStudioProjectIds: async () => ["proj_1"],
      index: vi.fn().mockRejectedValue(new Error("db down")),
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    });
    expect(outcome).toEqual({ status: "failed", error: "db down" });
  });
});

describe("studio brain block + evidence", () => {
  it("derives conservative evidence states from release-state records", () => {
    const deployed = evidenceFromReleaseState({
      subject: "LiTT",
      content: "Current commit: abc1234 on branch main. Deployed commit: abc1234.",
      source: "git:HEAD",
      observedAt: "2026-12-25T00:00:00Z",
    });
    expect(deployed.provenState).toBe("deployed");
    expect(deployed.healthCommit).toBe("abc1234");

    const builtOnly = evidenceFromReleaseState({
      subject: "LiTT",
      content: "Current commit: abc1234 on branch main. Deploy state unknown.",
      source: "github:repo@abc1234",
      observedAt: "2026-12-25T00:00:00Z",
    });
    expect(builtOnly.provenState).toBe("built");

    const unknown = evidenceFromReleaseState({
      subject: "LiTT",
      content: "Something else entirely.",
      source: "ledger",
      observedAt: "2026-12-25T00:00:00Z",
    });
    expect(unknown.provenState).toBeNull();
  });

  it("flags a deployed claim contradicted by built-only evidence", () => {
    const evidence = [
      evidenceFromReleaseState({
        subject: "Brain V1",
        content: "Current commit: abc1234 on branch fix/brain. Deploy state unknown.",
        source: "github:repo@abc1234",
        observedAt: "2026-12-25T00:00:00Z",
      }),
    ];
    const verdicts = checkStatusClaims("Brain V1 is deployed to production.", evidence);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0].kind).toBe("contradicted");
    expect(checkStatusClaims("Brain V1 is built.", evidence)).toHaveLength(0);
    expect(checkStatusClaims("Nice weather today.", evidence)).toHaveLength(0);
  });

  it("formats next tasks with parked separate and plan honestly unexecuted", () => {
    const block = formatStudioBrainBlock(
      {
        tasks: [
          {
            id: "t1", ownerId: "o", projectId: "p", taskKey: "k", title: "Voice test",
            description: null, priority: "P0", priorityRank: 0, status: "queued",
            source: "checklist", sourceReference: "c", blockedOn: null, nextStep: "run 10 turns",
            parked: false, supersededBy: null, metadata: {}, createdAt: "", updatedAt: "",
          },
        ],
        plan: {} as never,
        completion: { pendingSteps: 1, verified: false } as never,
        parked: [
          {
            id: "t2", ownerId: "o", projectId: "p", taskKey: "k2", title: "P0-4 editing",
            description: null, priority: "P0", priorityRank: 0, status: "parked",
            source: "checklist", sourceReference: "c", blockedOn: null, nextStep: null,
            parked: true, supersededBy: null, metadata: {}, createdAt: "", updatedAt: "",
          },
        ],
      },
      [],
    );
    expect(block).toContain("Voice test");
    expect(block).toContain("Parked (never present as active or next): P0-4 editing");
    expect(block).toContain("planned, not executed");
  });

  it("returns null when gated off, and null (not throw) when the store is unavailable", async () => {
    expect(await getStudioBrainBlock("owner_1", "proj_1", { env: {} })).toBeNull();
    expect(
      await getStudioBrainBlock("owner_1", "proj_1", {
        env: { LITT_BRAIN_V1_STUDIO_BLOCK: "1" },
      }),
    ).toBeNull();
  });

  it("builds the planner + evidence block when gated on and tasks exist", async () => {
    const rows = [
      {
        id: "t1", owner_id: "owner_1", project_id: "proj_1", task_key: "voice",
        title: "Voice 10-turn test", description: null, priority: "P0", priority_rank: 0,
        status: "blocked", source: "checklist", source_reference: "checklist",
        blocked_on: "device", next_step: "run on Android", parked: false,
        superseded_by: null, metadata: {}, created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z",
      },
      {
        id: "t2", owner_id: "owner_1", project_id: "proj_1", task_key: "p0-4",
        title: "P0-4 parked edit", description: null, priority: "P0", priority_rank: 0,
        status: "parked", source: "checklist", source_reference: "checklist",
        blocked_on: null, next_step: null, parked: true,
        superseded_by: null, metadata: {}, created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z",
      },
    ];
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => Promise.resolve({ data: rows, error: null }),
    };
    const client = { from: () => chain };
    const block = await getStudioBrainBlock("owner_1", "proj_1", {
      client: client as any,
      env: { LITT_BRAIN_V1_STUDIO_BLOCK: "1" },
    });
    expect(block).toContain("Voice 10-turn test");
    expect(block).toContain("blocked on: device");
    expect(block).toContain("planned, not executed");
    expect(block).toContain("Parked (never present as active or next): P0-4 parked edit");
  });
});

describe("tenant-scope RPC preference", () => {
  it("recognizes missing-RPC errors only", () => {
    expect(isMissingTenantRpcError({ code: "PGRST202", message: "x" })).toBe(true);
    expect(isMissingTenantRpcError({ message: "Could not find the function public.brain_upsert_task" })).toBe(true);
    expect(isMissingTenantRpcError({ code: "42501", message: "cross-tenant write denied" })).toBe(false);
    expect(isMissingTenantRpcError(null)).toBe(false);
  });

  it("seedBrainTasks writes through brain_upsert_task when rpc is available", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const client: any = {
      rpc,
      from: () => {
        throw new Error("direct table access must not be used for writes when rpc works");
      },
    };
    // listBrainTasks reads via from(); give it an empty select chain.
    const readChain: any = {
      select: () => readChain,
      eq: () => readChain,
      is: () => readChain,
      order: () => readChain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };
    client.from = () => readChain;
    const result = await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: "- [ ] Voice test (P0)\n" },
      { client: client as any },
    );
    expect(result.written).toBe(1);
    expect(rpc).toHaveBeenCalledWith(
      "brain_upsert_task",
      expect.objectContaining({ p_actor: "user_a" }),
    );
  });

  it("saveLiveCheck writes through brain_save_live_check and surfaces tenant denials", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "42501", message: "cross-tenant write denied on brain_live_checks" },
    });
    const client = { rpc, from: () => { throw new Error("must not fall back on tenant denial"); } };
    await expect(
      saveLiveCheck(client as any, "user_a", {
        capability: "weather.forecast",
        target: "Spring Lake, MI",
        checkedAt: "2026-12-25T12:00:00.000Z",
      }),
    ).rejects.toThrow(/cross-tenant/);
  });

  it("recognizes tenant-denial errors and not unrelated errors", () => {
    expect(isTenantDenialError({ code: "42501", message: "permission denied" })).toBe(true);
    expect(isTenantDenialError({ message: "cross-tenant write denied on brain_tasks" })).toBe(true);
    expect(isTenantDenialError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isTenantDenialError(null)).toBe(false);
  });

  it("logs a tenant denial to brain_tenant_guard_audit in its own request, then still throws", async () => {
    const auditRows: Array<Record<string, unknown>> = [];
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "42501", message: "cross-tenant write denied on brain_live_checks" },
    });
    const client = {
      rpc,
      from: (table: string) => {
        if (table !== "brain_tenant_guard_audit") throw new Error("unexpected table");
        return {
          insert: (row: Record<string, unknown>) => {
            auditRows.push(row);
            return Promise.resolve({ error: null });
          },
        };
      },
    };
    await expect(
      saveLiveCheck(client as any, "user_a", {
        capability: "weather.forecast",
        target: "Spring Lake, MI",
        checkedAt: "2026-12-25T12:00:00.000Z",
      }),
    ).rejects.toThrow(/cross-tenant/);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      table_name: "brain_live_checks",
      operation: "rpc:brain_save_live_check",
      actor_id: "user_a",
    });
  });

  it("an audit write failure never masks the original tenant denial", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "42501", message: "cross-tenant write denied on brain_live_checks" },
    });
    const client = {
      rpc,
      from: () => ({
        insert: () => {
          throw new Error("audit table unavailable");
        },
      }),
    };
    await expect(
      saveLiveCheck(client as any, "user_a", {
        capability: "weather.forecast",
        target: "Spring Lake, MI",
        checkedAt: "2026-12-25T12:00:00.000Z",
      }),
    ).rejects.toThrow(/cross-tenant/);
  });

  it("logs a brain_tasks RPC tenant denial to the audit table", async () => {
    const auditRows: Array<Record<string, unknown>> = [];
    const readChain: any = {
      select: () => readChain,
      eq: () => readChain,
      is: () => readChain,
      order: () => readChain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };
    const rpc = vi.fn().mockImplementation((fn: string) => {
      if (fn === "brain_list_tasks") {
        return Promise.resolve({ data: [], error: null });
      }
      return Promise.resolve({
        data: null,
        error: { code: "42501", message: "cross-tenant write denied on brain_tasks" },
      });
    });
    const client = {
      rpc,
      from: (table: string) => {
        if (table === "brain_tenant_guard_audit") {
          return {
            insert: (row: Record<string, unknown>) => {
              auditRows.push(row);
              return Promise.resolve({ error: null });
            },
          };
        }
        return readChain;
      },
    };
    await expect(
      seedBrainTasks(
        {
          ownerId: "user_a",
          projectId: "proj_1",
          checklistMarkdown: "- [ ] Voice test (P0)\n",
        },
        { client: client as any },
      ),
    ).rejects.toThrow(/cross-tenant/);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      table_name: "brain_tasks",
      operation: "rpc:brain_upsert_task",
      actor_id: "user_a",
    });
  });

  it("listBrainTasks reads through brain_list_tasks and drops cross-tenant rows", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: "t1", owner_id: "user_a", project_id: "proj_1", task_key: "k1", title: "Own task",
          description: null, priority: "P0", priority_rank: 0, status: "queued",
          source: "checklist", source_reference: "c", blocked_on: null, next_step: null,
          parked: false, superseded_by: null, metadata: {}, created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z",
        },
        {
          id: "t2", owner_id: "user_b", project_id: "proj_1", task_key: "k2", title: "Cross tenant task",
          description: null, priority: "P0", priority_rank: 0, status: "queued",
          source: "checklist", source_reference: "c", blocked_on: null, next_step: null,
          parked: false, superseded_by: null, metadata: {}, created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z",
        },
      ],
      error: null,
    });
    const client = { rpc, from: () => { throw new Error("direct read must not be used when rpc works"); } };
    const tasks = await listBrainTasks(client as any, "user_a", "proj_1");
    expect(rpc).toHaveBeenCalledWith("brain_list_tasks", {
      p_actor: "user_a",
      p_project_id: "proj_1",
      p_limit: 200,
    });
    expect(tasks.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBrainTasks throws and audits a read denial instead of falling back", async () => {
    const auditRows: Array<Record<string, unknown>> = [];
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "42501", message: "permission denied for table brain_tasks" },
    });
    const client = {
      rpc,
      from: (table: string) => {
        if (table === "brain_tenant_guard_audit") {
          return {
            insert: (row: Record<string, unknown>) => {
              auditRows.push(row);
              return Promise.resolve({ error: null });
            },
          };
        }
        if (table === "brain_tasks") {
          return {
            select: () => { throw new Error("must not fall back on non-missing read error"); },
          };
        }
        throw new Error("unexpected table");
      },
    };
    await expect(listBrainTasks(client as any, "user_a", "proj_1")).rejects.toThrow(
      /Failed to list brain tasks/,
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      table_name: "brain_tasks",
      operation: "rpc:brain_list_tasks",
      actor_id: "user_a",
    });
  });

  it("listBrainTasks falls back to direct select only when the read RPC is missing", async () => {
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function public.brain_list_tasks" },
    });
    const client = { rpc, from: () => chain };
    await expect(listBrainTasks(client as any, "user_a", "proj_1")).resolves.toEqual([]);
    expect(rpc).toHaveBeenCalledWith("brain_list_tasks", expect.any(Object));
  });

  it("queryLatestLiveCheck reads through brain_list_live_checks", async () => {
    const checkedAt = new Date().toISOString();
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: "lc1", owner_id: "user_a", capability: "weather.forecast", target: "Spring Lake, MI",
          checked_at: checkedAt, expires_at: "2027-01-24T00:00:00Z",
          result_summary: "NWS forecast", source: "nws", metadata: {},
        },
        {
          id: "lc2", owner_id: "user_b", capability: "weather.forecast", target: "Spring Lake, MI",
          checked_at: checkedAt, expires_at: "2027-01-24T00:00:00Z",
          result_summary: "Other tenant", source: "nws", metadata: {},
        },
      ],
      error: null,
    });
    const client = { rpc, from: () => { throw new Error("direct read must not be used when rpc works"); } };
    const latest = await queryLatestLiveCheck(client as any, "user_a", "weather.forecast", "Spring Lake, MI");
    expect(rpc).toHaveBeenCalledWith("brain_list_live_checks", {
      p_actor: "user_a",
      p_capability: "weather.forecast",
      p_target: "Spring Lake, MI",
      p_limit: 10,
    });
    expect(latest).toMatchObject({
      capability: "weather.forecast",
      target: "Spring Lake, MI",
      resultSummary: "NWS forecast",
    });
  });
});

describe("Greptile P1 regressions", () => {
  it("feature-branch and tag pushes never overwrite release state", async () => {
    const index = vi.fn();
    const deps = {
      resolveStudioProjectIds: async () => ["proj_1"], index,
      env: { LITT_BRAIN_V1_AUTO_INDEX: "1" },
    };
    expect((await runAutoIndexTrigger("push",
      { ...PUSH, ref: "refs/heads/feature/x" }, "owner_1", deps)).status).toBe("not_indexable");
    expect(extractAutoIndexEvent("push",
      { ...PUSH, ref: "refs/tags/v1" }, "owner_1")).toBeNull();
    expect(index).not.toHaveBeenCalled();
  });

  it("older deployed commit does not validate newer current commit", () => {
    const ev = evidenceFromReleaseState({
      subject: "LiTT",
      content: "Current commit: def5678 on branch main. Deployed commit: abc1234.",
      source: "git:HEAD", observedAt: "2026-12-26T00:00:00Z",
    });
    expect(ev.provenState).toBe("built");
    expect(ev.healthCommit).toBe("abc1234");
  });
});
