/**
 * build-quality-gate tests — the build's mandatory quality verdict
 * enforced at publish (FR-060 / FR-007).
 *
 * The defect these pin: the quality judges settled builds honestly
 * failed inside the agent loop, but the deploy path never consulted
 * any quality verdict, so a failed build published as a success. The
 * gate re-runs the same judges over the exact publishable files.
 */
import { describe, expect, it, vi } from "vitest";

// The gate loads the project's persisted design spec for the nav
// pattern + topic pack. Tests control it through a hoisted holder:
// null = no spec recorded (judges render no topic opinion), or a
// roofing spec for the image-topic cases.
const specHolder = vi.hoisted(() => ({
  spec: null as { businessCategory?: string; navPattern?: string } | null,
}));

vi.mock("../litt-intelligence/design-spec-flow", () => ({
  loadProjectDesignSpec: async () => specHolder.spec,
}));

import { runBuildQualityGate, BUILD_QUALITY_GATE_NAME } from "./build-quality-gate";
import { runPublishGates, listPublishGates } from "./publish-gates";
import type { PublishGateInput } from "./publish-gates";

// A header that meets the standard (mirrors the header judge's own
// clean fixture): one row, logo, evenly spaced links, ONE green CTA,
// phone menu button.
const CLEAN_HEADER = [
  '<header class="site-header">',
  '  <div class="mx-auto flex max-w-6xl items-center justify-between px-4">',
  '    <a href="/" class="logo text-green-600">QA Test Roofing</a>',
  '    <nav class="main-nav"><ul class="flex items-center gap-6">',
  '      <li><a href="#services" class="text-base text-gray-900">Services</a></li>',
  '      <li><a href="#about" class="text-base text-gray-900">About</a></li>',
  '      <li><a href="#contact" class="text-base text-gray-900">Contact</a></li>',
  "    </ul></nav>",
  '    <a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>',
  '    <button class="menu-btn md:hidden" aria-label="Open menu">☰</button>',
  "  </div>",
  "</header>",
].join("\n");

// The live failure shape: TWO primary action buttons in the header —
// the exact defect the header judge caught in the first build attempt
// of the 2026-12-05 staging run, which then published anyway.
const TWO_CTA_HEADER = CLEAN_HEADER.replace(
  '<a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>',
  '<a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>\n    <a href="#call" class="btn bg-green-600 text-white">Call Now</a>',
);

const BODY_TEXT =
  "QA Test Roofing repairs and replaces roofs across Grand Haven. " +
  "Licensed and insured crews, free inspections, and a written warranty on every job. " +
  "Storm damage, leaks, full replacements and gutter work — done right the first time.";

function page(header: string, extraBody = ""): string {
  return [
    "<!DOCTYPE html>",
    "<html><head><title>QA Test Roofing — Grand Haven</title></head><body>",
    header,
    `<style>.site-nav{position:sticky}</style><main><section class="hero"><h1>Roofing done right</h1><p>${BODY_TEXT}</p><img data-litt-image="homeowner and roofer inspecting roof" alt="Roofer"></section>` +
      ["Services","Gallery","How it works","Why choose us","Service area","FAQ Questions"].map((h) => `<section><h2>${h}</h2>${"<img data-litt-image=\"homeowner and roofer inspecting roof\" alt=\"Roof\">".repeat(1)}</section>`).join("") +
      `<section><form><input name="name"></form></section>${extraBody}</main>`,
    "<footer><p>QA Test Roofing · Grand Haven, MI</p></footer>",
    "</body></html>",
  ].join("\n");
}

function input(html: string): PublishGateInput {
  return {
    files: [{ path: "index.html", content: html }],
    projectId: "proj_qa_roofing",
    userId: "user_1",
  };
}

describe("build-quality publish gate", () => {
  it("is registered at the publish choke point", () => {
    expect(listPublishGates()).toContain(BUILD_QUALITY_GATE_NAME);
  });

  it("passes a clean page (no spec recorded)", async () => {
    specHolder.spec = null;
    const result = await runBuildQualityGate(input(page(CLEAN_HEADER)));
    expect(result.ok).toBe(true);
    expect(result.failedGates).toEqual([]);
  });

  it("blocks the two-primary-buttons header that the build itself failed", async () => {
    specHolder.spec = null;
    const result = await runBuildQualityGate(input(page(TWO_CTA_HEADER)));
    expect(result.ok).toBe(false);
    expect(result.failedGates).toEqual([BUILD_QUALITY_GATE_NAME]);
    expect(result.message).toContain("did not pass its quality checks");
    expect(result.message).toContain("index.html");
    // Non-technical: no stack traces or internal jargon.
    expect(result.message).not.toMatch(/stack|exception|TypeError|undefined is/i);
  });

  it("blocks through runPublishGates — the deploy path's actual entry point", async () => {
    specHolder.spec = null;
    const result = await runPublishGates(input(page(TWO_CTA_HEADER)));
    expect(result.ok).toBe(false);
    expect(result.failedGates).toContain(BUILD_QUALITY_GATE_NAME);
  });

  it("blocks a banned image subject for the project's recorded topic", async () => {
    specHolder.spec = { businessCategory: "roofing" };
    const html = page(
      CLEAN_HEADER,
      '<section><h2>Our work</h2><img data-litt-image="kitchen renovation" alt="kitchen renovation"></section>',
    );
    const result = await runBuildQualityGate(input(html));
    expect(result.ok).toBe(false);
    expect(result.failedGates).toEqual([BUILD_QUALITY_GATE_NAME]);
    expect(result.message).toContain("kitchen renovation");
  });

  it("blocks an off-topic image slot for the project's recorded topic", async () => {
    specHolder.spec = { businessCategory: "roofing" };
    const html = page(
      CLEAN_HEADER,
      '<section><h2>Roof inspection</h2><img data-litt-image="clarinet lesson" alt="clarinet lesson"></section>',
    );
    const result = await runBuildQualityGate(input(html));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("clarinet lesson");
  });

  it("passes on-topic images for the project's recorded topic", async () => {
    specHolder.spec = { businessCategory: "roofing" };
    const html = page(
      CLEAN_HEADER,
      '<section><h2>Roof inspection</h2><img data-litt-image="homeowner and roofer inspecting roof" alt="Roofer inspecting shingles"></section>',
    );
    const result = await runBuildQualityGate(input(html));
    expect(result.ok).toBe(true);
  });

  it("renders no topic opinion when the project has no recorded spec", async () => {
    specHolder.spec = null;
    const html = page(
      CLEAN_HEADER,
      '<section><h2>Our work</h2><img data-litt-image="kitchen renovation" alt="kitchen renovation"></section>',
    );
    const result = await runBuildQualityGate(input(html));
    expect(result.ok).toBe(true);
  });

  it("does not judge fragments or non-HTML artifacts", async () => {
    specHolder.spec = { businessCategory: "roofing" };
    const result = await runBuildQualityGate({
      files: [
        { path: "index.html", content: "<h1>Coming soon</h1>" },
        { path: "styles.css", content: "body { margin: 13px; }" },
      ],
      projectId: "proj_qa_roofing",
      userId: "user_1",
    });
    expect(result.ok).toBe(true);
  });

  it("passes an artifact with no HTML files at all", async () => {
    specHolder.spec = null;
    const result = await runBuildQualityGate({
      files: [{ path: "readme.txt", content: "hello" }],
      projectId: "proj_qa_roofing",
      userId: "user_1",
    });
    expect(result.ok).toBe(true);
  });
});
