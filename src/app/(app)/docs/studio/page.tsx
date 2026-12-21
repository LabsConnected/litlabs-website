import type { Metadata } from "next";
import { Suspense } from "react";
import StudioGuideClient from "./StudioGuideClient";
import { buildMetadata } from "@/lib/seo";

export const metadata: Metadata = buildMetadata({
  title: "Studio Guide",
  description:
    "How the LiTT Studio works: chat on the left, the Hybrid Board on the right — Preview, Images, Files, Code, Browser, Terminal, and Deploy — plus the Dashboard, models, and your own keys.",
  path: "/docs/studio",
  index: true,
});

export default function StudioGuidePage() {
  return (
    <Suspense fallback={<div className="min-h-[40vh]" />}>
      <StudioGuideClient />
    </Suspense>
  );
}
