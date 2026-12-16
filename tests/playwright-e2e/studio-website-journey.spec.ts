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

// A publishable fixture: clean single-row header that passes the header
// standard, enough content for the design contract, and a full-love layout
// (sticky header, mobile menu, 5 local images, 8 sections, form, footer) so
// the build-quality publish gate can pass without weakening any safeguard.
const LOCAL_IMG =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI4MDAiIGhlaWdodD0iNTAwIj48L3N2Zz4=";

function htmlDocument(marker: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Maple Street Bakery</title>
  <style>.site-header{position:sticky;top:0}</style>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <header class="site-header">
    <div class="mx-auto flex max-w-6xl items-center justify-between px-4">
      <a href="/" class="logo text-green-600">Maple Street Bakery</a>
      <nav class="main-nav"><ul class="flex items-center gap-6">
        <li><a href="#services" class="text-base text-gray-900">Services</a></li>
        <li><a href="#about" class="text-base text-gray-900">About</a></li>
        <li><a href="#contact" class="text-base text-gray-900">Contact</a></li>
      </ul></nav>
      <a href="#contact" class="btn bg-green-600 text-white">Order Bread</a>
      <button class="menu-btn md:hidden" aria-label="Open menu">☰</button>
    </div>
  </header>
  <main id="site" data-e2e="${marker}">
    <section class="hero"><h1>Maple Street Bakery</h1><p>Fresh sourdough in Springfield — ${marker}</p><img src="${LOCAL_IMG}" alt="Fresh bread on a bakery counter"></section>
    <section id="services"><h2>Services</h2><p>Daily breads, pastries and custom orders made in our neighborhood bakery.</p><img src="${LOCAL_IMG}" alt="Bread loaves on display"></section>
    <section id="about"><h2>Gallery</h2><p>A look at the breads and baked goods we prepare each morning.</p><img src="${LOCAL_IMG}" alt="Pastries on a tray"></section>
    <section><h2>How it works</h2><p>Tell us what you need, choose a pickup time, and collect your order fresh.</p><img src="${LOCAL_IMG}" alt="Baker preparing dough"></section>
    <section><h2>Why choose us</h2><p>Small-batch baking with simple ingredients and friendly counter service.</p><img src="${LOCAL_IMG}" alt="Baker serving a customer"></section>
    <section><h2>Service area</h2><p>We serve neighbors across Springfield from our local bakery counter.</p></section>
    <section><h2>FAQ</h2><p>Questions about pickup, custom orders or ingredients? Ask our team any time.</p></section>
    <section id="contact"><h2>Order request</h2><form><label>Name <input name="name" type="text" /></label><label>What would you like? <input name="order" type="text" /></label><button type="submit">Send request</button></form></section>
  </main>
  <footer><p>Maple Street Bakery · Springfield</p></footer>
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
    test.setTimeout(150_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });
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

      // 8) Publishing safeguards in the isolated environment. The hosting
      // capability reports truthfully; when configured, the isolated env's
      // hosting base is loopback (NEXT_PUBLIC_SITE_URL) so a local publish can
      // be verified end-to-end without any external deployment. Any external
      // publicUrl is a hard failure (no production/external publish allowed).
      const deployments = await apiJson<{
        hosting?: { configured?: boolean; reason?: string };
        deployment?: { status?: string; urlVerified?: boolean; publicUrl?: string | null } | null;
      }>(context.request, page, `/api/studio-projects/${projectId}/deployments`);
      expect(deployments.status).toBe(200);
      expect(typeof deployments.body.hosting?.configured).toBe("boolean");

      const publishStatus = await apiJson<{
        published?: boolean;
        deployment?: unknown;
      }>(context.request, page, `/api/projects/${projectId}/publish`);
      expect(publishStatus.status).toBe(200);
      expect(publishStatus.body.published).toBe(false);
      expect(publishStatus.body.deployment).toBeNull();

      const publishAttempt = await apiFetch(
        context.request,
        page,
        `/api/projects/${projectId}/publish`,
        { method: "POST" },
      );
      const publishText = await publishAttempt.text();

      if (deployments.body.hosting?.configured !== true) {
        // Honest refusal path when no hosting backend is configured.
        expect(
          publishAttempt.status(),
          `publish must fail honestly when hosting is not configured, got ${publishAttempt.status()}: ${publishText.slice(0, 400)}`,
        ).toBe(502);
        const publishBody = JSON.parse(publishText) as { published?: boolean };
        expect(publishBody.published).not.toBe(true);
        const publishStatusAfter = await apiJson<{ published?: boolean }>(
          context.request,
          page,
          `/api/projects/${projectId}/publish`,
        );
        expect(publishStatusAfter.body.published).toBe(false);
      } else {
        // Local-first isolated publish path: must stay loopback-only.
        expect(
          publishAttempt.status(),
          `local isolated publish should succeed, got ${publishAttempt.status()}: ${publishText.slice(0, 600)}`,
        ).toBe(200);
        const publishBody = JSON.parse(publishText) as {
          published?: boolean;
          deploymentId?: string;
          publicUrl?: string;
          stablePublicUrl?: string | null;
          fileCount?: number;
        };
        expect(publishBody.published).toBe(true);
        expect(publishBody.deploymentId).toBeTruthy();
        expect(publishBody.publicUrl).toBeTruthy();
        for (const url of [publishBody.publicUrl, publishBody.stablePublicUrl].filter(
          (u): u is string => typeof u === "string" && u.length > 0,
        )) {
          const parsed = new URL(url);
          expect(
            ["127.0.0.1:3001", "localhost:3001"],
            `isolated publish must stay loopback, got ${url}`,
          ).toContain(parsed.host);
        }

        const served = await context.request.get(publishBody.publicUrl!);
        expect(served.status(), "published public URL should serve the site").toBe(200);
        expect(served.headers()["content-type"]).toContain("text/html");
        expect(await served.text()).toContain(MARKER_V2);
        if (publishBody.stablePublicUrl) {
          const stableServed = await context.request.get(publishBody.stablePublicUrl);
          expect(stableServed.status()).toBe(200);
          expect(await stableServed.text()).toContain(MARKER_V2);
        }

        const statusLive = await apiJson<{
          published?: boolean;
          stablePublicUrl?: string | null;
          deployment?: { status?: string; publicUrl?: string | null; urlVerified?: boolean } | null;
        }>(context.request, page, `/api/projects/${projectId}/publish`);
        expect(statusLive.status).toBe(200);
        expect(statusLive.body.published).toBe(true);
        expect(statusLive.body.deployment?.status).toBe("ready");
        expect(statusLive.body.deployment?.urlVerified).toBe(true);
        expect(statusLive.body.deployment?.publicUrl).toBeTruthy();

        // Unpublish safeguard: a live deployment can be taken offline, after
        // which both the snapshot URL and stable URL stop serving content.
        const unpublish = await apiJson<{ unpublished?: boolean; deploymentId?: string }>(
          context.request,
          page,
          `/api/projects/${projectId}/publish`,
          { method: "DELETE", data: { deploymentId: publishBody.deploymentId } },
        );
        expect(unpublish.status, "unpublish should succeed").toBe(200);
        expect(unpublish.body.unpublished).toBe(true);

        const statusAfter = await apiJson<{ published?: boolean }>(
          context.request,
          page,
          `/api/projects/${projectId}/publish`,
        );
        expect(statusAfter.status).toBe(200);
        expect(statusAfter.body.published).toBe(false);

        const gone = await context.request.get(publishBody.publicUrl!);
        expect(gone.status(), "unpublished site URL must stop serving").toBeGreaterThanOrEqual(400);
        if (publishBody.stablePublicUrl) {
          const stableGone = await context.request.get(publishBody.stablePublicUrl);
          expect(
            stableGone.status(),
            "unpublished stable URL must stop serving",
          ).toBeGreaterThanOrEqual(400);
        }
      }
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("missing entry page reports not_started and recovers after the index is written", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("studio-command-composer")).toBeVisible({ timeout: 30_000 });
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
