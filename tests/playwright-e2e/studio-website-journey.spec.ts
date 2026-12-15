import { test, expect } from "./fixtures";
import {
  BASE,
  AUTH_STATE_A,
  skipUnlessStack,
  skipUnlessAuthedProject,
  freshAuthHeader,
  apiFetch,
  apiJson,
  createDisposableProject,
  deleteProject,
  deleteFile,
  writeFileText,
  readFileText,
} from "./helpers";

/**
 * Isolated E2E — Studio website-building customer journey (static website).
 *
 * Drives the real authenticated Studio routes against the disposable Supabase
 * stack + scratch terminal-server:
 *   project creation -> file writes (index.html/styles.css/app.js) ->
 *   live static preview (real HTML served through /api/preview) ->
 *   in-place edit reflected in preview -> reload persistence ->
 *   publish-readiness -> real ZIP export -> honest publish gating.
 *
 * The only mocked part here is AI inference (the separate llm.ts mock); no
 * real model is claimed by this suite. Real free-provider inference is
 * qualified separately by scripts/studio-free-provider-smoke.ts.
 */

const MARKER_V1 = "E2E-BAKERY-V1";
const MARKER_V2 = "E2E-BAKERY-V2";
const STYLE_MARKER = "E2E-BAKERY-STYLE";
const SCRIPT_MARKER = "E2E-BAKERY-JS";

function htmlDocument(marker: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Maple Street Bakery</title>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <header><h1>Maple Street Bakery</h1></header>
  <main id="site" data-e2e="${marker}">
    <p>Fresh sourdough in Springfield — ${marker}</p>
  </main>
  <script src="app.js"></script>
</body>
</html>`;
}

async function getPreviewStatus(
  request: Parameters<typeof apiJson>[0],
  page: Parameters<typeof apiJson>[1],
  projectId: string,
): Promise<{
  runtimeStatus: string;
  previewUrl: string | null;
  starterContent?: boolean;
  framework?: string;
}> {
  const { status, body } = await apiJson<{
    runtimeStatus: string;
    previewUrl: string | null;
    starterContent?: boolean;
    framework?: string;
  }>(request, page, `/api/studio-projects/${projectId}/preview`);
  expect(status).toBe(200);
  return body;
}

test.describe("Studio website journey — static site", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    skipUnlessAuthedProject(AUTH_STATE_A);
  });

  test("create, preview, edit, persist, readiness, export and honest publish gate", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page, "e2e-web");
    try {
      // 1) Write a complete static website into the real project workspace.
      await writeFileText(context.request, page, projectId, "index.html", htmlDocument(MARKER_V1));
      await writeFileText(
        context.request,
        page,
        projectId,
        "styles.css",
        `body { font-family: system-ui, sans-serif; } /* ${STYLE_MARKER} */`,
      );
      await writeFileText(
        context.request,
        page,
        projectId,
        "app.js",
        `document.documentElement.dataset.e2e = "${SCRIPT_MARKER}";`,
      );

      expect(await readFileText(context.request, page, projectId, "index.html")).toContain(
        MARKER_V1,
      );
      expect(await readFileText(context.request, page, projectId, "styles.css")).toContain(
        STYLE_MARKER,
      );

      // 2) Preview status reports ready with a real static preview URL.
      const ready = await getPreviewStatus(context.request, page, projectId);
      expect(ready.runtimeStatus).toBe("ready");
      expect(ready.previewUrl, "static preview URL must be returned").toBeTruthy();
      expect(ready.previewUrl).toMatch(new RegExp(`^/api/preview/${projectId}/`));

      // 3) The preview serves the real HTML with security headers and
      // token-authorized local script asset.
      const previewResp = await context.request.get(`${BASE}${ready.previewUrl}`, {
        headers: await freshAuthHeader(page),
      });
      expect(previewResp.status()).toBe(200);
      expect(previewResp.headers()["content-type"]).toContain("text/html");
      expect(previewResp.headers()["content-security-policy"]).toContain("sandbox");
      expect(previewResp.headers()["x-content-type-options"]).toBe("nosniff");
      const previewHtmlV1 = await previewResp.text();
      expect(previewHtmlV1).toContain(MARKER_V1);
      const scriptMatch = previewHtmlV1.match(/<script[^>]+src="([^"]*app\.js[^"]*)"/i);
      expect(
        scriptMatch,
        "preview must rewrite the local script to a token-authorized URL",
      ).toBeTruthy();
      const scriptUrl = new URL(scriptMatch![1], BASE).toString();
      const scriptResp = await context.request.get(scriptUrl);
      expect(scriptResp.status(), "token-authorized script asset should be served").toBe(200);
      expect(await scriptResp.text()).toContain(SCRIPT_MARKER);

      // 4) Edit the site in place; preview reflects the new content without a
      // dev-server restart.
      await writeFileText(context.request, page, projectId, "index.html", htmlDocument(MARKER_V2));
      const previewRespV2 = await context.request.get(`${BASE}${ready.previewUrl}`, {
        headers: await freshAuthHeader(page),
      });
      expect(previewRespV2.status()).toBe(200);
      const previewHtmlV2 = await previewRespV2.text();
      expect(previewHtmlV2).toContain(MARKER_V2);
      expect(previewHtmlV2).not.toContain(MARKER_V1);

      // 5) Persistence across a full browser reload of the project.
      await page.goto(`/studio?project=${projectId}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });
      expect(await readFileText(context.request, page, projectId, "index.html")).toContain(
        MARKER_V2,
      );
      const projectResp = await apiJson<{ project?: { id?: string; name?: string } }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}`,
      );
      expect(projectResp.status).toBe(200);
      expect(projectResp.body.project?.id).toBe(projectId);

      const reloadedPreview = await getPreviewStatus(context.request, page, projectId);
      expect(reloadedPreview.runtimeStatus).toBe("ready");
      const previewAfterReload = await context.request.get(
        `${BASE}${reloadedPreview.previewUrl}`,
        { headers: await freshAuthHeader(page) },
      );
      expect(previewAfterReload.status()).toBe(200);
      expect(await previewAfterReload.text()).toContain(MARKER_V2);

      // 6) Publish readiness reports the real workspace inventory.
      const readiness = await apiJson<{
        checkable?: boolean;
        hasIndexHtml?: boolean;
        fileCount?: number;
        warnings?: Array<{ code?: string }>;
      }>(
        context.request,
        page,
        `/api/studio-projects/${projectId}/publish-readiness`,
      );
      expect(readiness.status).toBe(200);
      expect(readiness.body.checkable).toBe(true);
      expect(readiness.body.hasIndexHtml).toBe(true);
      expect(readiness.body.fileCount ?? 0).toBeGreaterThanOrEqual(3);
      const codes = (readiness.body.warnings ?? []).map((w) => w.code);
      expect(codes, "a complete static site must not warn missing-index").not.toContain(
        "missing-index",
      );

      // 7) Real ZIP export contains the workspace files.
      const exportResp = await apiFetch(
        context.request,
        page,
        `/api/studio-projects/${projectId}/export`,
      );
      expect(exportResp.status()).toBe(200);
      const zip = await exportResp.body();
      expect(zip.length).toBeGreaterThan(50);
      expect(zip[0]).toBe(0x50); // "P"
      expect(zip[1]).toBe(0x4b); // "K"

      // 8) Publishing is gated honestly in the isolated environment: no
      // hosting backend is configured, so publish refuses and nothing is
      // recorded as live. No external deployment is attempted.
      const deployments = await apiJson<{
        hosting?: { configured?: boolean };
        deployment?: unknown;
      }>(context.request, page, `/api/studio-projects/${projectId}/deployments`);
      expect(deployments.status).toBe(200);
      expect(
        deployments.body.hosting?.configured,
        "isolated E2E must never have a configured hosting backend",
      ).toBe(false);

      const publishStatus = await apiJson<{ published?: boolean; deployment?: unknown }>(
        context.request,
        page,
        `/api/projects/${projectId}/publish`,
      );
      expect(publishStatus.status).toBe(200);
      expect(publishStatus.body.published).toBe(false);
      expect(publishStatus.body.deployment).toBeNull();

      const publishAttempt = await apiFetch(
        context.request,
        page,
        `/api/projects/${projectId}/publish`,
        { method: "POST" },
      );
      expect(
        publishAttempt.status(),
        "publish must fail honestly when hosting is not configured",
      ).toBe(502);
      const publishBody = (await publishAttempt.json()) as { published?: boolean };
      expect(publishBody.published).not.toBe(true);

      const publishStatusAfter = await apiJson<{ published?: boolean }>(
        context.request,
        page,
        `/api/projects/${projectId}/publish`,
      );
      expect(publishStatusAfter.body.published).toBe(false);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("missing entry page reports not_started and recovers after the index is written", async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page, "e2e-recover");
    try {
      // Before any real content is written, the seeded welcome scaffold must
      // never be reported as a ready preview. (If workspace provisioning has
      // not landed yet, /preview reports not_started with no previewUrl.)
      const initial = await getPreviewStatus(context.request, page, projectId);
      expect(initial.runtimeStatus).toBe("not_started");
      expect(initial.previewUrl).toBeNull();

      await writeFileText(
        context.request,
        page,
        projectId,
        "index.html",
        htmlDocument(MARKER_V1),
      );
      const ready = await getPreviewStatus(context.request, page, projectId);
      expect(ready.runtimeStatus).toBe("ready");
      expect(ready.previewUrl).toBeTruthy();

      // Remove the entry page: preview must report not_started truthfully, not
      // keep serving stale ready state.
      await deleteFile(context.request, page, projectId, "index.html");
      const missing = await getPreviewStatus(context.request, page, projectId);
      expect(missing.runtimeStatus).toBe("not_started");
      expect(missing.previewUrl).toBeNull();

      // Recovery: restore the entry page and preview becomes ready again.
      await writeFileText(
        context.request,
        page,
        projectId,
        "index.html",
        htmlDocument(MARKER_V2),
      );
      const recovered = await getPreviewStatus(context.request, page, projectId);
      expect(recovered.runtimeStatus).toBe("ready");
      expect(recovered.previewUrl).toBeTruthy();
      const resp = await context.request.get(`${BASE}${recovered.previewUrl}`, {
        headers: await freshAuthHeader(page),
      });
      expect(resp.status()).toBe(200);
      expect(await resp.text()).toContain(MARKER_V2);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });
});
