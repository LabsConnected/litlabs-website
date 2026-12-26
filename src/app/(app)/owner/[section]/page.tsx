import { notFound } from "next/navigation";
import { OWNER_NAV } from "../_components/owner-nav";
import { ComingSoon } from "../_components/ComingSoon";

export default async function OwnerSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  // "files" has its own real page at owner/files/page.tsx, which Next.js
  // routes to before this catch-all ever matches — this branch only
  // exists so a stale/bookmarked /owner/files-typo URL still 404s cleanly
  // rather than falling through to a placeholder with no matching item.
  const item = OWNER_NAV.find((n) => n.slug === section);
  if (!item || item.built) notFound();
  return <ComingSoon title={item.label} />;
}
