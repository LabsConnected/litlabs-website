import { test, expect } from "./fixtures";
import {
  BASE,
  AUTH_STATE_A,
  AUTH_STATE_B,
  authStateReady,
  skipUnlessStack,
  skipUnlessAuthedProject,
  freshAuthHeader,
  apiFetch,
  apiJson,
  createDisposableProject,
  deleteProject,
  writeFileText,
  readFileText,
  createConversation,
} from "./helpers";

/**
 * Isolated E2E — customer account and project isolation.
 *
 * Two real Clerk DEV-instance users (A primary, B isolation user created in
 * auth.setup.ts) exercise the live ownership boundaries:
 *   - anonymous requests are rejected (401) on every Studio API;
 *   - user B cannot read, rename, delete, list, preview, publish, export or
 *     write files for user A's project (no ownership oracle);
 *   - user B's own lists never include user A's projects/conversations;
 *   - user A's project and files remain unchanged after B's attempts.
 */

const SYNTHETIC_ID = "00000000-0000-0000-0000-000000000001";
const MARKER = "E2E-ISOLATION-OWNER-A";

test.describe("Studio isolation — anonymous requests must be 401", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    test.skip(test.info().project.name !== "e2e-anonymous", "anonymous-only assertions");
  });

  test("anonymous Studio API calls are rejected", async ({ request }) => {
    const checks: Array<{ label: string; run: () => Promise<{ status(): number }> }> = [
      { label: "GET projects", run: () => request.get("/api/studio-projects") },
      {
        label: "POST projects",
        run: () =>
          request.post("/api/studio-projects", {
            data: { sourceType: "managed", name: "anon-attempt", templateId: "blank-static" },
          }),
      },
      { label: "GET project", run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}`) },
      {
        label: "GET files",
        run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}/files?path=.`),
      },
      {
        label: "POST files write",
        run: () =>
          request.post(`/api/studio-projects/${SYNTHETIC_ID}/files`, {
            data: { action: "write", path: "index.html", content: "x" },
          }),
      },
      {
        label: "GET preview status",
        run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}/preview`),
      },
      {
        label: "GET preview document",
        run: () => request.get(`/api/preview/${SYNTHETIC_ID}/index.html`),
      },
      {
        label: "GET publish status",
        run: () => request.get(`/api/projects/${SYNTHETIC_ID}/publish`),
      },
      {
        label: "POST publish",
        run: () => request.post(`/api/projects/${SYNTHETIC_ID}/publish`),
      },
      {
        label: "GET publish readiness",
        run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}/publish-readiness`),
      },
      { label: "GET deployments", run: () => request.get("/api/deployments") },
      { label: "GET conversations", run: () => request.get("/api/studio/conversations") },
      { label: "GET checkpoints", run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}/checkpoints`) },
      { label: "GET export", run: () => request.get(`/api/studio-projects/${SYNTHETIC_ID}/export`) },
    ];
    for (const check of checks) {
      const resp = await check.run();
      expect(resp.status(), `${check.label} must return 401 for anonymous`).toBe(401);
    }
  });
});

test.describe("Studio isolation — cross-account ownership", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    skipUnlessAuthedProject(AUTH_STATE_A);
  });

  test("user B cannot read, write, delete, preview, publish or list user A's project", async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(120_000);
    test.skip(
      !authStateReady(AUTH_STATE_B),
      "second Clerk dev user storage state missing (auth.setup.ts must create user B)",
    );

    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page, "e2e-iso-a");
    let conversationId: string | null = null;
    const bContext = await browser.newContext({
      storageState: AUTH_STATE_B,
      baseURL: BASE,
    });
    const bPage = await bContext.newPage();
    try {
      await writeFileText(
        context.request,
        page,
        projectId,
        "index.html",
        `<!DOCTYPE html><html><body><h1>${MARKER}</h1></body></html>`,
      );
      const conv = await createConversation(context.request, page, projectId);
      conversationId = conv.id;

      const ownerProject = await apiJson<{ project?: { name?: string } }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}`,
      );
      const ownerName = ownerProject.body.project?.name ?? "";
      const ownerPreview = await apiJson<{ previewUrl?: string | null }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}/preview`,
      );
      expect(ownerPreview.body.previewUrl).toBeTruthy();

      // Sign in as the second real Clerk user in its own browser context.
      await bPage.goto("/studio", { waitUntil: "domcontentloaded", timeout: 90_000 });
      await expect(bPage.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });
      const headersB = await freshAuthHeader(bPage);

      // B's project list must not include A's project.
      const listB = await bContext.request.get(`${BASE}/api/studio-projects`, {
        headers: headersB,
      });
      expect(listB.status()).toBe(200);
      const listBody = (await listB.json()) as { projects?: Array<{ id?: string }> };
      expect((listBody.projects ?? []).map((p) => p.id)).not.toContain(projectId);

      // Strict 404 (never 200/403) for project-scoped ownership checks.
      const notFoundChecks: Array<{
        label: string;
        url: string;
        method?: string;
        data?: unknown;
      }> = [
        { label: "GET project", url: `/api/studio-projects/${projectId}` },
        {
          label: "PATCH project",
          url: `/api/studio-projects/${projectId}`,
          method: "PATCH",
          data: { name: "hijacked-by-b" },
        },
        {
          label: "DELETE project",
          url: `/api/studio-projects/${projectId}`,
          method: "DELETE",
        },
        {
          label: "GET files list",
          url: `/api/studio-projects/${projectId}/files?path=.`,
        },
        {
          label: "POST file read",
          url: `/api/studio-projects/${projectId}/files`,
          method: "POST",
          data: { action: "read", path: "index.html" },
        },
        {
          label: "POST file write",
          url: `/api/studio-projects/${projectId}/files`,
          method: "POST",
          data: { action: "write", path: "index.html", content: "pwned-by-b" },
        },
        {
          label: "POST file delete",
          url: `/api/studio-projects/${projectId}/files`,
          method: "POST",
          data: { action: "delete", path: "index.html" },
        },
        {
          label: "GET preview status",
          url: `/api/studio-projects/${projectId}/preview`,
        },
        {
          label: "GET preview document",
          url: `/api/preview/${projectId}/index.html`,
        },
        {
          label: "GET checkpoints",
          url: `/api/studio-projects/${projectId}/checkpoints`,
        },
        {
          label: "GET publish status",
          url: `/api/projects/${projectId}/publish`,
        },
        {
          label: "POST publish",
          url: `/api/projects/${projectId}/publish`,
          method: "POST",
        },
        {
          label: "GET deployments",
          url: `/api/studio-projects/${projectId}/deployments`,
        },
        {
          label: "GET publish readiness",
          url: `/api/studio-projects/${projectId}/publish-readiness`,
        },
      ];
      for (const check of notFoundChecks) {
        const resp = await bContext.request.fetch(`${BASE}${check.url}`, {
          method: check.method ?? "GET",
          headers: {
            ...headersB,
            ...(check.data !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(check.data !== undefined ? { data: check.data } : {}),
        });
        expect(
          resp.status(),
          `${check.label} by user B must be 404 (got ${resp.status()})`,
        ).toBe(404);
        expect(await resp.text(), `${check.label} must not leak A's content`).not.toContain(
          MARKER,
        );
      }

      // Export and checkpoint creation must at least not succeed or leak data.
      const exportB = await bContext.request.get(
        `${BASE}/api/studio-projects/${projectId}/export`,
        { headers: headersB },
      );
      expect(exportB.ok(), "user B must not export user A's project").toBe(false);

      const checkpointB = await apiFetch(bContext.request, bPage, `/api/studio-projects/${projectId}/checkpoints`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        data: { label: "b-injected-checkpoint" },
      });
      expect([200, 201], "user B must not create a checkpoint on A's project").not.toContain(
        checkpointB.status(),
      );

      // B cannot create a conversation bound to A's project.
      const convB = await bContext.request.post(`${BASE}/api/studio/conversations`, {
        headers: { ...headersB, "Content-Type": "application/json" },
        data: { projectId, forceNew: true },
      });
      expect([200, 201], "user B must not create a conversation in A's project").not.toContain(
        convB.status(),
      );

      // B's own conversation list must not include A's conversation.
      const convListB = await bContext.request.get(`${BASE}/api/studio/conversations`, {
        headers: headersB,
      });
      expect(convListB.status()).toBe(200);
      const convListBody = (await convListB.json()) as {
        conversations?: Array<{ id?: string }>;
      };
      expect((convListBody.conversations ?? []).map((c) => c.id)).not.toContain(
        conversationId,
      );

      // Verify A's resources were not mutated.
      const after = await apiJson<{ project?: { id?: string; name?: string } }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}`,
      );
      expect(after.status).toBe(200);
      expect(after.body.project?.id).toBe(projectId);
      expect(after.body.project?.name).toBe(ownerName);
      expect(await readFileText(context.request, page, projectId, "index.html")).toContain(
        MARKER,
      );
      const previewAfter = await apiJson<{ runtimeStatus?: string; previewUrl?: string | null }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}/preview`,
      );
      expect(previewAfter.body.runtimeStatus).toBe("ready");
      expect(previewAfter.body.previewUrl).toBeTruthy();
    } finally {
      await bContext.close();
      if (conversationId) {
        // Project deletion is the cleanup; conversation rows belong to the
        // disposable project test user and do not affect other tests.
      }
      await deleteProject(context.request, page, projectId);
    }
  });
});
