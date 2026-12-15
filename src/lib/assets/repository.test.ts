import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Asset Lake repository — project scope must include generation_jobs
 * (round 10, diagnosis Q3a).
 *
 * image.generate persists exactly one record: a generation_jobs row
 * whose metadata.projectId binds it to the project. It never writes a
 * project_assets row. listStudioAssets used to consult generation_jobs
 * only under scope user/all, so the board Media panel — which reads
 * with scope "project" — could never display an agent-generated image
 * even in a perfect run. These tests pin the merge: a completed job
 * bound to the project appears under scope=project; jobs bound to
 * other projects and unbound jobs do not; user/all behavior is
 * unchanged.
 */

type Row = Record<string, unknown>;

const PROJECT_ID = "proj-1";
const INTERNAL_USER_ID = "user-internal-1";

function jobRow(overrides: Row): Row {
  return {
    id: "job-x",
    user_id: INTERNAL_USER_ID,
    modality: "image",
    provider: "pollinations",
    model: "flux",
    status: "completed",
    prompt: "a lion",
    request_id: "req-x",
    provider_job_id: null,
    actual_provider_cost_cents: null,
    littbits_charged: 0,
    refund_status: "none",
    asset_id: null,
    error: null,
    metadata: { durableUrl: "https://cdn.test/x.png", contentType: "image/png" },
    created_at: "2026-11-16T20:00:00.000Z",
    completed_at: "2026-11-16T20:00:05.000Z",
    ...overrides,
  };
}

const tables: Record<string, Row[]> = {
  users: [{ id: INTERNAL_USER_ID, clerk_id: "clerk-1" }],
  generation_jobs: [
    jobRow({
      id: "job-lion",
      metadata: {
        projectId: PROJECT_ID,
        durableUrl: "https://cdn.test/lion.png",
        contentType: "image/png",
      },
    }),
    jobRow({
      id: "job-other-project",
      metadata: {
        projectId: "proj-2",
        durableUrl: "https://cdn.test/other.png",
        contentType: "image/png",
      },
    }),
    jobRow({
      id: "job-unbound",
      metadata: { durableUrl: "https://cdn.test/unbound.png", contentType: "image/png" },
    }),
  ],
  user_media: [
    {
      id: "media-upload-1",
      user_id: INTERNAL_USER_ID,
      url: "https://cdn.test/upload.png",
      type: "image",
      caption: "test-upload.png",
      is_public: false,
      category: null,
      likes_count: 0,
      created_at: "2026-12-04T17:45:00.000Z",
    },
    {
      id: "media-other-user",
      user_id: "user-internal-2",
      url: "https://cdn.test/not-mine.png",
      type: "image",
      caption: "not-mine.png",
      is_public: false,
      category: null,
      likes_count: 0,
      created_at: "2026-12-04T17:46:00.000Z",
    },
  ],
  music_tracks: [],
};

/** Minimal chainable Supabase stub: select/eq/order/limit + awaitable. */
function makeQuery(table: string) {
  const filters: Array<[string, unknown]> = [];
  const applyFilters = () =>
    (tables[table] ?? []).filter((row) =>
      filters.every(([col, val]) => row[col] === val),
    );
  const query = {
    select: () => query,
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return query;
    },
    order: () => query,
    limit: () => query,
    maybeSingle: async () => ({ data: applyFilters()[0] ?? null, error: null }),
    then: (
      onFulfilled: (value: { data: Row[]; error: null }) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve({ data: applyFilters(), error: null }).then(onFulfilled, onRejected),
  };
  return query;
}

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: (table: string) => makeQuery(table) },
}));
vi.mock("@/lib/projects/project-repository", () => ({
  getProject: vi.fn(async () => ({ id: PROJECT_ID })),
}));
vi.mock("@/lib/visual-builds/repository", () => ({
  listProjectAssets: vi.fn(async () => []),
}));

import { listProjectAssets } from "@/lib/visual-builds/repository";
import type { ProjectAsset } from "@/lib/visual-builds/types";

const mockedListProjectAssets = vi.mocked(listProjectAssets);

import { listStudioAssets } from "@/lib/assets/repository";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listStudioAssets — generation_jobs under scope=project (round 10 Q3a)", () => {
  it("a completed image job bound to the project appears under scope=project", async () => {
    const { assets, error } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(error).toBeNull();
    const lion = assets.find((a) => a.id === "generation_job:job-lion");
    expect(lion).toBeDefined();
    expect(lion?.projectId).toBe(PROJECT_ID);
    expect(lion?.kind).toBe("image");
    expect(lion?.url).toBe("https://cdn.test/lion.png");
  });

  it("jobs bound to another project and unbound jobs stay out of the project surface", async () => {
    const { assets } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(assets.map((a) => a.id)).not.toContain("generation_job:job-other-project");
    expect(assets.map((a) => a.id)).not.toContain("generation_job:job-unbound");
  });

  it("scope=user still returns the user's jobs, bound and unbound (no regression)", async () => {
    const { assets } = await listStudioAssets({ clerkId: "clerk-1", scope: "user" });
    expect(assets.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        "generation_job:job-lion",
        "generation_job:job-other-project",
        "generation_job:job-unbound",
      ]),
    );
  });

  it("scope=all with a projectId returns the bound job exactly once", async () => {
    const { assets } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "all",
    });
    expect(assets.filter((a) => a.id === "generation_job:job-lion")).toHaveLength(1);
    // The all+projectId path keeps its existing strictness: jobs bound
    // elsewhere and unbound jobs are filtered by the project scope.
    expect(assets.map((a) => a.id)).not.toContain("generation_job:job-other-project");
  });
});

describe("listStudioAssets — user_media under scope=project (chat uploads)", () => {
  // Chat attachments (purpose "studio-attachment") persist ONLY as
  // user_media rows: /api/upload stores the file and registers the row
  // (registerUploadInMedia), and user_media carries no project binding.
  // The Studio Media panels read with scope "project", so when
  // user_media was consulted only under user/all, an uploaded photo
  // could never appear in the panel even though the upload and its
  // registration both succeeded (verified live 2026-12-04: chip Ready,
  // no error, Media stuck at its previous count across reloads). These
  // tests pin the merge, mirroring the generation_jobs fix above.
  it("a chat upload registered as user_media appears under scope=project", async () => {
    const { assets, error } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(error).toBeNull();
    const upload = assets.find((a) => a.id === "user_media:media-upload-1");
    expect(upload).toBeDefined();
    expect(upload?.kind).toBe("image");
    expect(upload?.url).toBe("https://cdn.test/upload.png");
    // user_media has no project binding — the asset stays account-owned.
    expect(upload?.projectId).toBeNull();
  });

  it("another user's user_media never leaks into the project surface", async () => {
    const { assets } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(assets.map((a) => a.id)).not.toContain("user_media:media-other-user");
  });

  it("the upload appears exactly once under scope=project (no double-count with project sources)", async () => {
    const { assets } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(assets.filter((a) => a.id === "user_media:media-upload-1")).toHaveLength(1);
  });

  it("scope=user still returns the upload (no regression)", async () => {
    const { assets } = await listStudioAssets({ clerkId: "clerk-1", scope: "user" });
    expect(assets.map((a) => a.id)).toContain("user_media:media-upload-1");
    expect(assets.map((a) => a.id)).not.toContain("user_media:media-other-user");
  });
});

describe("listStudioAssets — cross-source dedupe (same file, two source tables)", () => {
  // A chat upload persists as a user_media row. When a build places
  // that same file into the project, the SAME durable URL also gains a
  // project_assets row — each adapter mints a different canonical id,
  // so the Media grid showed the file twice (staging 2026-12-05:
  // test-upload.png listed twice, both blank). The read path must
  // collapse same-URL records to one, keeping the project-bound
  // record (project_assets are pushed first).
  it("the same URL in user_media and project_assets appears exactly once, as the project asset", async () => {
    mockedListProjectAssets.mockResolvedValue([
      {
        id: "pa-upload-1",
        projectId: PROJECT_ID,
        missionId: "m-1",
        buildId: "b-1",
        sourceType: "uploaded",
        provider: "",
        originalUrl: null,
        storedUrl: "https://cdn.test/upload.png",
        attribution: null,
        license: null,
        prompt: null,
        query: null,
        sectionKey: "test-upload.png",
        width: null,
        height: null,
        bytes: 1234,
        checksum: "abc",
        contentType: "image/png",
        inspection: {} as ProjectAsset["inspection"],
        selected: true,
        rejected: false,
        rejectionReason: null,
        createdAt: "2026-12-04T17:50:00.000Z",
        updatedAt: "2026-12-04T17:50:00.000Z",
      } satisfies ProjectAsset,
    ]);

    const { assets, error } = await listStudioAssets({
      clerkId: "clerk-1",
      projectId: PROJECT_ID,
      scope: "project",
    });
    expect(error).toBeNull();
    const sameUrl = assets.filter((a) => a.url === "https://cdn.test/upload.png");
    expect(sameUrl).toHaveLength(1);
    expect(sameUrl[0].id).toBe("project_asset:pa-upload-1");
  });
});
