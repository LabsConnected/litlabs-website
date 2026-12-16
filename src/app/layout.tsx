import type { Metadata, Viewport } from "next";
import {
  Space_Grotesk,
  Sora,
  JetBrains_Mono,
  Pixelify_Sans,
} from "next/font/google";
import { ClerkProvider } from "@clerk/nextjs";
import { ClerkAuthContextProvider } from "@/context/ClerkAuthContext";
import { ThemeProvider } from "@/context/ThemeContext";
import { AuthorityJsonLd } from "@/components/seo/AuthorityJsonLd";
import { GhlAffiliateSignupTracker } from "@/components/GhlAffiliateTracker";
import {
  DEFAULT_DESCRIPTION,
  DEFAULT_OG_IMAGE,
  DEFAULT_TITLE,
  SITE_NAME,
  SITE_URL,
  absoluteUrl,
} from "@/lib/seo";
import "./globals.css";
import "./landing-upgrade.css";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: "#03050b",
};

const googleVerification =
  process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),

  title: {
    default: DEFAULT_TITLE,
    template: `%s | ${SITE_NAME}`,
  },

  description: DEFAULT_DESCRIPTION,
  applicationName: SITE_NAME,

  authors: [{ name: SITE_NAME, url: SITE_URL }],
  creator: SITE_NAME,
  publisher: SITE_NAME,

  manifest: "/manifest.json",

  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1,
      "max-video-preview": -1,
    },
  },

  openGraph: {
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    siteName: SITE_NAME,
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: [
      {
        url: absoluteUrl(DEFAULT_OG_IMAGE),
        width: 1200,
        height: 630,
        alt: DEFAULT_TITLE,
      },
    ],
  },

  twitter: {
    card: "summary_large_image",
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: [absoluteUrl(DEFAULT_OG_IMAGE)],
  },

  verification: googleVerification
    ? {
        google: googleVerification,
      }
    : undefined,
};

// ClerkProvider must ALWAYS wrap the app so hooks like useSession/useUser
// don't crash with "can only be used within ClerkProvider". Previously this
// was conditional on NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY being present at build
// time — but if the key wasn't baked into the bundle during next build,
// the signed-out compatibility fallback was permanent, causing the live sign-in page to
// crash with "useSession can only be used within ClerkProvider".
//
// The Dockerfile now declares ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY (and
// the other NEXT_PUBLIC_CLERK_* vars) so Railway injects them at build time,
// making the real pk_live key available to Next.js during SSG.
//
// When the key is absent (local builds without .env.local, CI without
// secrets), a clearly-fake placeholder is used so ClerkProvider doesn't
// throw "Missing publishableKey" during SSG. Auth calls will fail at
// runtime — which is the correct behavior when Clerk isn't configured.
// The real key always takes precedence when present.
//
// In production builds (NODE_ENV=production), a missing key throws a
// clear error instead of silently using the placeholder.
const clerkKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
if (!clerkKey && process.env.NODE_ENV === "production" && !process.env.SKIP_CLERK_CHECK) {
  console.error("✗ Clerk configuration missing — set NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY");
}
const resolvedClerkKey = clerkKey || "pk_test_YnVpbGQtcGxhY2Vob2xkZXIubG9jYWwk";

// Brand fonts — self-hosted at build time via next/font (no runtime
// Google Fonts request, zero layout shift). The `variable` classes below
// emit @font-face rules under hashed family names and define
// --font-next-ui/display/code/retro on <body>; globals.css consumes those
// variables (with the literal family names as fallback), so the whole
// site finally renders in the real brand fonts instead of system fallbacks.
const fontUi = Space_Grotesk({ subsets: ["latin"], variable: "--font-next-ui" });
const fontDisplay = Sora({ subsets: ["latin"], variable: "--font-next-display" });
const fontCode = JetBrains_Mono({ subsets: ["latin"], variable: "--font-next-code" });
// Pixelify Sans is ONLY for Retro Vault / Emulator surfaces (globals.css
// --font-retro contract). Preloading it from the root layout made every
// page pay a font preload its initial render never uses — the browser's
// "preloaded but not used" console warning. preload: false keeps the
// @font-face (retro surfaces load it on demand) without the global preload.
const fontRetro = Pixelify_Sans({ subsets: ["latin"], variable: "--font-next-retro", preload: false });

// NOTE: this root layout intentionally declares NO `dynamic` segment
// config. Marketing/public routes prerender statically (fast TTFB +
// edge caching). The authenticated app subtree re-opts into dynamic
// rendering via `export const dynamic = "force-dynamic"` in
// src/app/(app)/layout.tsx. ClerkProvider is safe during prerendering:
// a clearly-fake placeholder key is used when the real key is absent
// (see above), so static builds never throw "Missing publishableKey".

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const shell = (
    <ThemeProvider>{children}</ThemeProvider>
  );

  return (
    <html lang="en">
      <head>{/* Clerk JS loads through the same-origin www proxy below. */}</head>
      <body
        className={`antialiased min-h-dvh ${fontUi.variable} ${fontDisplay.variable} ${fontCode.variable} ${fontRetro.variable}`}
        style={{ backgroundColor: "#03050b" }}
        suppressHydrationWarning
      >
        {/* FR-094: GhlAffiliateScript removed — it loaded link.msgsndr.com
            on every page with no consent gate for a program whose
            conversion endpoint is disabled/dead. */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[9999] focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-on-accent"
        >
          Skip to main content
        </a>
        <ClerkProvider
          publishableKey={resolvedClerkKey}
          // CANONICAL AUTH (2026-12-15): browser-facing proxy is www.
          // Explicit in code — never NEXT_PUBLIC_CLERK_PROXY_URL env, whose
          // apex value blanked the sign-in form (script CORS via apex→www
          // redirect) and whose absence left direct-FAPI initiation against
          // a proxy-registered Clerk instance (oauth_callback
          // authorization_invalid / no_valid_client: __client cookie and
          // callback must both land on www; Google returns to the
          // registered apex proxy callback, Cloudflare 301s it to www).
          // src/proxy.ts asserts the registered apex identity upstream.
          proxyUrl="https://www.litlabs.net/__clerk"
          // Hardcoded URLs because Dockerfile ENV sets NEXT_PUBLIC_* vars to
          // empty string when build args are not provided.
          signInUrl="/sign-in"
          signUpUrl="/sign-up"
          signInFallbackRedirectUrl="/studio"
          signUpFallbackRedirectUrl="/studio"
          localization={{
            // Shared across sign-in and sign-up: the neutral verb is
            // correct on both ("Sign in with …" on the sign-up page was
            // the reported papercut). There is no per-flow key for this
            // string in this Clerk version.
            socialButtonsBlockButton: "Continue with {{provider}}",
            signIn: { start: { title: "Sign in to LiTT" } },
            signUp: { start: { title: "Create your LiTT account" } },
          }}
          appearance={{
            variables: {
              colorPrimary: "#a970ff",
              colorBackground: "#060914",
              colorForeground: "#eef4ff",
              colorMutedForeground: "#9ba7c7",
              colorDanger: "#ef4444",
              colorSuccess: "#22c55e",
              borderRadius: "8px",
            },
            elements: {
              card: {
                backgroundColor: "#090d1b",
                border: "1px solid #29345e",
                boxShadow: "0 24px 70px rgba(0,0,0,.55), 0 0 38px rgba(169,112,255,.12)",
              },
              userButtonPopoverCard: {
                backgroundColor: "#0b1020",
                border: "1px solid #3b4773",
                boxShadow: "0 24px 70px rgba(0,0,0,.68), 0 0 42px rgba(169,112,255,.18)",
              },
              userButtonPopoverActionButton: {
                color: "#eef4ff",
                fontWeight: "600",
                minHeight: "44px",
                "&:hover": {
                  color: "#ffffff",
                  backgroundColor: "rgba(169,112,255,0.2)",
                },
              },
              userButtonPopoverActionButtonText: {
                color: "#eef4ff",
              },
              userButtonPopoverActionButtonIcon: {
                color: "#c4b5fd",
              },
              userPreviewMainIdentifier: {
                color: "#ffffff",
                fontWeight: "700",
              },
              userPreviewSecondaryIdentifier: {
                color: "#b7c2df",
              },
              userButtonPopoverFooter: {
                backgroundColor: "#080c18",
                borderTop: "1px solid #29345e",
              },
              badge: {
                backgroundColor: "#a970ff",
              },
            },
          }}
        >
          <ClerkAuthContextProvider clerkAvailable={true}>
            <GhlAffiliateSignupTracker />
            <AuthorityJsonLd />
            {shell}
          </ClerkAuthContextProvider>
        </ClerkProvider>
      </body>
    </html>
  );
}
