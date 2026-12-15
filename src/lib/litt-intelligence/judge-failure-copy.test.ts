import { describe, expect, it } from "vitest";

import {
  designContractDiagnostics,
  designContractFailureMessage,
  type DesignContractViolation,
} from "./design-contract";
import {
  imageTopicDiagnostics,
  imageTopicFailureMessage,
  type ImageTopicViolation,
} from "./image-topic-check";
import {
  headerNavDiagnostics,
  headerNavFailureMessage,
  renderedLayoutDiagnostics,
  renderedLayoutFailureMessage,
  type HeaderNavViolation,
  type LayoutViolation,
} from "./rendered-layout";
import { primaryFailureReason } from "./run-settlement";
import {
  siteQualityDiagnostics,
  siteQualityFailureMessage,
  type SiteQualityViolation,
} from "./site-quality";
import {
  textContrastDiagnostics,
  textContrastFailureMessage,
  type ContrastViolation,
} from "./text-contrast";
import { failureReasonByMessageId } from "@/lib/studio/message-failure-reason";

/**
 * FR-072 — the plain-language contract for every read-back judge's
 * customer-facing failure message, plus the diagnostics channel that
 * keeps the judges' raw output in the run record.
 *
 * The incident: a colour edit LANDED in the customer's files, then a
 * read-back judge failed the run and the customer was told "I can't
 * confirm this build landed as intended. Please try again." with the
 * judge's raw contract detail ("the page uses 5 different corner
 * radii (…) — the contract allows at most 3") as the explanation.
 *
 * The contract pinned here, for every judge and every violation kind:
 * - the message states the honest state — the change was written, the
 *   page stays in the project exactly as written, only the check
 *   failed (never "try again", never "can't confirm it landed");
 * - the message carries NO judge internals (counts, limits, hex
 *   colours, ratios, CSS properties, pack names);
 * - the wording is a past-tense record of the run, so the durable
 *   failure reason re-attached on reload reads as history;
 * - the raw judge detail survives verbatim in the diagnostics the
 *   loop streams into the run's durable action-events record.
 */

const CONTRACT_DETAIL =
  "the page uses 5 different corner radii (2px, 4px, 8px, 12px, 16px) — related elements stop looking related; the contract allows at most 3";

const designViolations: DesignContractViolation[] = [
  { path: "index.html", kind: "radius-anarchy", detail: CONTRACT_DETAIL },
  {
    path: "index.html",
    kind: "shadow-anarchy",
    detail: "the page uses 4 different box shadows — pick at most 2 and share them across related elements",
  },
  {
    path: "index.html",
    kind: "type-scale-drift",
    detail:
      "the page uses 9 different font sizes (12, 13, 14, 15, 16, 18, 20, 24, 32px) — the shared type scale allows at most 8 steps per page",
  },
  {
    path: "index.html",
    kind: "spacing-off-scale",
    detail: "spacing values off the 4px scale: 3, 7px — margins, padding and gaps must be multiples of 4",
  },
  {
    path: "index.html",
    kind: "font-family-anarchy",
    detail:
      "the page loads 3 font families (sans, serif, mono) — the contract allows one heading family and one body family",
  },
];

const headerViolations: HeaderNavViolation[] = [
  { path: "index.html", kind: "missing-header", element: "body", detail: "the page has no header or navigation element at all — no top bar with a logo, links and one action button" },
  { path: "index.html", kind: "nav-wrapped", element: "header.site-header", detail: "<header.site-header> declares flex-wrap: wrap — the header's links can wrap onto a second line instead of holding one row" },
  { path: "index.html", kind: "nav-stacked", element: "header.site-header", detail: "<header.site-header> declares flex-direction: column — the header's parts stack vertically instead of sitting in one row" },
  { path: "index.html", kind: "uneven-link-spacing", element: "nav.main-nav", detail: "the nav links declare different horizontal margins (4px vs 12px) with no shared gap — the spacing between links is uneven" },
  { path: "index.html", kind: "cta-count", element: "header.site-header", detail: "the header has 2 primary action buttons — the standard is exactly one" },
  { path: "index.html", kind: "accent-mismatch", element: "header.site-header", detail: "the logo accent is #16a34a (green family) but the header button is #2563eb (blue family) — the standard is one green family for both" },
  { path: "index.html", kind: "link-too-small", element: "nav.main-nav", detail: "nav link \"Menu\" is declared at 11px — below the 14px readable floor" },
  { path: "index.html", kind: "link-low-contrast", element: "nav.main-nav", detail: "nav link \"Menu\" is #777777 on the header's #888888 — contrast 1.42:1, below the 4.5:1 AA bar" },
  { path: "index.html", kind: "phone-nav-wraps", element: "header.site-header", detail: "at phone width <header.site-header> still declares flex-wrap: wrap and the nav does not collapse to a menu button — the links wrap instead of collapsing" },
  { path: "index.html", kind: "phone-nav-unreachable", element: "header.site-header", detail: "at phone width the nav links are hidden and the header has no visible menu button — the navigation disappears with no way to open it" },
  { path: "index.html", kind: "nav-pattern-mismatch", element: "header.site-header", detail: "the project design spec chose the solid-sticky navigation pattern, but the header declares no sticky or fixed positioning — the bar scrolls away instead of staying at the top" },
];

const layoutViolations: LayoutViolation[] = [
  { path: "index.html", element: "div.page-wrap", property: "max-width", declared: "24rem", declaredPx: 384, thresholdPx: 640 },
];

const contrastViolations: ContrastViolation[] = [
  {
    path: "index.html",
    element: "p.tagline",
    text: "Open late Fridays",
    color: "#ffffff",
    background: "#fefefe",
    ratio: 1.05,
    requiredRatio: 4.5,
  },
];

const topicViolations: ImageTopicViolation[] = [
  {
    path: "index.html",
    kind: "banned-image-subject",
    descriptor: "car repair",
    detail: 'the image described as "car repair" matches "car repair", a subject the beauty-personal-care pack bans for this topic — a wrong-topic photo reads as a mistake to every visitor',
  },
  {
    path: "index.html",
    kind: "off-topic-image-subject",
    descriptor: "clarinet lesson",
    detail: 'the image slot "clarinet lesson" matches none of the roofing pack\'s on-topic subjects (roof inspection; gutter install…) — pick an on-topic subject so the photo that resolves here belongs on this page',
  },
];

const qualityViolations: SiteQualityViolation[] = [
  { path: "index.html", kind: "markdown_leak", detail: "[a@b.com](mailto:a@b.com)" },
];

/** The honest-state frame every judge message must carry. */
function expectHonestLandedState(message: string) {
  expect(message).toContain("written with your change in it");
  expect(message).toContain("stays in your project exactly as written");
  expect(message).not.toContain("try again");
  expect(message).not.toContain("can't confirm");
  expect(message).not.toContain("Please try again");
}

describe("FR-072 plain-language judge messages — honest landed state", () => {
  it("design contract: every kind, plus the empty fallback", () => {
    for (const v of designViolations) {
      expectHonestLandedState(designContractFailureMessage([v]));
    }
    expectHonestLandedState(designContractFailureMessage([]));
    expectHonestLandedState(designContractFailureMessage(designViolations));
  });

  it("header/nav: every kind, plus the empty fallback", () => {
    for (const v of headerViolations) {
      expectHonestLandedState(headerNavFailureMessage([v]));
    }
    expectHonestLandedState(headerNavFailureMessage([]));
  });

  it("rendered layout, text contrast, image topics: single + empty", () => {
    expectHonestLandedState(renderedLayoutFailureMessage(layoutViolations));
    expectHonestLandedState(renderedLayoutFailureMessage([]));
    expectHonestLandedState(textContrastFailureMessage(contrastViolations));
    expectHonestLandedState(textContrastFailureMessage([]));
    for (const v of topicViolations) {
      expectHonestLandedState(imageTopicFailureMessage([v]));
    }
    expectHonestLandedState(imageTopicFailureMessage([]));
  });

  it("site quality: the no-parts fallback states the landed state", () => {
    expectHonestLandedState(siteQualityFailureMessage([]));
  });
});

describe("FR-072 plain-language judge messages — no judge internals", () => {
  it("design contract: no radii counts, limits, or px lists for any kind", () => {
    for (const v of designViolations) {
      const message = designContractFailureMessage([v]);
      expect(message).not.toMatch(/corner radii|contract allows|border-radius|\d+px/);
    }
  });

  it("header/nav: no hex colours, ratios, px sizes, or CSS properties for any kind", () => {
    for (const v of headerViolations) {
      const message = headerNavFailureMessage([v]);
      expect(message).not.toMatch(/#[0-9a-fA-F]{6}|\d+(\.\d+)?:1|\d+px|flex-wrap|flex-direction/);
    }
  });

  it("rendered layout: no element names, CSS properties, or declared values", () => {
    const message = renderedLayoutFailureMessage(layoutViolations);
    expect(message).not.toMatch(/max-width|24rem|384px|page-wrap|<div/);
  });

  it("text contrast: no hex colours or contrast ratios — the words themselves are named", () => {
    const message = textContrastFailureMessage(contrastViolations);
    expect(message).not.toMatch(/#[0-9a-fA-F]{6}|\d+(\.\d+)?:1/);
    expect(message).toContain("Open late Fridays");
    expect(message).toContain("invisible");
  });

  it("image topics: no topic-pack internals — the image's own label is named", () => {
    for (const v of topicViolations) {
      const message = imageTopicFailureMessage([v]);
      expect(message).not.toContain("pack");
      expect(message).toContain(v.descriptor);
    }
  });
});

describe("FR-072 diagnostics — the raw judge output stays in the run record", () => {
  it("design contract diagnostics carry the raw detail verbatim", () => {
    const diagnostics = designContractDiagnostics(designViolations);
    expect(diagnostics).toHaveLength(designViolations.length);
    expect(diagnostics[0]).toEqual({
      file: "index.html",
      severity: "error",
      message: CONTRACT_DETAIL,
      source: "design-contract",
    });
    expect(diagnostics[0].message).toContain("the contract allows at most 3");
  });

  it("header diagnostics carry the measured evidence (hex, sizes, ratios)", () => {
    const diagnostics = headerNavDiagnostics(headerViolations);
    expect(diagnostics.every((d) => d.source === "header-nav")).toBe(true);
    expect(diagnostics.map((d) => d.message).join(" ")).toContain("flex-wrap");
    expect(diagnostics.map((d) => d.message).join(" ")).toContain("#2563eb");
  });

  it("layout diagnostics carry the declared cap and its pixel value", () => {
    const diagnostics = renderedLayoutDiagnostics(layoutViolations);
    expect(diagnostics[0].message).toContain("max-width: 24rem (384px)");
    expect(diagnostics[0].source).toBe("rendered-layout");
  });

  it("contrast diagnostics carry colours and the measured ratio", () => {
    const diagnostics = textContrastDiagnostics(contrastViolations);
    expect(diagnostics[0].message).toContain("#ffffff");
    expect(diagnostics[0].message).toContain("1.05:1");
    expect(diagnostics[0].source).toBe("text-contrast");
  });

  it("image-topic diagnostics carry the pack detail verbatim", () => {
    const diagnostics = imageTopicDiagnostics(topicViolations);
    expect(diagnostics[0].message).toContain("beauty-personal-care pack bans");
    expect(diagnostics[0].source).toBe("image-topic-check");
  });

  it("site-quality diagnostics carry the kind and offending literal", () => {
    const diagnostics = siteQualityDiagnostics(qualityViolations);
    expect(diagnostics[0].message).toContain("markdown_leak");
    expect(diagnostics[0].message).toContain("[a@b.com](mailto:a@b.com)");
  });
});

describe("FR-072 durable failure reason — plain on settle and on reload", () => {
  it("primaryFailureReason passes the plain message through as the durable reason", () => {
    const message = designContractFailureMessage([designViolations[0]]);
    const reason = primaryFailureReason({
      failureContributors: [{ kind: "honest_failure", detail: message }],
      failedHonestly: message,
    });
    expect(reason).toBe(message);
    expect(reason).not.toMatch(/corner radii|contract allows|try again/);
  });

  it("the reload pairing re-attaches the plain reason, never jargon", () => {
    const message = headerNavFailureMessage([headerViolations[5]]);
    const reasons = failureReasonByMessageId(
      [
        {
          id: "m1",
          role: "assistant",
          status: "failed",
          createdAt: "2026-12-05T20:00:00.000Z",
          updatedAt: "2026-12-05T20:01:00.000Z",
        },
      ],
      [
        {
          id: "r1",
          status: "failed",
          failureMessage: message,
          createdAt: "2026-12-05T20:00:05.000Z",
        },
      ],
    );
    const reattached = reasons.get("m1");
    expect(reattached).toBe(message);
    expect(reattached).not.toMatch(/#[0-9a-fA-F]{6}|try again|can't confirm/);
    // A past-tense record: true as history even after later turns
    // supersede the failure — it never claims the change is missing.
    expect(reattached).toContain("stays in your project exactly as written");
  });
});
