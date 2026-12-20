"use client";

/**
 * HomeBaseBar — the V2 hybrid treatment for the protected home
 * project on /projects (Larry's pick from the mockup, 2026-12-19).
 *
 * The repo-backed home project (LabsConnected/litlabs-website) is
 * not a regular project in the grid: it is the site's home base.
 * It renders as a slim bar pinned at the top of the page — house
 * icon, "Home base", the site name, a live dot fed by the app's
 * own /api/health, and an Open control. Expanding it in place
 * reveals the full details (repo, branch, Protected, updated date)
 * and the quick actions Open Studio / View live site; it collapses
 * back to the slim bar.
 *
 * Neither state carries the unavailable / sandbox wording: that
 * explanation lives in Studio, behind the show-once notice
 * (lib/studio/host-exec-notice), where it belongs — the project
 * list is not where it should nag. The gate itself is untouched.
 *
 * The site facts are the protected home project's own: this bar
 * only ever renders for PROTECTED_HOME_PROJECT_REPO_FULL_NAME,
 * whose live site is litlabs.net (the deployment this app serves);
 * a previewUrl on the project data, when present, wins for the
 * View live site target.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, ChevronDown, ChevronUp, ExternalLink, Home } from "lucide-react";
import type { AppShellColors } from "@/components/app-shell/LiTTAppShell";
import { PROTECTED_HOME_PROJECT_LABEL } from "@/lib/projects/protected-project";
import type { ProjectCardData } from "./ProjectCard";

const HOME_SITE_LABEL = "litlabs.net";
const HOME_SITE_URL = "https://www.litlabs.net";

type HealthState = "checking" | "live" | "down";

function formatDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return null;
  return new Date(ts).toLocaleDateString();
}

export default function HomeBaseBar({
  project,
  colors: T,
  onOpen,
}: {
  project: ProjectCardData;
  colors: AppShellColors;
  onOpen: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [health, setHealth] = useState<HealthState>("checking");

  // The live dot reflects the site's real health, read from the
  // health endpoint the app already exposes — no new backend.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/health", {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        setHealth(data?.status === "ok" ? "live" : "down");
      })
      .catch(() => {
        if (!cancelled) setHealth("down");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const branch = project.workspaceBranch ?? project.githubBranch;
  const updated = formatDate(project.updatedAt);
  const repoName = project.githubFullName ?? project.name;
  const liveUrl = project.previewUrl ?? HOME_SITE_URL;
  const studioHref = `/studio?project=${encodeURIComponent(project.id)}`;
  const dotColor =
    health === "live" ? "#34d399" : health === "down" ? "#f87171" : T.textMuted;

  return (
    <div
      className="mb-3 rounded-2xl border"
      style={{ backgroundColor: `${T.boxBg}b8`, borderColor: `${T.borderColor}45` }}
      data-testid="home-base-bar"
    >
      <div className="flex items-center gap-3 px-4 py-3">
        <span
          className="grid h-9 w-9 shrink-0 place-items-center rounded-xl"
          style={{ backgroundColor: `${T.accentColor}18`, color: T.accentColor }}
        >
          <Home size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-black" style={{ color: T.headerColor }}>
            Home base
          </span>
          <span className="block truncate text-[11px]" style={{ color: T.textMuted }}>
            {HOME_SITE_LABEL}
          </span>
        </span>
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
          data-testid="home-base-health-dot"
          data-health={health}
          role="img"
          aria-label={
            health === "live"
              ? "Site live"
              : health === "down"
                ? "Site health check failed"
                : "Checking site health"
          }
          title={
            health === "live"
              ? "Site live"
              : health === "down"
                ? "Site health check failed"
                : "Checking site health"
          }
        />
        <Link
          href={studioHref}
          onClick={() => onOpen(project.id)}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-[11px] font-black"
          style={{ backgroundColor: T.accentColor, color: T.bgColor }}
          data-testid="home-base-open"
        >
          Open <ArrowRight size={12} />
        </Link>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse home base details" : "Expand home base details"}
          data-testid="home-base-toggle"
          className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border transition hover:bg-white/8"
          style={{ borderColor: `${T.borderColor}55`, color: T.textColor }}
        >
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {expanded && (
        <div
          className="border-t px-4 py-3"
          style={{ borderColor: `${T.borderColor}35` }}
          data-testid="home-base-details"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]" style={{ color: T.textMuted }}>
            <span className="font-bold" style={{ color: T.textColor }}>{repoName}</span>
            {branch && <span>Branch: {branch}</span>}
            <span
              className="rounded-full px-2 py-0.5 text-[9px] font-black uppercase"
              style={{
                backgroundColor: `${T.accentColor}18`,
                color: T.accentColor,
                border: `1px solid ${T.accentColor}45`,
              }}
            >
              {PROTECTED_HOME_PROJECT_LABEL}
            </span>
            {updated && <span>Updated {updated}</span>}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link
              href={studioHref}
              onClick={() => onOpen(project.id)}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3.5 text-[11px] font-black"
              style={{ backgroundColor: T.accentColor, color: T.bgColor }}
              data-testid="home-base-open-studio"
            >
              Open Studio <ArrowRight size={12} />
            </Link>
            <a
              href={liveUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border px-3.5 text-[11px] font-black"
              style={{ borderColor: `${T.borderColor}55`, color: T.textColor }}
              data-testid="home-base-view-live"
            >
              View live site <ExternalLink size={12} />
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
