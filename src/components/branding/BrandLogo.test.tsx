import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("BrandLogo", () => {
  it("full variant wears Larry chosen wide logo, mark stays robot (Larry 2026-12-15)", () => {
    const source = readFileSync(join(process.cwd(), "src/components/branding/BrandLogo.tsx"), "utf8");
    expect(source).toContain("/brand/litt-robot-96.png");
    expect(source).toContain("/branding/littree-labstudios-logo.png");
    // Decorative (href=null) marks carry empty alt so they never read
    // as a second logo; linked marks keep their accessible names.
    expect(source).toContain('alt={href === null ? "" : "LiTTree LabStudios"}');
    expect(source).toContain('alt={href === null ? "" : "LiTT"}');
  });

  it("ships the current mark asset", () => {
    const source = readFileSync(join(process.cwd(), "public/brand/litt-robot-96.png"));
    expect(source.length).toBeGreaterThan(1_000);
  });

  it("ships the chosen wide logo asset", () => {
    const source = readFileSync(join(process.cwd(), "public/branding/littree-labstudios-logo.png"));
    expect(source.length).toBe(1_759_294);
  });
});
