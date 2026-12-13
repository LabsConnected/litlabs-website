import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("BrandLogo", () => {
  it("uses the current LiTT robot mark, never the old colorful oval (Larry 2026-12-13)", () => {
    const source = readFileSync(join(process.cwd(), "src/components/branding/BrandLogo.tsx"), "utf8");
    expect(source).toContain("/brand/litt-robot-96.png");
    expect(source).not.toContain("littree-labstudios-logo");
    expect(source).toContain('alt="LiTT"');
  });

  it("ships the current mark asset", () => {
    const source = readFileSync(join(process.cwd(), "public/brand/litt-robot-96.png"));
    expect(source.length).toBeGreaterThan(1_000);
  });
});
