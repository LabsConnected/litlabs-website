import type { Metadata } from "next";
import HomePageClient from "@/app/HomePageClient";
import { JsonLd } from "@/components/seo/JsonLd";
import {
  DEFAULT_DESCRIPTION,
  SITE_NAME,
  SITE_URL,
  absoluteUrl,
  buildMetadata,
} from "@/lib/seo";
import {
  formatBits,
  getPlanCreditAllowance,
} from "@/config/plan-entitlements";
import { PLANS, type PlanId } from "@/config/plans";

/**
 * Schema.org offer price for a plan, derived from the SAME plans config
 * /pricing renders (PLANS[id].default_price) so the two surfaces can never
 * drift. Cents → the bare numeric string schema.org expects:
 * 0 → "0", 999 → "9.99", 1999 → "19.99", 3999 → "39.99".
 */
function planOfferPrice(id: PlanId): string {
  return String((PLANS[id].default_price ?? 0) / 100);
}

// ISR — revalidate every 60s so CDN picks up new deploys without manual purge.
export const revalidate = 60;

export const metadata: Metadata = {
  ...buildMetadata({
    title: "LiTT: AI Website Builder for Small Businesses",
    description:
      "Create websites, build applications and work with AI in one connected workspace — or have our team build your business website for you.",
    path: "/",
    index: true,
  }),
  title: { absolute: "LiTT: AI Website Builder for Small Businesses | LiTTree LabStudios · litlabs.net" },
  // Share-preview metadata (Larry, 2026-12-05): social previews lead
  // with the small-business website offer. The og image is a clean
  // 1200×630 banner at /og/homepage-share.png (dark background, small
  // LiTT logo, "Describe it. LiTT builds it."); the robot art stays
  // the site-wide default share image everywhere else.
  openGraph: {
    type: "website",
    url: absoluteUrl("/"),
    siteName: SITE_NAME,
    title: "LiTT: AI Website Builder for Small Businesses | LiTTree LabStudios",
    description:
      "Describe your website in plain words. LiTT builds it, shows you a live preview and publishes it. Start free.",
    images: [
      {
        url: absoluteUrl("/og/homepage-share.png"),
        width: 1200,
        height: 630,
        alt: "LiTT: AI Website Builder for Small Businesses | LiTTree LabStudios",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "LiTT: AI Website Builder for Small Businesses | LiTTree LabStudios",
    description:
      "Describe your website in plain words. LiTT builds it, shows you a live preview and publishes it. Start free.",
    images: [absoluteUrl("/og/homepage-share.png")],
  },
};

const homeSchema = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${SITE_URL}/#organization`,
      name: SITE_NAME,
      alternateName: [
        "LitLabs",
        "Lit Labs",
        "LiTTree",
        "LiTTree Labs",
        "LiTTree LabStudio",
        "LiTT Labs",
        "litlabs.net",
      ],
      url: SITE_URL,
      telephone: "+1-231-428-5411",
      address: {
        "@type": "PostalAddress",
        streetAddress: "17082 Ontario Dr",
        addressLocality: "Spring Lake",
        addressRegion: "MI",
        postalCode: "49456",
        addressCountry: "US",
      },
      sameAs: [
        "https://github.com/LabsConnected",
        "https://www.youtube.com/@LiTTreeLabStudios",
        "https://www.linkedin.com/company/litlabs",
      ],
      logo: {
        "@type": "ImageObject",
        url: absoluteUrl("/icon-512.png"),
        width: 512,
        height: 512,
      },
      image: absoluteUrl("/opengraph-image.png"),
      description: DEFAULT_DESCRIPTION,
    },
    {
      "@type": "WebSite",
      "@id": `${SITE_URL}/#website`,
      url: SITE_URL,
      name: SITE_NAME,
      alternateName: [
        "LitLabs",
        "Lit Labs",
        "LiTTree",
        "LiTTree Labs",
        "litlabs.net",
      ],
      description: DEFAULT_DESCRIPTION,
      publisher: {
        "@id": `${SITE_URL}/#organization`,
      },
      inLanguage: "en-US",
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${SITE_URL}/#litt-application`,
      name: "LiTT",
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Web",
      url: SITE_URL,
      description:
        "LiTT plans, builds, edits real projects, uses tools, verifies the work, and helps you ship—all from one workspace.",
      publisher: {
        "@id": `${SITE_URL}/#organization`,
      },
      offers: [
        {
          "@type": "Offer",
          name: "Starter",
          price: planOfferPrice("starter"),
          priceCurrency: "USD",
          url: absoluteUrl("/pricing"),
          description:
            `Free forever. ${formatBits(getPlanCreditAllowance("starter"))} LiTTBits (one-time), 1 active project.`,
        },
        {
          "@type": "Offer",
          name: "Creator Lite",
          price: planOfferPrice("creator_lite"),
          priceCurrency: "USD",
          url: absoluteUrl("/pricing"),
          description:
            `Entry paid tier — creator tools at a lower price. ${formatBits(getPlanCreditAllowance("creator_lite"))} LiTTBits monthly, 3 active projects.`,
        },
        {
          "@type": "Offer",
          name: "Creator Beta",
          price: planOfferPrice("creator_beta"),
          priceCurrency: "USD",
          url: absoluteUrl("/pricing"),
          description:
            `Research, write, and market with AI agents. ${formatBits(getPlanCreditAllowance("creator_beta"))} LiTTBits monthly, 5 active projects.`,
        },
        {
          "@type": "Offer",
          name: "Pro Builder",
          price: planOfferPrice("pro_builder_beta"),
          priceCurrency: "USD",
          url: absoluteUrl("/pricing"),
          description:
            `Build, debug, and deploy with full AI tooling. ${formatBits(getPlanCreditAllowance("pro_builder_beta"))} LiTTBits monthly, 25 active projects.`,
        },
      ],
    },
  ],
};

export default function HomePage() {
  return (
    <>
      <JsonLd data={homeSchema} />
      <HomePageClient />
    </>
  );
}
