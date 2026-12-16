/**
 * Shared parse of GET /api/studio-projects.
 *
 * Dashboard, Profile, and /projects must show the same rows. The API
 * returns `{ projects, systemProjects, legacyOnly }`; callers that
 * only read `projects` silently drop legacy-only work, and callers
 * that never hit this endpoint (mission-control) drop first-run
 * studio projects. System workspaces are history-complete in their
 * own bucket and never merge into the selectable list.
 */

export const STUDIO_PROJECTS_API = "/api/studio-projects";

export type CanonicalListProject = {
  id: string;
  name: string;
  sourceType?: string;
  githubFullName?: string | null;
  githubBranch?: string | null;
  workspaceStatus?: string;
  runtimeStatus?: string;
  updatedAt?: string;
  workspaceError?: string | null;
  runtimeError?: string | null;
  isSystem?: boolean;
};

export type StudioProjectsPayload = {
  projects?: CanonicalListProject[];
  systemProjects?: CanonicalListProject[];
  legacyOnly?: CanonicalListProject[];
};

export function mergeCanonicalProjectList(
  data: StudioProjectsPayload | null | undefined,
): CanonicalListProject[] {
  if (!data || typeof data !== "object") return [];
  const canonical = Array.isArray(data.projects) ? data.projects : [];
  const legacy = Array.isArray(data.legacyOnly) ? data.legacyOnly : [];
  const seen = new Set<string>();
  const out: CanonicalListProject[] = [];
  for (const project of [...canonical, ...legacy]) {
    if (!project || typeof project.id !== "string" || !project.id) continue;
    // Defense in depth: a system row must never become selectable
    // through the normal merge, wherever a payload placed it.
    if (project.isSystem === true) continue;
    if (seen.has(project.id)) continue;
    seen.add(project.id);
    out.push(project);
  }
  return out;
}

/** System workspaces from the payload, for labeled history display only. */
export function listSystemProjects(
  data: StudioProjectsPayload | null | undefined,
): CanonicalListProject[] {
  if (!data || typeof data !== "object") return [];
  const rows = Array.isArray(data.systemProjects) ? data.systemProjects : [];
  return rows.filter(
    (project) =>
      project && typeof project.id === "string" && project.id.length > 0,
  );
}

export function studioProjectHref(projectId: string): string {
  return `/studio?project=${encodeURIComponent(projectId)}`;
}
