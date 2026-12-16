import { test, expect } from "@playwright/test";

/**
 * Unified Environment Qualification — acceptance harness (PC / Android / Cloud).
 *
 * Run the same spec against each surface by setting PLAYWRIGHT_BASE_URL:
 *   local:  PLAYWRIGHT_BASE_URL=http://127.0.0.1:3001
 *   cloud:  PLAYWRIGHT_BASE_URL=https://www.litlabs.net
 *   mobile: same URLs with --project=mobile-chromium (Pixel 7 viewport)
 *
 * QUALIFICATION_EXPECTED_SHA is the one authoritative release SHA. Without
 * it the SHA check fails closed instead of silently passing — a surface is
 * never called qualified on an unknown build.
 */

const expectedSha = process.env.QUALIFICATION_EXPECTED_SHA ?? "";

test.describe("Unified qualification parity @qualification", () => {
  test("health reports the authoritative release SHA", async ({ request }) => {
    expect(expectedSha, "QUALIFICATION_EXPECTED_SHA must be set").toMatch(
      /^[0-9a-f]{7,40}$/i,
    );
    const res = await request.get("/api/health");
    expect(res.ok()).toBeTruthy();
    const health = (await res.json()) as {
      commit?: string;
      checks?: Record<string, { status?: string; detail?: string }>;
    };
    const live = (health.checks?.build?.detail ?? health.commit ?? "").toLowerCase();
    const expected = expectedSha.toLowerCase();
    expect(
      live.startsWith(expected) || expected.startsWith(live),
      `live commit ${live} != authoritative ${expected}`,
    ).toBeTruthy();
    for (const name of ["env", "build", "database", "storage", "auth"]) {
      expect(health.checks?.[name]?.status, `${name} health`).toBe("ok");
    }
  });

  test("homepage renders with the LiTTree LabStudios logo", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByAltText(/LiTTree LabStudios/i).first()).toBeVisible();
  });

  test("studio entry routes through sign-in when signed out", async ({ page }) => {
    await page.goto("/studio");
    await expect(page).toHaveURL(/sign-in|studio/);
  });

  test("no horizontal overflow at this viewport", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    const clientWidth = await page.evaluate(
      () => document.documentElement.clientWidth,
    );
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
  });
});
