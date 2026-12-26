import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

import {
  parseChecklistTasks,
  parseLedgerTasks,
  reconcileChecklistWithLedger,
  seedBrainTasks,
  listBrainTasks,
  actionableTasks,
  brainTaskId,
} from "../brain-tasks";
import { getNextTasksWithPlan } from "../task-planner";
import { saveLiveCheck, queryLatestLiveCheck } from "../live-check-store";

interface Row {
  id: string;
  [key: string]: unknown;
}

function makeFakeClient() {
  const tables: Record<string, Row[]> = {
    brain_tasks: [],
    brain_live_checks: [],
  };
  let nextId = 1;

  function matches(row: Row, filters: Array<[unknown, unknown]>) {
    return filters.every(([op, val]) => {
      if (Array.isArray(op)) {
        const [kind, col] = op as [string, string];
        if (kind === "eq") return row[col] === val;
        if (kind === "is") return val === null ? row[col] == null : row[col] === val;
        if (kind === "lt") return String(row[col]) < String(val);
        if (kind === "neq") return row[col] !== val;
      }
      return true;
    });
  }

  function builder(table: string) {
    const rows = tables[table] ?? (tables[table] = []);
    const filters: Array<[unknown, unknown]> = [];
    const orders: Array<[string, boolean]> = [];
    let limitN = Infinity;
    let pending: Record<string, unknown> | null = null;
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let upsertConflict = "";

    const api: any = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push([["eq", col], val]);
        return api;
      },
      is: (col: string, val: unknown) => {
        filters.push([["is", col], val]);
        return api;
      },
      lt: (col: string, val: unknown) => {
        filters.push([["lt", col], val]);
        return api;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orders.push([col, opts?.ascending !== false]);
        return api;
      },
      limit: (n: number) => {
        limitN = n;
        return api;
      },
      insert: (payload: Record<string, unknown>) => {
        mode = "insert";
        pending = payload;
        return api;
      },
      update: (payload: Record<string, unknown>) => {
        mode = "update";
        pending = payload;
        return api;
      },
      upsert: (payload: Record<string, unknown>, opts?: { onConflict?: string }) => {
        mode = "upsert";
        pending = payload;
        upsertConflict = opts?.onConflict ?? "";
        return api;
      },
      delete: () => {
        mode = "delete";
        return api;
      },
      then: (resolve: (value: { data: unknown; error: null }) => void) => {
        if (mode === "insert") {
          const row = { id: pending?.id ?? `id-${nextId++}`, ...pending } as Row;
          rows.push(row);
          resolve({ data: [row], error: null });
          return;
        }
        if (mode === "upsert") {
          const conflictCols = upsertConflict.split(",").filter(Boolean);
          const existing = rows.find((r) =>
            conflictCols.length > 0
              ? conflictCols.every((c) => r[c] === pending?.[c])
              : false,
          );
          if (existing) {
            Object.assign(existing, pending, { id: existing.id });
            resolve({ data: [existing], error: null });
          } else {
            const row = { id: `id-${nextId++}`, ...pending } as Row;
            rows.push(row);
            resolve({ data: [row], error: null });
          }
          return;
        }
        if (mode === "update") {
          const hit = rows.filter((r) => matches(r, filters));
          for (const r of hit) Object.assign(r, pending);
          resolve({ data: hit, error: null });
          return;
        }
        if (mode === "delete") {
          const hit = rows.filter((r) => matches(r, filters));
          for (const r of hit) rows.splice(rows.indexOf(r), 1);
          resolve({ data: [], error: null });
          return;
        }
        let hit = rows.filter((r) => matches(r, filters));
        for (const [col, asc] of [...orders].reverse()) {
          hit = [...hit].sort((a, b) => {
            const av = a[col] as string | number;
            const bv = b[col] as string | number;
            if (av === bv) return 0;
            return (av < bv ? -1 : 1) * (asc ? 1 : -1);
          });
        }
        hit = hit.slice(0, limitN);
        resolve({ data: hit, error: null });
      },
    };
    return api;
  }

  return { from: (table: string) => builder(table), tables };
}

function matches(row: Row, filters: Array<[unknown, unknown]>) {
  return filters.every(([op, val]) => {
    if (Array.isArray(op)) {
      const [kind, col] = op as [string, string];
      if (kind === "eq") return row[col] === val;
      if (kind === "is") return val === null ? row[col] == null : row[col] === val;
      if (kind === "lt") return String(row[col]) < String(val);
      if (kind === "neq") return row[col] !== val;
    }
    return true;
  });
}

const CHECKLIST = `
- [ ] Credential rotation (P0)
- [ ] P0-4 editing — parked
- [ ] Brain tasks store (P1)
- [x] Mobile Board
`;

const LEDGER = `
| Task | Priority | Status | Remaining blocker | Next action |
|---|---|---|---|---|
| Credential rotation | P0 | IN PROGRESS | none | rotate carefully |
| P0-4 editing | P0 | IN PROGRESS | parked | preserve untouched |
| Brain tasks store | P1 | VERIFIED COMPLETE | none | done |
| Voice reliability | P1 | IN PROGRESS | testing | continue |
`;

describe("checklist + ledger reconciliation", () => {
  it("preserves checklist order and lets the ledger win on disagreement, surfaced", () => {
    const checklist = parseChecklistTasks(CHECKLIST);
    const ledger = parseLedgerTasks(LEDGER);
    const { tasks, disagreements } = reconcileChecklistWithLedger(checklist, ledger);

    expect(tasks[0].title).toBe("Credential rotation");
    expect(tasks[0].status).toBe("active");
    expect(tasks[1].title).toBe("P0-4 editing");
    expect(tasks[1].status).toBe("parked");
    expect(tasks[2].title).toBe("Brain tasks store");
    expect(tasks[2].status).toBe("done");
    expect(tasks[3].title).toBe("Mobile Board");

    // Ledger-only row appended after checklist rows.
    expect(tasks[tasks.length - 1].title).toBe("Voice reliability");
    expect(tasks[tasks.length - 1].status).toBe("active");

    // Disagreements are surfaced, never silently resolved.
    const byTitle = new Map(disagreements.map((d) => [d.title, d]));
    expect(byTitle.get("Credential rotation")).toMatchObject({
      checklistStatus: "queued",
      ledgerStatus: "active",
      winner: "ledger",
      resolvedStatus: "active",
      surfaced: true,
    });
    expect(byTitle.get("Brain tasks store")).toMatchObject({
      checklistStatus: "queued",
      ledgerStatus: "done",
      winner: "ledger",
    });
  });

  it("parked items never become active even when the ledger says IN PROGRESS", () => {
    const checklist = parseChecklistTasks("- [ ] P0-4 editing — parked\n");
    const ledger = parseLedgerTasks(
      "| Task | Priority | Status |\n|---|---|---|\n| P0-4 editing | P0 | IN PROGRESS |\n",
    );
    const { tasks } = reconcileChecklistWithLedger(checklist, ledger);
    expect(tasks[0].parked).toBe(true);
    expect(tasks[0].status).toBe("parked");
    expect(tasks[0].status).not.toBe("active");
  });
});

describe("brain_tasks seeding", () => {
  it("is idempotent — re-seeding unchanged input writes nothing", async () => {
    const client = makeFakeClient();
    const first = await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: CHECKLIST, ledgerMarkdown: LEDGER },
      { client },
    );
    expect(first.written).toBeGreaterThan(0);
    expect(first.disagreements.length).toBeGreaterThan(0);

    const second = await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: CHECKLIST, ledgerMarkdown: LEDGER },
      { client },
    );
    expect(second.written).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.skippedUnchanged).toBe(first.written);
  });

  it("same owner + same task key in two projects gets distinct PKs (RC audit)", async () => {
    // Regression: id was task-<owner>-<taskKey[:40]> with no project, so
    // seeding a second project violated brain_tasks_pkey in real Postgres
    // (unique index is owner/project/task_key, PK is id alone).
    expect(brainTaskId("user_a", "proj_1", "k1")).not.toBe(
      brainTaskId("user_a", "proj_2", "k1"),
    );
    expect(brainTaskId("user_a", "proj_1", "a".repeat(50) + "x")).not.toBe(
      brainTaskId("user_a", "proj_1", "a".repeat(50) + "y"),
    );
    const client = makeFakeClient();
    await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: "- [ ] Shared title (P1)\n" },
      { client },
    );
    await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_2", checklistMarkdown: "- [ ] Shared title (P1)\n" },
      { client },
    );
    const p1 = await listBrainTasks(client, "user_a", "proj_1");
    const p2 = await listBrainTasks(client, "user_a", "proj_2");
    expect(p1).toHaveLength(1);
    expect(p2).toHaveLength(1);
    expect(p1[0].id).not.toBe(p2[0].id);
  });

  it("rejects a task payload containing a secret (canonical scanForSecrets)", async () => {
    const client = makeFakeClient();
    const secretChecklist = "- [ ] Rotate key " + ["sk", "live"].join("_") + "_1234567890abcdefghij1234 (P0)\n";
    await expect(
      seedBrainTasks(
        { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: secretChecklist },
        { client },
      ),
    ).rejects.toThrow(/secrets/i);
  });

  it("lists only the actor's tasks and excludes parked items from actionable", async () => {
    const client = makeFakeClient();
    await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: CHECKLIST, ledgerMarkdown: LEDGER },
      { client },
    );
    await seedBrainTasks(
      { ownerId: "user_b", projectId: "proj_1", checklistMarkdown: "- [ ] Other customer task (P1)\n" },
      { client },
    );
    const mine = await listBrainTasks(client, "user_a", "proj_1");
    expect(mine.every((t) => t.ownerId === "user_a")).toBe(true);
    expect(mine.some((t) => t.title.includes("Other customer"))).toBe(false);
    const active = actionableTasks(mine);
    expect(active.some((t) => t.parked)).toBe(false);
    expect(active.some((t) => t.title === "P0-4 editing")).toBe(false);
  });
});

describe("planner wiring — reuse ActionPlanner, do not build a new planner", () => {
  it("builds a plan from the cross-session actionable tasks in priority order", async () => {
    const client = makeFakeClient();
    await seedBrainTasks(
      { ownerId: "user_a", projectId: "proj_1", checklistMarkdown: CHECKLIST, ledgerMarkdown: LEDGER },
      { client },
    );
    const result = await getNextTasksWithPlan("user_a", "proj_1", { client });
    expect(result.tasks.length).toBeGreaterThan(0);
    expect(result.plan.steps).toHaveLength(result.tasks.length);
    expect(result.plan.steps[0].toolId).toBe("brain.task.read");
    expect((result.plan.steps[0].inputs as { title: string }).title).toBe(result.tasks[0].title);
    // Plan is planned, not executed: verifyPlanCompletion reports the pending steps honestly.
    expect(result.completion.pendingSteps).toBe(result.tasks.length);
    expect(result.completion.verified).toBe(false);
    expect(result.plan.phase).toBe("plan");
    expect(result.parked.every((t) => t.parked)).toBe(true);
    expect(result.tasks.some((t) => t.parked)).toBe(false);
  });
});

describe("live-check retention store", () => {
  it("keeps the most recent check per (capability, target) and rejects secrets", async () => {
    const client = makeFakeClient();
    await saveLiveCheck(client, "user_a", {
      capability: "weather.forecast",
      target: "Grand Haven, MI",
      checkedAt: "2026-12-24T12:00:00.000Z",
      resultSummary: "18F snow",
    });
    await saveLiveCheck(client, "user_a", {
      capability: "weather.forecast",
      target: "Grand Haven, MI",
      checkedAt: "2026-12-25T12:00:00.000Z",
      resultSummary: "22F clear",
    });
    const latest = await queryLatestLiveCheck(client, "user_a", "weather.forecast", "Grand Haven, MI");
    expect(latest?.checkedAt).toBe("2026-12-25T12:00:00.000Z");
    expect(latest?.resultSummary).toBe("22F clear");

    await expect(
      saveLiveCheck(client, "user_a", {
        capability: "hours",
        target: "Best Buy",
        checkedAt: "2026-12-25T12:00:00.000Z",
        resultSummary: "token: " + ["sk", "live"].join("_") + "_1234567890abcdefghij1234",
      }),
    ).rejects.toThrow(/secrets/i);
  });
});

describe("Greptile P1 regressions", () => {
  it("ledger blocker and next action survive reconciliation", () => {
    const { tasks } = reconcileChecklistWithLedger(
      parseChecklistTasks(CHECKLIST), parseLedgerTasks(LEDGER));
    expect(tasks[0]).toMatchObject({ blockedOn: "none", nextStep: "rotate carefully" });
    expect(tasks[tasks.length - 1]).toMatchObject({ blockedOn: "testing", nextStep: "continue" });
  });

  it("a blocker-only ledger edit (and a cleared blocker) is saved on re-seed", async () => {
    const client = makeFakeClient();
    const ledger = (blocker: string) =>
      "| Task | Priority | Status | Remaining blocker | Next action |\n" +
      "|---|---|---|---|---|\n" +
      `| Voice reliability | P1 | BLOCKED | ${blocker} | continue |\n`;
    const seed = (blocker: string) =>
      seedBrainTasks(
        { ownerId: "user_a", projectId: "proj_1", ledgerMarkdown: ledger(blocker) },
        { client },
      );

    await seed("testing");
    // Only the blocker changes — title/status/priority/nextStep identical.
    const edited = await seed("owner approval");
    expect(edited.updated).toBe(1);
    expect(edited.skippedUnchanged).toBe(0);
    let tasks = await listBrainTasks(client, "user_a", "proj_1");
    expect(tasks[0].blockedOn).toBe("owner approval");

    // Clearing the blocker is also a change that must save.
    const cleared = await seed("");
    expect(cleared.updated).toBe(1);
    tasks = await listBrainTasks(client, "user_a", "proj_1");
    expect(tasks[0].blockedOn).toBeNull();
  });

  it("expired live checks are not returned", async () => {
    const client = makeFakeClient();
    const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
    await saveLiveCheck(client, "user_a", {
      capability: "weather.forecast", target: "Spring Lake", checkedAt: old,
      resultSummary: "old", source: "nws",
    });
    expect(await queryLatestLiveCheck(client, "user_a", "weather.forecast", "Spring Lake")).toBeNull();
  });
});
