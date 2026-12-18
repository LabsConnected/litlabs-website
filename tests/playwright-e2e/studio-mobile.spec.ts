import { test, expect } from "./fixtures";
import {
  AUTH_STATE_A,
  skipUnlessStack,
  skipUnlessAuthedProject,
  createDisposableProject,
  deleteProject,
  writeFileText,
} from "./helpers";

/**
 * Isolated E2E — mobile Studio usability (phone viewport).
 *
 * Browser viewport checks at 390x844 and simulated Android keyboard 390x500
 * against the real authenticated Studio shell: reachable chat/composer, no
 * horizontal overflow, mobile tools sheet, project surface, and preview
 * reachable from the mobile UI. Visual pixel polish is not claimed; this is
 * structural usability evidence from the real render.
 */

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
});

test.describe("Studio mobile usability — phone viewport", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    skipUnlessAuthedProject(AUTH_STATE_A);
  });

  test("Studio loads on mobile, keeps chat/composer usable with simulated keyboard, and opens tools/preview", async ({
    page,
    context,
  }) => {
    test.setTimeout(150_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded", timeout: 90_000 });
    await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });
    expect(page.url()).toMatch(/\/studio(?:[/?#]|$)/);

    // Mobile chat-first home surface and composer.
    const sheet = page.getByTestId("litt-mobile-sheet");
    await expect(sheet).toBeVisible({ timeout: 30_000 });
    const composer = page.getByTestId("studio-command-composer");
    await expect(composer).toBeVisible({ timeout: 30_000 });
    const input = page.getByTestId("studio-command-input");
    await expect(input).toBeVisible();
    await input.fill("Build me a responsive neighborhood bakery website");
    await expect(input).toHaveValue("Build me a responsive neighborhood bakery website");
    await expect(page.getByTestId("studio-send-button")).toBeEnabled();

    // No horizontal overflow at phone width.
    const overflowAt390 = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflowAt390.scrollWidth).toBeLessThanOrEqual(overflowAt390.clientWidth + 1);

    // Simulated Android keyboard viewport (390x500): composer/input stay reachable.
    await input.focus();
    await page.setViewportSize({ width: 390, height: 500 });
    await expect(input).toBeVisible();
    await expect(composer).toBeVisible();
    const keyboardOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(keyboardOverflow.scrollWidth).toBeLessThanOrEqual(keyboardOverflow.clientWidth + 1);
    await page.setViewportSize({ width: 390, height: 844 });

    // Tools sheet opens from the mobile header and lists the Studio surfaces.
    const toolsButton = page.getByTestId("litt-mobile-tools-button");
    await expect(toolsButton).toBeVisible();
    await toolsButton.click();
    const toolsDialog = page.getByTestId("mobile-tools-dialog");
    await expect(toolsDialog).toBeVisible();
    for (const tool of ["code", "canvas", "preview", "files", "terminal", "activity"]) {
      await expect(page.getByTestId(`mobile-tool-${tool}`), `tool ${tool} should be available`).toBeVisible();
    }
    await toolsDialog.press("Escape");
    await expect(toolsDialog).toBeHidden();

    // Project creation + mobile project surface + preview via mobile tools.
    const projectId = await createDisposableProject(context.request, page, "e2e-mobile");
    try {
      await writeFileText(
        context.request,
        page,
        projectId,
        "index.html",
        `<!DOCTYPE html><html><body><h1>E2E-MOBILE-BAKERY</h1></body></html>`,
      );
      await page.goto(`/studio?project=${projectId}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });

      for (const width of [360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const box = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          box.scrollWidth,
          `no horizontal overflow at ${width}px on a project surface`,
        ).toBeLessThanOrEqual(box.clientWidth + 1);
      }
      await page.setViewportSize({ width: 390, height: 844 });

      // On a project-surface entry the chat sheet starts closed (the persisted
      // preference from the first nav is respected and the slim top bar offers
      // Back to chat). Return to the chat sheet before opening the tools menu.
      const backToChat = page.getByTestId("mobile-back-to-chat");
      if (await backToChat.isVisible().catch(() => false)) {
        await backToChat.click();
      }
      await expect(page.getByTestId("litt-mobile-sheet")).toBeVisible({ timeout: 30_000 });

      // Preview is reachable from the mobile tools sheet and returns to chat.
      await page.getByTestId("litt-mobile-tools-button").click();
      await expect(page.getByTestId("mobile-tools-dialog")).toBeVisible();
      await page.getByTestId("mobile-tool-preview").click();
      await expect(page.getByTestId("litt-mobile-sheet")).toBeHidden();
      await expect(page.getByTestId("mobile-back-to-chat")).toBeVisible();
      await page.getByTestId("mobile-back-to-chat").click();
      await expect(page.getByTestId("litt-mobile-sheet")).toBeVisible();
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });
});
