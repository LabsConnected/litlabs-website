import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Greptile thread: a synced legacy-only repo (projects.default_branch =
// 'develop', no studio_projects row) had push-to-develop auto-indexing
// skipped because the webhook's releaseBranch resolver only read
// studio_projects.github_default_branch and fell back to main/master.

const tableRows: Record<string, unknown[]> = {};
const selectCalls: Array<{ table: string; columns: string }> = [];

function makeBuilder(table: string) {
  const api: any = {
    select: (columns: string) => {
      selectCalls.push({ table, columns });
      return api;
    },
    eq: () => api,
    limit: () => api,
    insert: () => api,
    update: () => api,
    delete: () => api,
    single: async () => ({ data: (tableRows[table] ?? [])[0] ?? null, error: null }),
    maybeSingle: async () => ({ data: (tableRows[table] ?? [])[0] ?? null, error: null }),
    then: (resolve: (v: { data: unknown; error: null }) => void) =>
      resolve({ data: tableRows[table] ?? [], error: null }),
  };
  return api;
}

vi.mock("@/lib/github-app", () => ({ verifyWebhookSignature: () => true }));
vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: (table: string) => makeBuilder(table) },
}));
vi.mock("@/lib/brain/auto-index-trigger", () => ({
  runAutoIndexTrigger: vi.fn().mockResolvedValue({ status: "indexed" }),
}));
vi.mock("@/lib/brain/auto-index-docs", () => ({
  loadDocFactsFromRepo: vi.fn(),
}));

import { runAutoIndexTrigger } from "@/lib/brain/auto-index-trigger";

async function pushToDevelop() {
  const { POST } = await import("./route");
  const payload = JSON.stringify({
    repository: { full_name: "owner/repo" },
    ref: "refs/heads/develop",
    commits: [{ id: "abc1234", message: "work", author: { name: "A", email: "a@x" } }],
    head_commit: { id: "abc1234", message: "work", author: { name: "A" }, url: "https://x" },
    pusher: { name: "A" },
    installation: { id: 42 },
  });
  const req = new NextRequest("http://localhost/api/github/webhook", {
    method: "POST",
    body: payload,
    headers: { "x-hub-signature-256": "sha256=x", "x-github-event": "push" },
  });
  const res = await POST(req);
  expect(res.status).toBe(200);
  const deps = vi.mocked(runAutoIndexTrigger).mock.calls[0][3] as any;
  return deps;
}

describe("github webhook auto-index release branch", () => {
  beforeEach(() => {
    vi.mocked(runAutoIndexTrigger).mockClear();
    selectCalls.length = 0;
    for (const key of Object.keys(tableRows)) delete tableRows[key];
    tableRows.github_installations = [{ user_id: "owner_1" }];
    tableRows.github_webhook_events = [];
    tableRows.integration_projects = [];
  });

  it("resolves the legacy projects.default_branch for a legacy-only repo", async () => {
    tableRows.studio_projects = [];
    tableRows.projects = [{ id: "legacy_1", default_branch: "develop" }];

    const deps = await pushToDevelop();
    await expect(deps.releaseBranch("owner/repo")).resolves.toBe("develop");
    expect(selectCalls).toContainEqual(
      expect.objectContaining({ table: "projects", columns: expect.stringContaining("default_branch") }),
    );
  });

  it("prefers the studio default branch when a studio row exists", async () => {
    tableRows.studio_projects = [{ id: "studio_1", github_default_branch: "release" }];
    tableRows.projects = [{ id: "legacy_1", default_branch: "develop" }];

    const deps = await pushToDevelop();
    await expect(deps.releaseBranch("owner/repo")).resolves.toBe("release");
  });

  it("falls back to legacy when the studio branch is empty", async () => {
    tableRows.studio_projects = [{ id: "studio_1", github_default_branch: null }];
    tableRows.projects = [{ id: "legacy_1", default_branch: "develop" }];

    const deps = await pushToDevelop();
    await expect(deps.releaseBranch("owner/repo")).resolves.toBe("develop");
  });
});
