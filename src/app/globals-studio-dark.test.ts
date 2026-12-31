import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * STUDIO DARK RE-SCOPE (owner decision, 2026-11-14) — source contract.
 *
 * The `.studio-shell` scope in globals.css carries the approved LIGHT
 * Studio design. When the effective theme mode is dark, a re-scope
 * block must re-point the Studio tokens at the theme's published root
 * variables (--bg-color / --box-bg / --border-color / --text-color /
 * --accent-color) so the Studio shell follows the applied skin —
 * for Signature, Larry's charcoal — instead of staying white/pale
 * mint (the 2026-11-14 patchwork). The light block must stay
 * byte-identical: it is the default presentation.
 */

const css = readFileSync(join(__dirname, "globals.css"), "utf8");

const darkStart = css.indexOf('html[data-theme-mode="dark"] .studio-shell {');
const systemStart = css.indexOf('html[data-theme-mode="system"] .studio-shell {');
const darkBlock = css.slice(darkStart, systemStart);
const systemBlock = css.slice(systemStart, css.indexOf("\n}\n", systemStart));

describe("globals.css — Studio dark re-scope", () => {
  it("has a dark re-scope for explicit Dark and for System under a dark OS", () => {
    expect(darkStart).toBeGreaterThan(-1);
    expect(systemStart).toBeGreaterThan(darkStart);
    expect(css).toContain("@media (prefers-color-scheme: dark)");
  });

  it("pins the dark Studio tokens to the plum prototype palette", () => {
    for (const block of [darkBlock, systemBlock]) {
      // Prototype alignment (2026-12-29): near-black plum, not the
      // charcoal account skin that read grey on staging.
      expect(block).toContain("--studio-bg: #140b22");
      expect(block).toContain("--studio-surface: #1c112e");
      expect(block).toContain("--studio-elevated: #261840");
      expect(block).toContain("--studio-card: #211436");
      expect(block).toContain("--studio-border: rgba(167, 139, 250, 0.22)");
      expect(block).toContain("--text-primary: #f5f0ff");
      expect(block).not.toContain("var(--box-bg)");
      // Purple ruling (Larry, 2026-12-26): dark Studio accent is pinned
      // purple, not the theme accent; on-accent stays white for contrast.
      expect(block).toContain("--color-accent: #a78bfa");
      expect(block).toContain("--color-accent-strong: #8b5cf6");
      expect(block).toContain("--color-on-accent: #ffffff");
      expect(block).toContain("--litt-primary: #a78bfa");
    }
  });

  it("pins the light .studio-shell block to the calm purple palette", () => {
    const lightStart = css.indexOf(".studio-shell {");
    const lightBlock = css.slice(lightStart, css.indexOf("}", lightStart));
    // Purple ruling (Larry, 2026-12-26): lavender surfaces, deep purple
    // primary; the old green family must not creep back in.
    expect(lightBlock).toContain("--studio-bg: #f1ebff");
    expect(lightBlock).toContain("--studio-surface: #ffffff");
    expect(lightBlock).toContain("--studio-border: #c4b5fd");
    expect(lightBlock).toContain("--text-primary: #1e1433");
    expect(lightBlock).toContain("--color-accent: #7c3aed");
    expect(lightBlock).toContain("--litt-primary: #7c3aed");
    expect(lightBlock).not.toContain("#e3edd8");
    expect(lightBlock).not.toContain("#86ac72");
    // The light block itself never references the theme root variables.
    expect(lightBlock).not.toContain("var(--box-bg)");
  });
});
