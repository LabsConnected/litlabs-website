import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Landing V8 settled-direction pins (2026-12-31 / 2027-01-01):
 * section order, platform pricing first with Creator Lite highlighted,
 * website services labeled proposed pilot with quote-only CTAs (no
 * checkout), avatar exactly once, plain FAQ, sticky-header clearance.
 */
describe("Landing V8 settled direction", () => {
  const source = readFileSync(join(__dirname, "LandingV8.tsx"), "utf-8");

  it("renders sections in the settled order", () => {
    const ids = [
      'id="draft-builder"',
      'id="pricing"',
      'id="business-services"',
      'id="before-after"',
      'id="real-platform"',
      'id="contact"',
      'id="faq"',
      'id="final-cta"',
    ];
    const positions = ids.map((id) => source.indexOf(id));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("puts platform pricing first, Creator Lite highlighted as first paid", () => {
    expect(source).toContain("Publish from $9.99/mo");
    expect(source).toContain("First paid plan — publish live");
    expect(source).toContain('href: "/register"');
    expect(source).toContain("/pricing?plan=creator_lite");
    // Prices derive from the shared plans config, never hard-coded cents.
    expect(source).toContain("formatPrice(plan.default_price)");
  });

  it("labels website services as proposed pilot, quote only, no checkout", () => {
    expect(source).toContain("Proposed pilot prices — not live offers yet.");
    expect(source).toContain('price: "$100"');
    expect(source).toContain('price: "$200"');
    expect(source).toContain('price: "$29"');
    expect(source).toContain("up to 3 pages");
    expect(source).toContain("Ask for a quote");
    expect(source).not.toContain("buy.stripe.com");
  });

  it("shows the avatar exactly once, small beside the hero prompt", () => {
    const avatarUses = source.split("/brand/litt-robot-avatar-96.png").length - 1;
    expect(avatarUses).toBe(1);
    expect(source).toContain('alt="LiTT avatar"');
  });

  it("keeps the draft honest, local, downloadable, and in-page", () => {
    expect(source).toContain("illustrative demo");
    expect(source).toContain("saved in");
    expect(source).toContain("localStorage");
    expect(source).toContain("Download draft");
    expect(source).toContain("jumpInDraft");
    expect(source).toContain("event.preventDefault()");
  });

  it("clears the fixed header on anchored sections and keeps 44px targets", () => {
    expect(source).toContain("scrollMarginTop: 104");
    expect(source).toContain("min-h-[44px]");
  });

  it("does not add a second navigation landmark for the mock draft", () => {
    // Regression (PR #1404 CI, 2027-01-01): the draft preview used
    // <nav aria-label="Draft site links">, so the homepage had two <nav>
    // landmarks and Playwright's page.locator("nav") in
    // tests/playwright/navigation.spec.ts failed strict mode. The draft
    // is an illustrative mock site; its links are a labelled group.
    // The only <nav> left in this file is inside the downloaded
    // standalone draft HTML, where it is that document's sole nav.
    expect(source).toContain('role="group"');
    expect(source).toContain('aria-label="Draft site links"');
    expect(source.split("<nav").length - 1).toBe(1);
    expect(source).toContain("<nav>\n    <a href=\"#draft-home\">");
  });

  it("keeps the Greptile review fixes from PR #1404", () => {
    // Quote form must never fall back to a GET that puts the visitor's
    // message in the URL.
    expect(source).toContain('action="mailto:support@litlabs.net"');
    expect(source).toContain('method="post"');
    // Before/after panels stack in one grid cell so the card is as
    // tall as the taller panel, and the After copy stays readable by
    // screen readers (no aria-hidden on the panel).
    expect(source.split("col-start-1 row-start-1").length - 1).toBe(2);
    expect(source).not.toContain('className="absolute inset-0 bg-[#1e103f]');
    // Downloaded draft carries the chosen style.
    expect(source).toContain("const chosen = DRAFT_STYLES[styleId];");
    expect(source).toContain("${chosen.label} style");
    // In-draft links scroll only the preview box, not the page.
    expect(source).toContain("container.scrollTo({ top, behavior: \"smooth\" })");
    expect(source).not.toContain("scrollIntoView({ behavior: \"smooth\", block: \"start\" })");
  });

  it("clears the pricing plan highlight when ?plan= goes away", () => {
    const pricing = readFileSync(
      join(__dirname, "../../app/(marketing)/pricing/PricingClient.tsx"),
      "utf-8",
    );
    expect(pricing).toContain("useSearchParams");
    expect(pricing).toContain("onPlan(null)");
    expect(pricing).toContain("<Suspense fallback={null}>");
  });

  it("uses the plain FAQ wording", () => {
    expect(source).toContain("Do I need code?");
    expect(source).toContain("No. Tell LiTT what you want.");
    expect(source).toContain("Yes to start. Publish from $9.99/month.");
    expect(source).toContain("support@litlabs.net");
  });
});
