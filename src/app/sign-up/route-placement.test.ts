/**
 * Visitor fix (2026-12-17): the sign-up route used to live inside
 * the (app) route group, so a first-time visitor's phone downloaded
 * the whole Studio shell (LayoutShell + Profile/Wallet/Media/
 * YouTube/Music/GlobalLitt providers) before the Clerk form could
 * paint — 25 JS chunks vs sign-in's 20. The route now sits at top
 * level next to sign-in (route groups do not affect the URL, so
 * /sign-up is unchanged). This guard pins the placement: if the
 * page ever moves back under (app), this test fails before the
 * slow first paint returns.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("sign-up route placement", () => {
  it("lives at top level, outside the (app) shell group", () => {
    const root = process.cwd();
    expect(
      existsSync(path.join(root, "src/app/sign-up/[[...sign-up]]/page.tsx")),
    ).toBe(true);
    expect(existsSync(path.join(root, "src/app/(app)/sign-up"))).toBe(false);
  });
});
