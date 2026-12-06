// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  checkHeaderNav,
  findHeaderNavViolations,
  headerNavFailureMessage,
  headerNavRepairPrompt,
} from "./rendered-layout";

/**
 * Design Intelligence item 1 — the header/nav judge (Larry's
 * whole-page looks standard, 2026-11-27). Fixtures pin the standard
 * in both declaration channels (Tailwind utilities, author CSS):
 * one row, even link spacing, exactly one primary CTA in the
 * logo's green family, readable links, and a phone-width collapse
 * to a menu button — plus the false-positive guards (the correct
 * collapse pattern, a badge logo, unresolvable colors staying
 * silent).
 */

const BODY = [
  "<main>",
  '  <section class="hero"><h2>Fresh from the oven</h2><p>Warm bread and pastries every morning for the whole neighborhood, baked on site and ready by seven.</p></section>',
  '  <section class="menu"><h2>Menu</h2><p>Sourdough, croissants, muffins, and the famous cinnamon rolls everyone drives across town for.</p></section>',
  "</main>",
  "<footer><p>Sunny Crust Bakery · 12 Main Street</p></footer>",
].join("\n");

function page(header: string, headExtra = ""): string {
  return [
    "<!DOCTYPE html>",
    "<html><head><title>Sunny Crust Bakery</title>",
    headExtra,
    "</head><body>",
    header,
    BODY,
    "</body></html>",
  ].join("\n");
}

function kinds(html: string): string[] {
  return findHeaderNavViolations(html).map((v) => v.kind);
}

// ─── Clean headers ───────────────────────────────────────────────────

const TAILWIND_CLEAN = [
  '<header class="site-header">',
  '  <div class="mx-auto flex max-w-6xl items-center justify-between px-4">',
  '    <a href="/" class="logo text-green-600">Sunny Crust</a>',
  '    <nav class="main-nav"><ul class="flex items-center gap-6">',
  '      <li><a href="#menu" class="text-base text-gray-900">Menu</a></li>',
  '      <li><a href="#hours" class="text-base text-gray-900">Hours</a></li>',
  '      <li><a href="#contact" class="text-base text-gray-900">Contact</a></li>',
  "    </ul></nav>",
  '    <a href="#order" class="btn bg-green-600 text-white">Order Now</a>',
  '    <button class="menu-btn md:hidden" aria-label="Open menu">☰</button>',
  "  </div>",
  "</header>",
].join("\n");

const CSS_CLEAN_HEAD = [
  "<style>",
  "  .site-header { background: #ffffff; }",
  "  .header-row { display: flex; align-items: center; gap: 2rem; }",
  "  .logo { color: #15803d; font-size: 20px; }",
  "  .main-nav { display: flex; gap: 1.5rem; }",
  "  .main-nav a { color: #1f2937; font-size: 16px; }",
  "  .order-btn { background-color: #15803d; color: #ffffff; }",
  "  .menu-btn { display: none; }",
  "  @media (max-width: 640px) { .main-nav { display: none; } .menu-btn { display: block; } }",
  "</style>",
].join("\n");

const CSS_CLEAN = [
  '<header class="site-header">',
  '  <div class="header-row">',
  '    <a class="logo" href="/">Sunny Crust</a>',
  '    <nav class="main-nav">',
  '      <a href="#menu">Menu</a><a href="#hours">Hours</a><a href="#contact">Contact</a>',
  "    </nav>",
  '    <a class="order-btn" href="#order">Order Now</a>',
  '    <button class="menu-btn" aria-label="Menu">☰</button>',
  "  </div>",
  "</header>",
].join("\n");

describe("findHeaderNavViolations — clean headers pass", () => {
  it("passes a clean Tailwind header (one row, one green CTA, shared gap)", () => {
    expect(findHeaderNavViolations(page(TAILWIND_CLEAN))).toEqual([]);
  });

  it("passes a clean author-CSS header with a media-query collapse", () => {
    expect(findHeaderNavViolations(page(CSS_CLEAN, CSS_CLEAN_HEAD))).toEqual([]);
  });

  it("passes the Tailwind collapse pattern: nav hidden on phone, menu button shown", () => {
    const html = page(
      TAILWIND_CLEAN.replace('<ul class="flex items-center gap-6">', '<ul class="hidden items-center gap-6 md:flex">'),
    );
    expect(findHeaderNavViolations(html)).toEqual([]);
  });

  it("does NOT count a painted badge logo as the CTA", () => {
    const html = page(
      TAILWIND_CLEAN.replace(
        '<a href="/" class="logo text-green-600">Sunny Crust</a>',
        '<a href="/" class="logo bg-green-600 text-white">Sunny Crust</a>',
      ),
    );
    expect(findHeaderNavViolations(html)).toEqual([]);
  });

  it("stays silent when colors cannot be resolved (var() accent)", () => {
    const html = page(
      TAILWIND_CLEAN.replace('class="logo text-green-600"', 'class="logo" style="color: var(--brand)"'),
      "<style>:root { --brand: #15803d; }</style>",
    );
    expect(kinds(html)).not.toContain("accent-mismatch");
  });
});

// ─── Desktop failures ────────────────────────────────────────────────

describe("findHeaderNavViolations — desktop failures", () => {
  it("flags flex-wrap on the header row (Tailwind), at desktop and phone widths", () => {
    const html = page(TAILWIND_CLEAN.replace("flex max-w-6xl", "flex flex-wrap max-w-6xl"));
    expect(kinds(html)).toEqual(expect.arrayContaining(["nav-wrapped", "phone-nav-wraps"]));
  });

  it("flags flex-wrap declared in author CSS", () => {
    const head = CSS_CLEAN_HEAD.replace(
      ".header-row { display: flex; align-items: center; gap: 2rem; }",
      ".header-row { display: flex; flex-wrap: wrap; align-items: center; gap: 2rem; }",
    ).replace("  @media (max-width: 640px) { .main-nav { display: none; } .menu-btn { display: block; } }\n", "");
    const found = kinds(page(CSS_CLEAN, head));
    expect(found).toContain("nav-wrapped");
    expect(found).toContain("phone-nav-wraps");
  });

  it("flags a header row stacked by flex-direction: column", () => {
    const head = CSS_CLEAN_HEAD.replace(
      ".header-row { display: flex; align-items: center; gap: 2rem; }",
      ".header-row { display: flex; flex-direction: column; align-items: center; gap: 2rem; }",
    );
    expect(kinds(page(CSS_CLEAN, head))).toEqual(["nav-stacked"]);
  });

  it("flags two primary CTAs", () => {
    const html = page(
      TAILWIND_CLEAN.replace(
        '<a href="#order" class="btn bg-green-600 text-white">Order Now</a>',
        '<a href="#order" class="btn bg-green-600 text-white">Order Now</a>\n    <a href="#call" class="btn bg-green-600 text-white">Call Us</a>',
      ),
    );
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "cta-count" });
    expect(violations[0].detail).toContain("2 primary action buttons");
  });

  it("flags a header with no primary CTA", () => {
    const html = page(
      TAILWIND_CLEAN.replace('    <a href="#order" class="btn bg-green-600 text-white">Order Now</a>\n', ""),
    );
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("cta-count");
    expect(violations[0].detail).toContain("no primary action button");
  });

  it("flags a CTA whose color family differs from the logo accent", () => {
    const html = page(TAILWIND_CLEAN.replace("btn bg-green-600", "btn bg-blue-600"));
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "accent-mismatch" });
    expect(violations[0].detail).toContain("#16a34a");
    expect(violations[0].detail).toContain("#2563eb");
    expect(violations[0].detail).toContain("green family");
  });

  it("flags uneven link spacing: differing per-link margins and no shared gap", () => {
    const uneven = [
      '<header class="site-header">',
      '  <div class="mx-auto flex max-w-6xl items-center justify-between px-4">',
      '    <a href="/" class="logo text-green-600">Sunny Crust</a>',
      '    <nav class="main-nav"><ul class="flex items-center">',
      '      <li><a href="#menu" class="mr-2 text-base text-gray-900">Menu</a></li>',
      '      <li><a href="#hours" class="mr-6 text-base text-gray-900">Hours</a></li>',
      '      <li><a href="#contact" class="text-base text-gray-900">Contact</a></li>',
      "    </ul></nav>",
      '    <a href="#order" class="btn bg-green-600 text-white">Order Now</a>',
      "  </div>",
      "</header>",
    ].join("\n");
    const violations = findHeaderNavViolations(page(uneven));
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("uneven-link-spacing");
  });

  it("flags nav links below the readable size floor", () => {
    const html = page(TAILWIND_CLEAN.replaceAll("text-base text-gray-900", "text-xs text-gray-900"));
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(3); // one per link
    expect(violations.every((v) => v.kind === "link-too-small")).toBe(true);
    expect(violations[0].detail).toContain("12px");
  });

  it("flags nav links that fail AA contrast against the header background", () => {
    const html = page(TAILWIND_CLEAN.replaceAll("text-base text-gray-900", "text-base text-gray-400"));
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(3); // one per link
    expect(violations.every((v) => v.kind === "link-low-contrast")).toBe(true);
    expect(violations[0].detail).toContain("4.5:1 AA bar");
  });
});

// ─── Phone failures ──────────────────────────────────────────────────

describe("findHeaderNavViolations — phone failures", () => {
  it("flags wrapping that only applies at phone width (media query)", () => {
    const head = CSS_CLEAN_HEAD.replace(
      "  @media (max-width: 640px) { .main-nav { display: none; } .menu-btn { display: block; } }",
      "  @media (max-width: 640px) { .main-nav { flex-wrap: wrap; } }",
    ).replace(".main-nav { display: flex; gap: 1.5rem; }", ".main-nav { display: flex; flex-wrap: nowrap; gap: 1.5rem; }");
    expect(kinds(page(CSS_CLEAN, head))).toEqual(["phone-nav-wraps"]);
  });

  it("flags nav hidden on phone with NO menu button to open it", () => {
    const html = page(
      TAILWIND_CLEAN.replace('<ul class="flex items-center gap-6">', '<ul class="hidden items-center gap-6 md:flex">')
        .replace('    <button class="menu-btn md:hidden" aria-label="Open menu">☰</button>\n', ""),
    );
    const violations = findHeaderNavViolations(html);
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("phone-nav-unreachable");
  });
});

// ─── Missing header ──────────────────────────────────────────────────

describe("findHeaderNavViolations — missing header", () => {
  it("flags a full page with no header or nav at all", () => {
    const violations = findHeaderNavViolations(page(""));
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("missing-header");
  });

  it("does NOT judge a small fragment with no header", () => {
    expect(findHeaderNavViolations("<html><body><p>Hi.</p></body></html>")).toEqual([]);
  });
});

// ─── Loop-facing evidence rules ──────────────────────────────────────

describe("checkHeaderNav — loop-facing evidence rules", () => {
  const BROKEN = page(TAILWIND_CLEAN.replace("btn bg-green-600", "btn bg-blue-600"));
  const HEALTHY = page(TAILWIND_CLEAN);

  function reader(files: Record<string, string>) {
    return async (path: string) => {
      const content = files[path];
      if (content === undefined) throw new Error(`404 not found: ${path}`);
      return { content };
    };
  }

  it("reports the failure with the file path stamped on the violation", async () => {
    const result = await checkHeaderNav({
      candidatePaths: ["index.html"],
      readFile: reader({ "index.html": BROKEN }),
    });
    expect(result.applies).toBe(true);
    expect(result.checkedFiles).toEqual(["index.html"]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].path).toBe("index.html");
    expect(result.violations[0].kind).toBe("accent-mismatch");
  });

  it("is clean for a healthy page and ignores non-HTML candidates", async () => {
    const result = await checkHeaderNav({
      candidatePaths: ["index.html", "styles.css", "app.ts"],
      readFile: reader({ "index.html": HEALTHY }),
    });
    expect(result.applies).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("does not apply when no HTML file can be read back", async () => {
    const result = await checkHeaderNav({
      candidatePaths: ["index.html"],
      readFile: reader({}),
    });
    expect(result.applies).toBe(false);
    expect(result.violations).toEqual([]);
  });

  it("does not apply when there are no HTML candidates", async () => {
    const result = await checkHeaderNav({
      candidatePaths: ["src/app.ts"],
      readFile: reader({ "src/app.ts": "export {};" }),
    });
    expect(result.applies).toBe(false);
  });
});

// ─── Messages ────────────────────────────────────────────────────────

describe("header-nav messages", () => {
  const violations = [
    {
      path: "index.html",
      kind: "accent-mismatch" as const,
      element: "header.site-header",
      detail: "the logo accent is #16a34a (green family) but the header button is #2563eb (blue family) — the standard is one green family for both",
    },
  ];

  // FR-072 (supersedes the pin that required the raw hex in the
  // customer message): the message pins the PLAIN-LANGUAGE contract —
  // the problem as what it means for the page, the write acknowledged
  // as landed, and zero measured internals (no hex colours, no
  // "can't confirm it landed", no "try again"). The raw detail is
  // pinned separately, in the diagnostics channel
  // (judge-failure-copy.test.ts).
  it("the failure message names the header failure in plain language", () => {
    const message = headerNavFailureMessage(violations);
    expect(message).toContain("didn't pass the header check");
    expect(message).toContain("index.html");
    expect(message).toContain("different colours");
    expect(message).toContain("share one green");
    expect(message).toContain("written with your change in it");
    expect(message).toContain("stays in your project exactly as written");
    expect(message).not.toContain("#2563eb");
    expect(message).not.toContain("can't confirm");
    expect(message).not.toContain("try again");
  });

  it("the repair prompt teaches the one-row, one-green fix", () => {
    const prompt = headerNavRepairPrompt(violations);
    expect(prompt).toContain("HEADER breaks the header standard");
    expect(prompt).toContain("exactly ONE");
    expect(prompt).toContain("SAME green");
    expect(prompt).toContain("menu button");
  });
});

// ─── Design-spec nav patterns (Tranche 1) ────────────────────────────

describe("findHeaderNavViolations — design-spec nav patterns", () => {
  it("stays silent about patterns when no pattern is recorded", () => {
    expect(kinds(page(TAILWIND_CLEAN))).toEqual([]);
  });

  it("passes solid-sticky when the header declares sticky positioning", () => {
    const sticky = TAILWIND_CLEAN.replace('class="site-header"', 'class="site-header sticky top-0"');
    expect(findHeaderNavViolations(page(sticky), { navPattern: "solid-sticky" })).toEqual([]);
  });

  it("flags solid-sticky when the header scrolls away", () => {
    const found = findHeaderNavViolations(page(TAILWIND_CLEAN), { navPattern: "solid-sticky" });
    expect(found.map((v) => v.kind)).toContain("nav-pattern-mismatch");
  });

  it("passes floating-glass with Tailwind glass utilities", () => {
    const glass = TAILWIND_CLEAN.replace(
      'class="site-header"',
      'class="site-header fixed bg-white/70 backdrop-blur"',
    );
    expect(findHeaderNavViolations(page(glass), { navPattern: "floating-glass" })).toEqual([]);
  });

  it("passes floating-glass with CSS backdrop-filter and a translucent background", () => {
    const head = [
      "<style>",
      "  .site-header { position: fixed; background: rgba(255,255,255,0.72); backdrop-filter: blur(12px); }",
      "  .header-row { display: flex; align-items: center; gap: 2rem; }",
      "  .logo { color: #15803d; font-size: 20px; }",
      "  .main-nav { display: flex; gap: 1.5rem; }",
      "  .main-nav a { color: #1f2937; font-size: 16px; }",
      "  .order-btn { background-color: #15803d; color: #ffffff; }",
      "  .menu-btn { display: none; }",
      "  @media (max-width: 640px) { .main-nav { display: none; } .menu-btn { display: block; } }",
      "</style>",
    ].join("\n");
    expect(findHeaderNavViolations(page(CSS_CLEAN, head), { navPattern: "floating-glass" })).toEqual([]);
  });

  it("flags floating-glass when the header is an ordinary solid bar", () => {
    const found = findHeaderNavViolations(page(CSS_CLEAN, CSS_CLEAN_HEAD), { navPattern: "floating-glass" });
    expect(found.map((v) => v.kind)).toContain("nav-pattern-mismatch");
  });

  it("passes centered when the row declares justify-center", () => {
    const centered = TAILWIND_CLEAN.replace("justify-between", "justify-center");
    expect(findHeaderNavViolations(page(centered), { navPattern: "centered" })).toEqual([]);
  });

  it("flags centered when nothing declares centering", () => {
    const found = findHeaderNavViolations(page(TAILWIND_CLEAN), { navPattern: "centered" });
    expect(found.map((v) => v.kind)).toContain("nav-pattern-mismatch");
  });

  it("checkHeaderNav threads the pattern through", async () => {
    const result = await checkHeaderNav({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: page(TAILWIND_CLEAN) }),
      navPattern: "solid-sticky",
    });
    expect(result.violations.map((v) => v.kind)).toContain("nav-pattern-mismatch");
  });
});
