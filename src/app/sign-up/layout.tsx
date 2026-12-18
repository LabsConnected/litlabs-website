import type { Metadata } from "next";
import { buildMetadata } from "@/lib/seo";

export const metadata: Metadata = buildMetadata({
  title: "Sign Up",
  description: "Create your free LiTT account. No credit card required.",
  path: "/sign-up",
  index: false,
});

// Visitor fix (2026-12-17): this route used to sit inside the (app)
// group, whose layout force-dynamics the whole subtree. Moving the
// route to top level (so a first-time visitor no longer downloads
// the Studio shell before the form paints) must not silently change
// its rendering mode — an auth page is inherently dynamic, so keep
// force-dynamic here explicitly.
export const dynamic = "force-dynamic";

export default function NoIndexLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
