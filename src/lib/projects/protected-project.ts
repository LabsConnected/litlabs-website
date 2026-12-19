/**
 * Protected home project.
 *
 * Larry's home project — the studio_projects row bound to the
 * LabsConnected/litlabs-website repository — must never be deleted:
 * not from the Studio UI, not through any API route, not by any
 * account (including the OWNER). It is the one project kept when all
 * others were cleared on 2026-12-17, and Larry ordered it made
 * undeletable on 2026-12-18.
 *
 * Identification is by the project's stored GitHub identity (the
 * repository full name persisted on the project row), NOT by the
 * is_system flag: system projects are server-owned workspaces that
 * are hidden from normal project lists, while the home project is a
 * normal, listed, fully usable project in every other respect.
 *
 * This module is dependency-free so server code (project repository,
 * API routes) and client components (project picker, project cards)
 * all share the exact same check and wording.
 */

/** Repository full name of the protected home project. */
export const PROTECTED_HOME_PROJECT_REPO_FULL_NAME =
  "LabsConnected/litlabs-website";

/** Label rendered in place of the delete affordance for this project. */
export const PROTECTED_HOME_PROJECT_LABEL = "Home project · Protected";

/** Plain-words refusal returned by every project-delete path. */
export const PROTECTED_HOME_PROJECT_DELETE_ERROR =
  "This is the protected home project and can't be deleted.";

/**
 * True when a stored repository full name identifies the protected
 * home project. GitHub repository names are case-insensitive, so the
 * comparison is too; surrounding whitespace is ignored.
 */
export function isProtectedHomeProjectRepoFullName(
  fullName: string | null | undefined,
): boolean {
  if (!fullName) return false;
  return (
    fullName.trim().toLowerCase() ===
    PROTECTED_HOME_PROJECT_REPO_FULL_NAME.toLowerCase()
  );
}

/**
 * True when a project (canonical shape, or any object carrying the
 * stored GitHub full name) is the protected home project.
 */
export function isProtectedHomeProject(project: {
  githubFullName?: string | null;
}): boolean {
  return isProtectedHomeProjectRepoFullName(project?.githubFullName);
}
