import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  STUDIO_TOP_BAR_COLORS,
  mobileMenuCanScrollRight,
  topBarColorsFor,
} from "./AppShell";

/**
 * Wave-3 Finding 1 — chrome clash (Larry's screenshot, 2026-11-10).
 *
 * The Studio page content is light-locked by the `.studio-shell` token
 * scope in globals.css (approved design: the Studio frame does not flip
 * dark with the visual pack). The AppShell top bar renders OUTSIDE that
 * scope and colors itself from the account theme's resolvedColors, so
 * under any dark preset it painted a black bar over the light Studio.
 * On Studio routes the bar must carry the Studio palette explicitly —
 * the same pattern the portaled Studio menus already use — while every
 * other route keeps following the active theme untouched.
 *
 * 2026-11-14: the Studio now follows the theme in Dark mode (globals.css
 * STUDIO DARK RE-SCOPE), so the Studio palette is carried only while
 * the effective mode is light; in Dark the bar follows the theme.
 */

const DARK_THEME = {
  bgColor: "#07050d",
  textColor: "#f4f1ea",
  textMuted: "#8f8a9e",
  linkColor: "#a78bfa",
  headerColor: "#f4f1ea",
  borderColor: "#2b2440",
  accentColor: "#8b5cf6",
  boxBg: "#120d24",
  success: "#25e08a",
  warning: "#ffb020",
};

describe("topBarColorsFor", () => {
  it("leaves non-Studio routes on the active theme, untouched (same object)", () => {
    expect(topBarColorsFor(DARK_THEME, false)).toBe(DARK_THEME);
  });

  it("carries the Studio palette on Studio routes", () => {
    const T = topBarColorsFor(DARK_THEME, true);
    expect(T.bgColor).toBe("#ffffff");
    expect(T.textColor).toBe("#1e1433");
    expect(T.textMuted).toBe("#6b5f7d");
    expect(T.accentColor).toBe("#7c3aed");
    expect(T.borderColor).toBe("#c4b5fd");
    expect(T.boxBg).toBe("#ffffff");
  });

  it("in Dark the Studio route carries the plum Studio palette", () => {
    // Prototype alignment (2026-12-29): dark Studio is plum; the bar
    // carries that palette explicitly instead of the charcoal theme.
    const T = topBarColorsFor(DARK_THEME, true, true);
    expect(T.bgColor).toBe("#1c112e");
    expect(T.boxBg).toBe("#261840");
    expect(T.textColor).toBe("#f5f0ff");
    expect(T.accentColor).toBe("#a78bfa");
    expect(T.success).toBe(DARK_THEME.success);
  });

  it("preserves theme keys the Studio palette does not define", () => {
    const T = topBarColorsFor(DARK_THEME, true);
    expect(T.success).toBe(DARK_THEME.success);
    expect(T.warning).toBe(DARK_THEME.warning);
  });
});

describe("Studio top-bar palette stays in lockstep with the design tokens", () => {
  const css = readFileSync(join(__dirname, "../app/globals.css"), "utf8");
  const shellBlock = css.slice(css.indexOf(".studio-shell {"), css.indexOf("}", css.indexOf(".studio-shell {")));

  function token(name: string): string {
    const match = shellBlock.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
    if (!match) throw new Error(`token ${name} not found in .studio-shell block`);
    return match[1].toLowerCase();
  }

  it("mirrors the .studio-shell token values in globals.css", () => {
    expect(STUDIO_TOP_BAR_COLORS.bgColor?.toLowerCase()).toBe(token("--studio-surface"));
    expect(STUDIO_TOP_BAR_COLORS.borderColor?.toLowerCase()).toBe(token("--studio-border"));
    expect(STUDIO_TOP_BAR_COLORS.textColor?.toLowerCase()).toBe(token("--text-primary"));
    expect(STUDIO_TOP_BAR_COLORS.textMuted?.toLowerCase()).toBe(token("--text-muted"));
    expect(STUDIO_TOP_BAR_COLORS.accentColor?.toLowerCase()).toBe(token("--color-accent"));
    expect(STUDIO_TOP_BAR_COLORS.boxBg?.toLowerCase()).toBe(token("--studio-elevated"));
  });

  it("the TopBar actually resolves its colors through topBarColorsFor", () => {
    const source = readFileSync(join(__dirname, "AppShell.tsx"), "utf8");
    expect(source).toContain("topBarColorsFor(resolvedColors, isStudio, effectiveDark)");
    // The identity dock must receive the same effective colors, or the
    // account menu would keep painting the account theme over Studio.
    expect(source).toContain("<IdentityDock T={T} />");
  });
});

/**
 * Mobile main menu edge fade (Larry, 2026-12-18 phone walk): the
 * phone nav row clipped its last item mid-word ("Dep…") with
 * nothing to show the row scrolls. While more items sit off the
 * right edge, a gradient fade rides that edge; it never blocks
 * taps, and it disappears when the row fits or is scrolled to its
 * end. jsdom has no layout, so the fade's decision is pinned as the
 * pure mobileMenuCanScrollRight check plus the rendered overlay's
 * contract in source.
 */
describe("mobileMenuCanScrollRight", () => {
  it("is false without an element", () => {
    expect(mobileMenuCanScrollRight(null)).toBe(false);
  });

  it("is false when the row fits outright", () => {
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 300, clientWidth: 300, scrollLeft: 0 }),
    ).toBe(false);
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 280, clientWidth: 300, scrollLeft: 0 }),
    ).toBe(false);
  });

  it("is true while items sit off the right edge", () => {
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 }),
    ).toBe(true);
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 600, clientWidth: 300, scrollLeft: 120 }),
    ).toBe(true);
  });

  it("is false once the row is scrolled to its end (1px tolerance)", () => {
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 600, clientWidth: 300, scrollLeft: 300 }),
    ).toBe(false);
    expect(
      mobileMenuCanScrollRight({ scrollWidth: 600, clientWidth: 300, scrollLeft: 299 }),
    ).toBe(false);
  });
});

describe("Mobile main menu renders the edge fade under its contract", () => {
  const source = readFileSync(join(__dirname, "AppShell.tsx"), "utf8");

  it("renders the fade overlay only from the scroll state, tap-transparent", () => {
    expect(source).toContain('data-testid="mobile-main-menu-fade"');
    // The fade must never block a tap on the item it overlaps.
    expect(source).toContain(
      "pointer-events-none absolute inset-y-0 right-0",
    );
    // The nav keeps its testid and its scroll container.
    expect(source).toContain('data-testid="mobile-main-menu"');
    expect(source).toContain("overflow-x-auto");
  });
});

describe("narrow desktop header cannot crop", () => {
  const source = readFileSync(join(__dirname, "AppShell.tsx"), "utf8");
  it("nav is icon-only below xl with labels restored at xl", () => {
    expect(source).toContain("hidden whitespace-nowrap xl:inline");
    expect(source).toContain("aria-label={item.label}");
  });
  it("status and balance yield before the identity cluster", () => {
    expect(source).toContain("uppercase tracking-wider xl:inline");
    expect(source).toContain("whitespace-nowrap text-[11px] font-bold lg:block");
    expect(source).not.toContain("min-w-0 items-center gap-2 overflow-hidden"); // PR #1374: row must not clip avatar dropdown
  });
});
