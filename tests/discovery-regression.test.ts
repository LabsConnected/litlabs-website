import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "fs";
import path from "path";
import {
  SITE_URL,
  SITE_NAME,
  DEFAULT_TITLE,
  DEFAULT_DESCRIPTION,
  absoluteUrl,
  buildMetadata,
} from "@/lib/seo";

// ── Helpers ──────────────────────────────────────────────
const publicDir = path.resolve(__dirname, "../public");
const readFile = (rel: string) => readFileSync(path.join(publicDir, rel), "utf-8");

// ── Canonical identity ───────────────────────────────────
describe("Discovery regression — canonical identity", () => {
  it("SITE_URL is https://www.litlabs.net", () => {
    expect(SITE_URL).toBe("https://www.litlabs.net");
  });

  it("SITE_NAME is LiTTree LabStudios", () => {
    expect(SITE_NAME).toBe("LiTTree LabStudios");
  });

  it("DEFAULT_TITLE includes LitLabs and LiTTree LabStudios", () => {
    expect(DEFAULT_TITLE).toContain("LitLabs");
    expect(DEFAULT_TITLE).toContain("LiTTree LabStudios");
  });

  it("DEFAULT_DESCRIPTION mentions AI creative platform", () => {
    expect(DEFAULT_DESCRIPTION.toLowerCase()).toContain("ai creative platform");
  });

  it("absoluteUrl produces canonical URLs", () => {
    expect(absoluteUrl("/about")).toBe("https://www.litlabs.net/about");
    expect(absoluteUrl("/pricing")).toBe("https://www.litlabs.net/pricing");
  });
});

// ── buildMetadata ────────────────────────────────────────
describe("Discovery regression — buildMetadata", () => {
  it("sets canonical URL", () => {
    const m = buildMetadata({ title: "Test", path: "/test" });
    expect(m.alternates?.canonical).toBe("https://www.litlabs.net/test");
  });

  it("sets OpenGraph with site name, title, description, and image", () => {
    const m = buildMetadata({ title: "Test", description: "Desc", path: "/test" });
    const og = m.openGraph as Record<string, unknown> | undefined;
    expect(og?.type).toBe("website");
    expect(og?.siteName).toBe(SITE_NAME);
    expect(og?.title).toBe("Test | LiTTree LabStudios");
    expect(og?.description).toBe("Desc");
    expect(og?.images).toHaveLength(1);
  });

  it("sets Twitter card as summary_large_image", () => {
    const m = buildMetadata({ title: "Test", path: "/test" });
    const tw = m.twitter as Record<string, unknown> | undefined;
    expect(tw?.card).toBe("summary_large_image");
    expect(tw?.title).toBe("Test | LiTTree LabStudios");
  });

  it("respects index=false to set robots noindex", () => {
    const m = buildMetadata({ title: "Private", path: "/private", index: false });
    const robots = m.robots as Record<string, unknown> | undefined;
    expect(robots?.index).toBe(false);
    expect(robots?.follow).toBe(false);
  });

  it("uses DEFAULT_TITLE when no title provided", () => {
    const m = buildMetadata({ path: "/" });
    expect(m.title).toBe(DEFAULT_TITLE);
  });
});

// ── robots.ts ────────────────────────────────────────────
describe("Discovery regression — robots.txt rules", () => {
  it("disallows private routes", () => {
    const robotsSrc = readFileSync(
      path.resolve(__dirname, "../src/app/robots.ts"),
      "utf-8"
    );
    const privateRoutes = [
      "/api/",
      "/admin/",
      "/wallet/",
      "/projects/",
      "/deployments/",
      "/library/",
      "/memories/",
      "/voice/",
      "/order/",
      "/creator/",
      "/resources/",
    ];
    for (const route of privateRoutes) {
      expect(robotsSrc).toContain(`"${route}"`);
    }
  });

  it("allows root /", () => {
    const robotsSrc = readFileSync(
      path.resolve(__dirname, "../src/app/robots.ts"),
      "utf-8"
    );
    expect(robotsSrc).toContain('allow: "/"');
  });

  it("references sitemap.xml", () => {
    const robotsSrc = readFileSync(
      path.resolve(__dirname, "../src/app/robots.ts"),
      "utf-8"
    );
    expect(robotsSrc).toContain("/sitemap.xml");
  });

  it("sets host to SITE_URL", () => {
    const robotsSrc = readFileSync(
      path.resolve(__dirname, "../src/app/robots.ts"),
      "utf-8"
    );
    expect(robotsSrc).toContain("SITE_URL");
  });
});

// ── sitemap.ts ───────────────────────────────────────────
describe("Discovery regression — sitemap.xml entries", () => {
  it("includes all canonical public pages", () => {
    const sitemapSrc = readFileSync(
      path.resolve(__dirname, "../src/app/sitemap.ts"),
      "utf-8"
    );
    const expectedPages = [
      "/",
      "/about",
      "/marketplace",
      // "/games" intentionally absent from the sitemap for now — live again
      // (retroGameRuntime on) but soft-launched, not an SEO push
      "/pricing",
      "/docs",
      "/showcase",
      "/privacy",
      "/terms",
    ];
    for (const page of expectedPages) {
      expect(sitemapSrc).toContain(`absoluteUrl("${page}")`);
    }
  });

  it("does not include private or auth-gated routes", () => {
    const sitemapSrc = readFileSync(
      path.resolve(__dirname, "../src/app/sitemap.ts"),
      "utf-8"
    );
    const privateRoutes = [
      "/api",
      "/admin",
      "/wallet",
      "/studio",
      "/dashboard",
      "/projects",
      "/deployments",
    ];
    for (const route of privateRoutes) {
      expect(sitemapSrc).not.toContain(`absoluteUrl("${route}")`);
    }
  });
});

// ── llms.txt ─────────────────────────────────────────────
describe("Discovery regression — llms.txt", () => {
  it("file exists in public/", () => {
    expect(existsSync(path.join(publicDir, "llms.txt"))).toBe(true);
  });

  it("contains company name LiTTree LabStudios", () => {
    const content = readFile("llms.txt");
    expect(content).toContain("LiTTree LabStudios");
  });

  it("contains canonical URL https://www.litlabs.net", () => {
    const content = readFile("llms.txt");
    expect(content).toContain("https://www.litlabs.net");
  });

  it("mentions LiTT and Spark", () => {
    const content = readFile("llms.txt");
    expect(content).toContain("LiTT");
    expect(content).toContain("Spark");
  });

  it("links to About page", () => {
    const content = readFile("llms.txt");
    expect(content).toContain("https://www.litlabs.net/about");
  });
});

// ── llms-full.txt ────────────────────────────────────────
describe("Discovery regression — llms-full.txt", () => {
  it("file exists in public/", () => {
    expect(existsSync(path.join(publicDir, "llms-full.txt"))).toBe(true);
  });

  it("contains company name and product details", () => {
    const content = readFile("llms-full.txt");
    expect(content).toContain("LiTTree LabStudios");
    expect(content).toContain("LiTT");
    expect(content).toContain("Spark");
    expect(content).toContain("Studio");
  });

  it("contains canonical URL", () => {
    const content = readFile("llms-full.txt");
    expect(content).toContain("https://www.litlabs.net");
  });
});

// ── /.well-known/littree.json ───────────────────────────
describe("Discovery regression — .well-known/littree.json", () => {
  it("file exists in public/.well-known/", () => {
    expect(existsSync(path.join(publicDir, ".well-known/littree.json"))).toBe(true);
  });

  it("has valid JSON with correct identity fields", () => {
    const raw = readFile(".well-known/littree.json");
    const data = JSON.parse(raw);
    expect(data.name).toBe("LiTTree LabStudios");
    expect(data.product).toBe("LiTTree");
    expect(data.canonical_url).toBe("https://www.litlabs.net");
    expect(data.ai_agent).toBe("LiTT");
    expect(data.creative_companion).toBe("Spark");
  });

  it("includes official resources with canonical URLs", () => {
    const raw = readFile(".well-known/littree.json");
    const data = JSON.parse(raw);
    expect(data.official_resources.homepage).toBe("https://www.litlabs.net");
    expect(data.official_resources.llms_txt).toBe("https://www.litlabs.net/llms.txt");
  });
});

// ── JSON-LD AuthorityJsonLd ─────────────────────────────
describe("Discovery regression — JSON-LD structured data", () => {
  it("AuthorityJsonLd component file exists", () => {
    expect(
      existsSync(
        path.resolve(__dirname, "../src/components/seo/AuthorityJsonLd.tsx")
      )
    ).toBe(true);
  });

  it("component defines Organization, WebSite, and WebApplication schemas", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/seo/AuthorityJsonLd.tsx"),
      "utf-8"
    );
    expect(src).toContain('"Organization"');
    expect(src).toContain('"WebSite"');
    expect(src).toContain('"WebApplication"');
  });

  it("uses SITE_NAME and SITE_URL in schemas", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/seo/AuthorityJsonLd.tsx"),
      "utf-8"
    );
    expect(src).toContain("SITE_NAME");
    expect(src).toContain("SITE_URL");
  });

  it("includes sameAs social links", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/seo/AuthorityJsonLd.tsx"),
      "utf-8"
    );
    expect(src).toContain("x.com/LabsConnected");
    expect(src).toContain("github.com/LabsConnected");
  });

  it("is imported in root layout", () => {
    const layoutSrc = readFileSync(
      path.resolve(__dirname, "../src/app/layout.tsx"),
      "utf-8"
    );
    expect(layoutSrc).toContain("AuthorityJsonLd");
  });
});

// ── About page ──────────────────────────────────────────
describe("Discovery regression — About page", () => {
  it("page file exists", () => {
    expect(
      existsSync(path.resolve(__dirname, "../src/app/(app)/about/page.tsx"))
    ).toBe(true);
  });

  it("exports metadata with buildMetadata", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/about/page.tsx"),
      "utf-8"
    );
    expect(src).toContain("buildMetadata");
    expect(src).toContain('path: "/about"');
  });
});

// ── Canonical domain redirect ───────────────────────────
describe("Discovery regression — canonical domain redirect", () => {
  it("Cloudflare Worker redirects www.litlabs.net to litlabs.net", () => {
    const workerSrc = readFileSync(
      path.resolve(__dirname, "../cf-www-redirect/src/index.ts"),
      "utf-8"
    );
    expect(workerSrc).toContain("litlabs.net");
    expect(workerSrc).toContain("301");
    expect(workerSrc).toContain("Location");
  });
});

// ── No stale WordPress fingerprints ─────────────────────
describe("Discovery regression — no WordPress fingerprints", () => {
  it("robots.ts does not reference wp-content or wp-includes", () => {
    const robotsSrc = readFileSync(
      path.resolve(__dirname, "../src/app/robots.ts"),
      "utf-8"
    );
    expect(robotsSrc.toLowerCase()).not.toContain("wp-content");
    expect(robotsSrc.toLowerCase()).not.toContain("wp-includes");
  });

  it("sitemap.ts does not reference WordPress paths", () => {
    const sitemapSrc = readFileSync(
      path.resolve(__dirname, "../src/app/sitemap.ts"),
      "utf-8"
    );
    expect(sitemapSrc.toLowerCase()).not.toContain("wp-content");
    expect(sitemapSrc.toLowerCase()).not.toContain("wp-includes");
    expect(sitemapSrc.toLowerCase()).not.toContain("wp-admin");
  });
});

// ── Studio noindex ───────────────────────────────────────
describe("Discovery regression — studio noindex", () => {
  it("studio layout sets robots index:false", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/studio/layout.tsx"),
      "utf-8"
    );
    expect(src).toContain("index: false");
    expect(src).toContain("follow: false");
  });
});

// ── Showcase metadata ───────────────────────────────────
describe("Discovery regression — showcase metadata", () => {
  it("showcase layout exports buildMetadata", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/showcase/layout.tsx"),
      "utf-8"
    );
    expect(src).toContain("buildMetadata");
    expect(src).toContain('path: "/showcase"');
  });
});

// ── Discover feed visitor copy ──────────────────────────
describe("Discovery regression — Discover feed visitor copy", () => {
  it("does not expose backend implementation detail to visitors", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/SocialPageContent.tsx"),
      "utf-8"
    );
    expect(src.toLowerCase()).not.toContain("connect supabase");
  });

  it("contains zero mock/fake feed data (no hardcoded posts, users, or counts)", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/api/posts/route.ts"),
      "utf-8"
    );
    expect(src).not.toMatch(/MOCK_FEED/);
    expect(src).not.toMatch(/Sample feed/);
    expect(src).not.toMatch(/Alex Chen/);
    expect(src).not.toMatch(/Sarah Kim/);
    expect(src).not.toMatch(/mock:\s*true/);
  });
});

// ── Sign-up / Sign-in metadata and heading ──────────────
describe("Discovery regression — Sign-up page", () => {
  it("layout exports buildMetadata with a Sign Up title", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/sign-up/layout.tsx"),
      "utf-8"
    );
    expect(src).toContain("buildMetadata");
    expect(src).toContain('title: "Sign Up"');
    expect(src).toContain('path: "/sign-up"');
  });

  it("hides Clerk's built-in header to avoid a duplicate stacked heading", () => {
    const src = readFileSync(
      path.resolve(
        __dirname,
        "../src/app/(app)/sign-up/[[...sign-up]]/page.tsx"
      ),
      "utf-8"
    );
    expect(src).toContain('header: { display: "none" }');
  });
});

describe("Discovery regression — Sign-in page", () => {
  it("layout exports buildMetadata with a Sign In title", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/sign-in/layout.tsx"),
      "utf-8"
    );
    expect(src).toContain("buildMetadata");
    expect(src).toContain('title: "Sign in"');
    expect(src).toContain('path: "/sign-in"');
  });

  it("hides Clerk's built-in header to avoid a duplicate stacked heading", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/sign-in/page.tsx"),
      "utf-8"
    );
    expect(src).toContain('header: { display: "none" }');
  });
});

describe("Discovery regression — Round 2 QA fixes", () => {
  it("marketing footer Studio/Agents links go to the real destinations (not /sign-up)", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/marketing/MarketingFooter.tsx"),
      "utf-8"
    );
    expect(src).toContain('href="/studio"');
    // "Agents" points at the canonical /agents route.
    expect(src).toContain('href="/agents"');
    expect(src).not.toContain("SmartLink");
    expect(src).not.toContain("/sign-up");
  });

  it("'Meet LiTT' and 'See the operator stack' keep their honest destinations for guests", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/landing/AgentCrew.tsx"),
      "utf-8"
    );
    expect(src).toContain('href="/studio?tool=chat" signedOutHref="/studio?tool=chat"');
    expect(src).toContain('href="/agents" signedOutHref="/agents"');
    expect(src).not.toContain('signedOutHref="/marketplace"');
  });

  it("pricing 'Launch Studio' CTA goes to /studio for everyone", () => {
    const src = readFileSync(
      path.resolve(
        __dirname,
        "../src/app/(marketing)/pricing/PricingClient.tsx"
      ),
      "utf-8"
    );
    expect(src).toContain("Launch Studio");
    // The free-plan "Start free" CTA still funnels guests to sign-up; the
    // destination-labeled "Launch Studio" button must not.
    expect(src).not.toMatch(/SmartLink[^>]*>\s*Launch Studio/);
  });

  it("privacy page keeps a space after every bold label (JSX eats trailing spaces)", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/privacy/page.tsx"),
      "utf-8"
    );
    expect(src).not.toMatch(/<\/strong> [A-Za-z]/);
    expect(src).toContain('<strong>Voice Data:</strong>{" "}When');
    expect(src).toContain('<strong>Email request:</strong>{" "}Email');
  });

  it("terms 'Last updated' keeps a space before the date", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/terms/page.tsx"),
      "utf-8"
    );
    expect(src).toContain('Last updated:{" "}{UPDATED}');
  });

  it("demo tabs keep a space after the em dash", () => {
    const src = readFileSync(
      path.resolve(
        __dirname,
        "../src/components/landing/InteractiveProductDemo.tsx"
      ),
      "utf-8"
    );
    expect(src).toContain("&mdash;{\" \"}{current.label}");
  });

  it("games segment serves a 404 title while the feature flag is off", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/app/(app)/games/layout.tsx"),
      "utf-8"
    );
    expect(src).toContain("generateMetadata");
    expect(src).toContain('title: "404 — Page Not Found"');
  });
});

// ── Trailer removal (Larry's order, 2026-11-10) ──────────
// The portrait StudioTour trailer (the one with the phone scene) is OFF the
// homepage for good. The assets stay in public/demos; only the page embed
// was removed. The homepage composition has changed since (the HowItsMade
// stepper that replaced the tour was itself replaced by Larry's mockup
// port, 2026-11-18), but the trailer ban is permanent.
describe("Discovery regression — trailer sources", () => {
  const homeSrc = readFileSync(
    path.resolve(__dirname, "../src/app/HomePageClient.tsx"),
    "utf-8"
  );

  it("keeps the trailer and the old tour off the homepage", () => {
    expect(homeSrc).not.toContain("litt-trailer");
    expect(homeSrc).not.toContain("StudioTour");
    // The simulated After Midnight mission panel that used to anchor the
    // hero was removed entirely by the seven-section homepage restructure
    // (owner order, 2026-12-05) — the ban now covers the demo panel too.
    expect(homeSrc).not.toContain("After Midnight");
  });

  it("ships both trailer assets in public/demos", () => {
    expect(existsSync(path.resolve(publicDir, "demos/litt-trailer.webm"))).toBe(true);
    expect(existsSync(path.resolve(publicDir, "demos/litt-trailer.mp4"))).toBe(true);
    expect(existsSync(path.resolve(publicDir, "demos/litt-trailer-poster.jpg"))).toBe(true);
  });
});
