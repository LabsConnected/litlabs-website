/**
 * Canonical Project Repository.
 *
 * Server-side service for all Project operations. New code should use
 * this instead of querying `projects` or `studio_projects` directly.
 *
 * - studio_projects is the canonical table (supports blank + GitHub projects)
 * - projects (legacy) is read-only here, surfaced via compatibility mapping
 * - Neither table is dropped or destructively migrated
 */

import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { studioLog } from "@/lib/studio/logger";
import {
  getPreviewStatusInternal,
  buildPreviewProxyUrl,
  type PreviewStatusResponse,
} from "@/lib/terminal-internal-client";
import type { StudioProjectRow, LegacyProjectRow } from "./types";
import { normalizeProjectName } from "./project-name";
import { isWorkspaceSeedIdentical } from "./workspace-seed-check";
import {
  rowToCanonical,
  legacyRowToCanonical,
  type CanonicalProject,
  type CreateBlankProjectInput,
  type CreateGithubProjectInput,
  type CreateLocalProjectInput,
  type ProjectListResult,
  type ProjectTemplateId,
} from "./types";

const TABLE = "studio_projects";
const LEGACY_TABLE = "projects";

/** Templates with their default file structure and commands. */
export const PROJECT_TEMPLATES: Record<
  ProjectTemplateId,
  {
    label: string;
    description: string;
    framework: string;
    packageManager: string;
    installCommand: string;
    developmentCommand: string;
    buildCommand: string;
    testCommand: string;
  }
> = {
  "blank-static": {
    label: "Blank Static Site",
    description: "A single index.html with minimal CSS. No build step.",
    framework: "static",
    packageManager: "none",
    installCommand: "",
    developmentCommand: "",
    buildCommand: "",
    testCommand: "",
  },
  "empty-static": {
    label: "Empty Static Site",
    description: "An empty managed workspace. LiTT creates the application files from your request.",
    framework: "static",
    packageManager: "none",
    installCommand: "",
    developmentCommand: "",
    buildCommand: "",
    testCommand: "",
  },
  nextjs: {
    label: "Next.js Application",
    description: "Next.js 16 with React 19, Tailwind CSS, TypeScript.",
    framework: "nextjs",
    packageManager: "pnpm",
    installCommand: "pnpm install",
    developmentCommand: "pnpm dev",
    buildCommand: "pnpm build",
    testCommand: "pnpm test",
  },
  "react-vite": {
    label: "React + Vite",
    description: "React 19 with Vite, TypeScript, Tailwind CSS.",
    framework: "vite",
    packageManager: "pnpm",
    installCommand: "pnpm install",
    developmentCommand: "pnpm dev",
    buildCommand: "pnpm build",
    testCommand: "pnpm test",
  },
  "expo-react-native": {
    label: "Expo + React Native (Android-first)",
    description: "Expo SDK 57 + React Native 0.86 + Expo Router. Android priority, iOS later.",
    framework: "expo",
    packageManager: "pnpm",
    installCommand: "pnpm install",
    developmentCommand: "pnpm --filter @litt/companion start",
    buildCommand: "pnpm --filter @litt/companion check",
    testCommand: "pnpm --filter @litt/companion typecheck",
  },
};

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/**
 * Create a blank (non-GitHub) project in the canonical studio_projects table.
 */
export async function createBlankProject(
  input: CreateBlankProjectInput,
): Promise<CanonicalProject> {
  const template = PROJECT_TEMPLATES[input.templateId];
  if (!template) {
    throw new Error(`Unknown template: ${input.templateId}`);
  }

  const name = normalizeProjectName(input.name);
  const slug = slugify(name) || `project-${Date.now()}`;

  // Idempotent create: the caller supplies one key per user submission
  // and reuses it only for retries of the SAME submission. The partial
  // unique index on (user_id, idempotency_key) makes the guarantee
  // database-backed rather than heuristic: a same-key row is the project
  // this submission already made, so return it instead of inserting.
  const idempotencyKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim()
      : null;
  if (idempotencyKey) {
    const { data: existing, error: keyError } = await supabaseAdmin
      .from(TABLE)
      .select("*")
      .eq("user_id", input.userId)
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();
    // Fail loudly on lookup errors — e.g. a pre-migration database where
    // the column does not exist yet. Silently continuing would mint the
    // duplicates the index exists to prevent; keyed creates only ship
    // after migration 20261018000000 has been applied.
    if (keyError) {
      throw new Error(`Failed to check create idempotency: ${keyError.message}`);
    }
    if (existing) {
      return rowToCanonical(existing as StudioProjectRow);
    }
  }

  const insert: Record<string, unknown> = {
    user_id: input.userId,
    name,
    slug,
    source_type: "blank",
    access_mode: input.accessMode ?? "private",
    is_system: false,
    template_id: input.templateId,
    github_installation_id: null,
    github_repository_id: null,
    github_owner: null,
    github_repo: null,
    github_full_name: null,
    github_default_branch: null,
    github_branch: null,
    framework: template.framework,
    package_manager: template.packageManager,
    root_directory: ".",
    development_command: template.developmentCommand || null,
    build_command: template.buildCommand || null,
    test_command: template.testCommand || null,
    install_command: template.installCommand || null,
    workspace_status: "not_prepared",
    runtime_status: "stopped",
  };

  // The column only exists once migration 20261018000000 is applied.
  // Keyed inserts always carry it; unkeyed programmatic creates omit the
  // column entirely so they keep working against a pre-migration schema.
  if (idempotencyKey) {
    insert.idempotency_key = idempotencyKey;
  }

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert(insert)
    .select()
    .single();

  if (error || !data) {
    // 23505 unique_violation: a concurrent create carrying the same
    // submission key committed between our pre-check and this insert.
    // The winner IS the project this submission already made — fetch and
    // return it instead of surfacing a conflict error to a retry.
    if (idempotencyKey && (error as { code?: string } | null)?.code === "23505") {
      const { data: existing } = await supabaseAdmin
        .from(TABLE)
        .select("*")
        .eq("user_id", input.userId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (existing) {
        return rowToCanonical(existing as StudioProjectRow);
      }
    }
    throw new Error(`Failed to create project: ${error?.message ?? "unknown error"}`);
  }

  return rowToCanonical(data as StudioProjectRow);
}

/** How many candidate projects to untouched-check per reuse lookup. */
const PROJECT_REUSE_CANDIDATE_LIMIT = 10;

type ProjectActivityTable =
  | "studio_tasks"
  | "agent_paused_runs"
  | "user_project_deployments";

/** Count rows in an activity table for one project, fail-safe. */
async function countProjectActivity(
  table: ProjectActivityTable,
  userId: string,
  projectId: string,
): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from(table)
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("project_id", projectId);
  // Unknown counts as activity: never reuse on uncertainty.
  if (error || count === null) return Number.POSITIVE_INFINITY;
  return count;
}

/** Count conversation messages across every conversation in a project. */
async function countProjectMessages(
  userId: string,
  projectId: string,
): Promise<number> {
  const { data: conversations, error } = await supabaseAdmin
    .from("studio_conversations")
    .select("id")
    .eq("owner_id", userId)
    .eq("project_id", projectId);
  if (error || !conversations) return Number.POSITIVE_INFINITY;
  if (conversations.length === 0) return 0;
  const { count, error: countError } = await supabaseAdmin
    .from("studio_conversation_messages")
    .select("id", { count: "exact", head: true })
    .in(
      "conversation_id",
      conversations.map((c) => c.id as string),
    );
  if (countError || count === null) return Number.POSITIVE_INFINITY;
  return count;
}

/** Activity counts for one project; unknown counts surface as Infinity. */
interface ProjectActivityCounts {
  messages: number;
  tasks: number;
  pausedRuns: number;
  deployments: number;
}

async function getProjectActivityCounts(
  userId: string,
  projectId: string,
): Promise<ProjectActivityCounts> {
  const [messages, tasks, pausedRuns, deployments] = await Promise.all([
    countProjectMessages(userId, projectId),
    countProjectActivity("studio_tasks", userId, projectId),
    countProjectActivity("agent_paused_runs", userId, projectId),
    countProjectActivity("user_project_deployments", userId, projectId),
  ]);
  return { messages, tasks, pausedRuns, deployments };
}

/**
 * The reuse verdict for one candidate, in two tiers:
 *
 * 1. UNTOUCHED (the original #903 rule): zero messages, zero tasks,
 *    zero paused runs, zero deployments — proven by counts alone.
 * 2. ENTERED BUT CONTENTLESS: the project was entered (messages, tasks
 *    or paused runs exist — the entry flow routes straight into chat,
 *    so first use used to disqualify a shell forever and every
 *    re-entry minted another duplicate) but it has NO deployments and
 *    its workspace is still byte-identical to the seeded starter (see
 *    workspace-seed-check.ts). Re-focusing it loses nothing: there is
 *    no user-authored content in it yet.
 *
 * Hard lines, both tiers: a deployment always disqualifies (a deployed
 * project is user value, whatever its files look like); any count that
 * cannot be proven disqualifies (never reuse on uncertainty); and
 * tier 2 requires the workspace proof — an entered project whose
 * workspace differs from the seed in any byte (including an index.html
 * overwritten to empty by a started-but-unfinished build, which is NOT
 * the seed) is never reused.
 */
async function isProjectReusableBlank(
  userId: string,
  row: StudioProjectRow,
): Promise<boolean> {
  const counts = await getProjectActivityCounts(userId, row.id);
  const known =
    Number.isFinite(counts.messages) &&
    Number.isFinite(counts.tasks) &&
    Number.isFinite(counts.pausedRuns) &&
    Number.isFinite(counts.deployments);
  if (!known) return false;
  if (counts.deployments > 0) return false;
  if (counts.messages === 0 && counts.tasks === 0 && counts.pausedRuns === 0) {
    return true;
  }
  return isWorkspaceSeedIdentical(userId, {
    id: row.id,
    templateId: row.template_id,
    workspaceId: row.workspace_id,
    workspaceStatus: row.workspace_status,
    workspaceRoot: row.workspace_root,
  });
}

/**
 * Find an existing blank project that a fresh entry may focus instead
 * of minting another record — the project-level equivalent of
 * findReusableEmptyConversation. Candidates are the user's own
 * non-system blank projects whose stored name still equals the entry
 * name (a renamed project never matches) and whose template matches;
 * a candidate is returned only when it is provably reusable (see
 * isProjectReusableBlank): untouched, or entered but still holding no
 * user-authored content and no deployments. Most recently updated
 * wins. Bounded scan, mirroring the conversation rule.
 *
 * This is a hygiene guard for entry flows that always ask for the
 * same default project (e.g. the Studio Website chip's "New Website");
 * it is NOT a general create dedupe — callers opt in explicitly, and
 * the per-submission idempotency key guarantee is unaffected.
 */
export async function findReusableEmptyBlankProject(
  userId: string,
  input: { name: string; templateId: ProjectTemplateId },
): Promise<CanonicalProject | null> {
  const name = normalizeProjectName(input.name);
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("source_type", "blank")
    .eq("is_system", false)
    .eq("template_id", input.templateId)
    .eq("name", name)
    .order("updated_at", { ascending: false })
    .limit(PROJECT_REUSE_CANDIDATE_LIMIT);
  // A failed lookup must never fall through to a guess — no reuse.
  if (error || !data) return null;
  for (const row of data) {
    if (await isProjectReusableBlank(userId, row as StudioProjectRow)) {
      return rowToCanonical(row as StudioProjectRow);
    }
  }
  return null;
}

/**
 * Thrown when a create would violate the one-project-per-repository
 * invariant. Carries the already-connected project so callers can surface
 * an actionable 409 instead of a raw constraint error.
 */
export class ProjectConflictError extends Error {
  readonly existing: CanonicalProject;
  constructor(existing: CanonicalProject) {
    super(
      `Repository ${existing.githubFullName ?? ""} is already connected as project "${existing.name}".`,
    );
    this.name = "ProjectConflictError";
    this.existing = existing;
  }
}

/** Find the canonical project a user already connected for a repository. */
export async function findProjectByGithubRepository(
  userId: string,
  githubRepositoryId: number,
): Promise<CanonicalProject | null> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("github_repository_id", githubRepositoryId)
    .eq("is_system", false)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to check for an existing project: ${error.message}`);
  }
  return data ? rowToCanonical(data as StudioProjectRow) : null;
}

/**
 * Create a GitHub-backed project in the canonical studio_projects table.
 * Does NOT touch the legacy `projects` table.
 * Throws ProjectConflictError when the repository is already connected.
 */
export async function createGithubProject(
  input: CreateGithubProjectInput,
): Promise<CanonicalProject> {
  const existing = await findProjectByGithubRepository(
    input.userId,
    input.githubRepositoryId,
  );
  if (existing) {
    throw new ProjectConflictError(existing);
  }

  const slug = input.slug || slugify(input.githubRepo);

  const insert: Record<string, unknown> = {
    user_id: input.userId,
    name: input.name,
    slug,
    source_type: "github",
    access_mode: input.accessMode ?? "private",
    template_id: null,
    github_installation_id: input.githubInstallationId,
    github_repository_id: input.githubRepositoryId,
    github_owner: input.githubOwner,
    github_repo: input.githubRepo,
    github_full_name: input.githubFullName,
    github_default_branch: input.githubDefaultBranch ?? "main",
    github_branch: input.githubBranch ?? "main",
    workspace_status: "not_prepared",
    runtime_status: "stopped",
  };

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert(insert)
    .select()
    .single();

  if (error || !data) {
    // Unique-race fallback: another request connected the same repository
    // between the pre-check and this insert. Report it as a conflict, not
    // a raw Postgres error.
    if (error?.code === "23505") {
      const winner = await findProjectByGithubRepository(
        input.userId,
        input.githubRepositoryId,
      );
      if (winner) throw new ProjectConflictError(winner);
    }
    throw new Error(`Failed to create project: ${error?.message ?? "unknown error"}`);
  }

  return rowToCanonical(data as StudioProjectRow);
}

/**
 * Re-mint a stored preview URL on read (Phase 2 build-list §3.3).
 *
 * Scoped preview URLs carry a signed token that expires after five
 * minutes, so the URL persisted on the project row is NOT durable —
 * any reader that treats it as such hands the browser a dead link.
 * When the row says the runtime is ready and the stored URL targets
 * the terminal preview proxy, replace it with a freshly minted scoped
 * URL for this read. The row itself is left untouched (the next start
 * or reconcile persists its own URL); non-proxy URLs (e.g. static
 * serve paths) and non-ready rows pass through unchanged.
 */
export function refreshStoredPreviewUrl(
  project: CanonicalProject,
  baseOverride?: string | null,
): CanonicalProject {
  if (project.runtimeStatus !== "ready" || !project.workspaceId || !project.previewUrl) {
    return project;
  }
  let pathname: string;
  try {
    pathname = new URL(project.previewUrl).pathname;
  } catch {
    return project;
  }
  if (!pathname.startsWith("/preview/")) return project;
  return {
    ...project,
    previewUrl: buildPreviewProxyUrl(
      project.workspaceId,
      {
        userId: project.userId,
        projectId: project.id,
      },
      baseOverride ?? undefined,
    ),
  };
}

/**
 * Cloud Bridge: resolve the browser-facing base for a project's preview
 * URL — the relay /d/<fingerprint> proxy for relay devices, null for
 * direct/LAN devices (callers keep the configured terminal URL).
 */
export async function previewBaseOverrideForProject(
  project: CanonicalProject,
): Promise<string | null> {
  if (!project.workspaceId) return null;
  const { browserBaseUrlForWorkspaceId } = await import("@/lib/projects/device-routing");
  return browserBaseUrlForWorkspaceId(project.workspaceId);
}

/**
 * Get a single canonical project by ID.
 * Checks studio_projects first, then falls back to legacy projects table.
 * Verifies ownership.
 */
export async function getProject(
  projectId: string,
  userId: string,
): Promise<CanonicalProject | null> {
  // Check canonical table first.
  // System projects (e.g., Global LiTT) are excluded from normal project APIs.
  // Use the dedicated /api/global-litt route for system project access.
  const { data: studioRow } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .maybeSingle();

  if (studioRow) {
    const recovered = await recoverIfStaleProvisioning(
      rowToCanonical(studioRow as StudioProjectRow),
      userId,
    );
    const reconciled = await reconcileStaleStartingStatus(recovered);
    return refreshStoredPreviewUrl(reconciled, await previewBaseOverrideForProject(reconciled));
  }

  // Fall back to legacy table
  const { data: legacyRow } = await supabaseAdmin
    .from(LEGACY_TABLE)
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .maybeSingle();

  if (legacyRow) {
    return legacyRowToCanonical(legacyRow as LegacyProjectRow);
  }

  return null;
}

/**
 * Age after which a "starting" runtime_status is presumed abandoned.
 *
 * The preview-start flow writes "starting" optimistically and the
 * terminal server reports "starting" while its health probe runs in the
 * background — the row only resolves to ready/failed when something
 * polls the preview status. A run that never polls (crashed loop,
 * closed tab, abandoned acceptance run) leaves the lie in place
 * forever. Past this age, reads reconcile the row against the terminal
 * server's live state instead of trusting the database.
 */
export const STALE_STARTING_AFTER_MS = 10 * 60 * 1000;

/**
 * Reconcile a stale "starting" project against the terminal server.
 *
 * Returns the project unchanged when it isn't stale-starting (fresh
 * "starting", any other status, no workspace). When stale, asks the
 * terminal server for the live preview state and persists the truth:
 * ready (with a fresh preview URL), failed/stopped (URL cleared), or —
 * if the terminal server is unreachable — leaves the row untouched so
 * the next read retries (updatedAt is not bumped on a failed check).
 */
export async function reconcileStaleStartingStatus(
  project: CanonicalProject,
): Promise<CanonicalProject> {
  if (
    project.runtimeStatus !== "starting" ||
    !project.workspaceId ||
    Number.isNaN(Date.parse(project.updatedAt)) ||
    Date.now() - Date.parse(project.updatedAt) <= STALE_STARTING_AFTER_MS
  ) {
    return project;
  }

  let live: PreviewStatusResponse | null;
  try {
    live = await getPreviewStatusInternal(project.workspaceId, project.userId);
  } catch {
    return project;
  }

  const previewBase = await previewBaseOverrideForProject(project);
  const updates = live
    ? live.status === "ready"
      ? {
          runtimeStatus: "ready" as const,
          previewUrl: buildPreviewProxyUrl(
            project.workspaceId,
            {
              userId: project.userId,
              projectId: project.id,
            },
            previewBase ?? undefined,
          ),
          runtimeError: null,
        }
      : live.status === "failed"
        ? {
            runtimeStatus: "failed" as const,
            previewUrl: null,
            runtimeError: live.error ?? "Preview failed on the terminal server",
          }
        : live.status === "stopped"
          ? {
              runtimeStatus: "stopped" as const,
              previewUrl: null,
              runtimeError: null,
            }
          : {
              // "starting" / "restarting" — the terminal server confirms a
              // start is genuinely still in flight. Rewriting refreshes
              // updatedAt so the next staleness window starts now.
              runtimeStatus: "starting" as const,
              previewUrl: null,
              runtimeError: null,
            }
    : {
        // The terminal server has no record of this workspace — nothing
        // is starting. This is "stopped", not an error.
        runtimeStatus: "stopped" as const,
        previewUrl: null,
        runtimeError: null,
      };

  return (
    (await updateProjectRuntime(project.id, project.userId, updates)) ?? project
  );
}

/**
 * In-memory mirror of the write recoverStaleProvisioning persists, so a
 * just-recovered row reads settled without a refetch.
 */
function settleRecoveredProvisioning(
  project: CanonicalProject,
): CanonicalProject {
  return {
    ...project,
    workspaceStatus: "failed",
    workspaceError: project.workspaceError
      ? `${project.workspaceError} | Provisioning timed out`
      : "Provisioning timed out",
    workspaceProvisioningToken: null,
  };
}

/**
 * Settle a provably dead provisioning row on read.
 *
 * The provisioning subsystem's own dead-lock window is 5 minutes
 * (recoverStaleProvisioning's default): a live lock owner heartbeats
 * updatedAt via touchProvisioningHeartbeat, so a "provisioning" row
 * older than that is dead — its owner crashed and will never settle it.
 * Recovery persists provisioning → failed ("Provisioning timed out").
 * Fresh rows are returned untouched and cost no query.
 */
async function recoverIfStaleProvisioning(
  project: CanonicalProject,
  userId: string,
): Promise<CanonicalProject> {
  if (
    project.workspaceStatus !== "provisioning" ||
    Number.isNaN(Date.parse(project.updatedAt)) ||
    Date.now() - Date.parse(project.updatedAt) <= 300_000
  ) {
    return project;
  }
  const recovered = await recoverStaleProvisioning(project.id, userId).catch(
    () => false,
  );
  return recovered ? settleRecoveredProvisioning(project) : project;
}

/**
 * Read-reconciliation for list reads, mirroring what getProject does for
 * a single project. Without it, a project whose provisioning died stayed
 * "provisioning" in the row forever — /projects derived an eternal
 * amber "Stalled" from it and the dashboard derived "Building" — because
 * recoverStaleProvisioning was only ever invoked from the prepare path,
 * i.e. only when someone retried. Reads now settle the row the same way
 * a retry would, so every surface sees the same settled truth.
 */
async function reconcileListedProjects(
  projects: CanonicalProject[],
  userId: string,
): Promise<CanonicalProject[]> {
  const out: CanonicalProject[] = [];
  for (const project of projects) {
    const recovered = await recoverIfStaleProvisioning(project, userId);
    out.push(await reconcileStaleStartingStatus(recovered));
  }
  return out;
}

/**
 * Explicit column lists for listProjects. These mirror exactly the fields
 * consumed by rowToCanonical / legacyRowToCanonical — no more, no less.
 * An explicit list (instead of select("*")) keeps future wide columns
 * (settings blobs, snapshots, etc.) from silently inflating every
 * project-switcher load. If a converter starts reading a new column,
 * add it here.
 *
 * NOTE: these must stay string *literal* types (not string[]) — the
 * Supabase client infers the row shape from the literal, and a widened
 * string breaks type inference (GenericStringError).
 */
const STUDIO_LIST_COLUMNS =
  "id, user_id, name, slug, source_type, access_mode, template_id, github_installation_id, github_repository_id, github_owner, github_repo, github_full_name, github_default_branch, github_branch, latest_commit_sha, workspace_id, workspace_branch, workspace_status, workspace_root, workspace_error, workspace_prepared_at, runtime_status, preview_url, runtime_error, framework, package_manager, root_directory, development_command, build_command, test_command, install_command, workspace_type, created_at, updated_at";

// legacyRowToCanonical only reads these columns; the rest of the legacy
// row (vercel_project_id, status, connection_*, repository_html_url,
// repository_private, selected_branch) is never used by listProjects
// callers, so it stays in the database.
const LEGACY_LIST_COLUMNS =
  "id, user_id, repository_full_name, repository, github_installation_id, repository_id, owner, default_branch, working_branch, workspace_id, created_at, updated_at";

/**
 * List all projects for a user.
 * Returns canonical projects from studio_projects plus any legacy-only
 * projects that don't have a studio_projects counterpart.
 */
export async function listProjects(userId: string): Promise<ProjectListResult> {
  // Fetch from both tables in parallel.
  // Exclude system projects (e.g. Global LiTT) from normal lists.
  const [studioResult, legacyResult] = await Promise.all([
    supabaseAdmin
      .from(TABLE)
      .select(STUDIO_LIST_COLUMNS)
      .eq("user_id", userId)
      .eq("is_system", false)
      .order("updated_at", { ascending: false }),
    supabaseAdmin
      .from(LEGACY_TABLE)
      .select(LEGACY_LIST_COLUMNS)
      .eq("user_id", userId)
      .order("updated_at", { ascending: false }),
  ]);

  if (studioResult.error) {
    throw new Error(`Failed to list studio projects: ${studioResult.error.message}`);
  }
  if (legacyResult.error) {
    throw new Error(`Failed to list legacy projects: ${legacyResult.error.message}`);
  }
  const studioProjects = (studioResult.data ?? []) as StudioProjectRow[];
  const legacyProjects = (legacyResult.data ?? []) as LegacyProjectRow[];

  // Build a set of GitHub repo IDs that exist in studio_projects
  // so we can identify legacy-only projects
  const studioGithubRepoIds = new Set(
    studioProjects
      .filter((p) => p.github_repository_id !== null)
      .map((p) => p.github_repository_id),
  );

  const reconciledList = await reconcileListedProjects(
    studioProjects.map(rowToCanonical),
    userId,
  );
  const canonical = await Promise.all(
    reconciledList.map(async (p) =>
      refreshStoredPreviewUrl(p, await previewBaseOverrideForProject(p)),
    ),
  );
  const legacyOnly = legacyProjects
    .filter((p) => !studioGithubRepoIds.has(p.repository_id))
    .map(legacyRowToCanonical);

  return { projects: canonical, legacyOnly };
}

/**
 * Create a LOCAL project bound to a user-owned folder on a paired
 * device. The path must already be canonicalized and authorized by
 * resolveAuthorizedLocalPath(); this function only persists it.
 * The workspace is bound in place by the terminal server at
 * provisioning time — the folder is never copied or relocated, and
 * its own Git repository (if any) is preserved untouched.
 */
export async function createLocalProject(
  input: CreateLocalProjectInput,
): Promise<CanonicalProject> {
  const name = normalizeProjectName(input.name);
  const slug = `${slugify(name) || "project"}-local`;

  const idempotencyKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim()
      : null;
  if (idempotencyKey) {
    const { data: existing, error: keyError } = await supabaseAdmin
      .from(TABLE)
      .select("*")
      .eq("user_id", input.userId)
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();
    if (keyError) {
      throw new Error(`Failed to check create idempotency: ${keyError.message}`);
    }
    if (existing) {
      return rowToCanonical(existing as StudioProjectRow);
    }
  }

  const writeGranted = input.writeGranted === true;
  const execGranted = input.execGranted === true;
  const aiConsented = input.aiConsented === true;
  const insert: Record<string, unknown> = {
    user_id: input.userId,
    name,
    slug,
    source_type: "local",
    access_mode: input.accessMode ?? "private",
    is_system: false,
    template_id: null,
    github_installation_id: null,
    github_repository_id: null,
    github_owner: null,
    github_repo: null,
    github_full_name: null,
    github_default_branch: null,
    github_branch: null,
    framework: null,
    package_manager: null,
    root_directory: ".",
    development_command: null,
    build_command: null,
    test_command: null,
    install_command: null,
    workspace_status: "not_prepared",
    runtime_status: "stopped",
    local_path: input.localPath,
    local_device_id: input.localDeviceId,
    local_write_granted: writeGranted,
    local_write_granted_at: writeGranted ? new Date().toISOString() : null,
    local_exec_granted: execGranted,
    local_exec_granted_at: execGranted ? new Date().toISOString() : null,
    local_ai_consented: aiConsented,
    local_ai_consented_at: aiConsented ? new Date().toISOString() : null,
  };
  if (idempotencyKey) {
    insert.idempotency_key = idempotencyKey;
  }

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert(insert)
    .select()
    .single();

  if (error || !data) {
    if (idempotencyKey && (error as { code?: string } | null)?.code === "23505") {
      const { data: existing } = await supabaseAdmin
        .from(TABLE)
        .select("*")
        .eq("user_id", input.userId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (existing) {
        return rowToCanonical(existing as StudioProjectRow);
      }
    }
    throw new Error(`Failed to create local project: ${error?.message ?? "unknown error"}`);
  }

  return rowToCanonical(data as StudioProjectRow);
}

/**
 * Toggle the explicit write/exec grant on a local project.
 * Only meaningful for source_type 'local'; returns the updated project.
 */
export async function setLocalProjectWriteGrant(
  projectId: string,
  userId: string,
  granted: boolean,
): Promise<CanonicalProject | null> {
  const project = await getProject(projectId, userId);
  if (!project || project.sourceType !== "local") return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      local_write_granted: granted,
      local_write_granted_at: granted ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update local write grant: ${error.message}`);
  }
  const updated = data ? rowToCanonical(data as StudioProjectRow) : null;

  // Mirror the grant onto the live terminal-server descriptor so the
  // write gate takes effect immediately. Best-effort: the DB row is
  // the source of truth and the next workspace prepare re-syncs it.
  if (updated?.workspaceId) {
    try {
      const { setLocalWorkspaceGrantsInternal } = await import(
        "@/lib/terminal-internal-client"
      );
      await setLocalWorkspaceGrantsInternal(updated.workspaceId, userId, {
        writeGranted: granted,
        execGranted: updated.localExecGranted === true,
      });
    } catch (syncErr) {
      console.warn(
        `[local-projects] write-grant sync to terminal failed for ${projectId}:`,
        syncErr instanceof Error ? syncErr.message : syncErr,
      );
    }
  }
  return updated;
}

/**
 * Toggle the explicit command-execution/preview grant on a local
 * project. Independent of the file-write grant: exec can mutate files
 * through the shell, so granting exec without write is permitted but
 * the UI must present exec as the broader permission. Only meaningful
 * for source_type 'local'.
 */
export async function setLocalProjectExecGrant(
  projectId: string,
  userId: string,
  granted: boolean,
): Promise<CanonicalProject | null> {
  const project = await getProject(projectId, userId);
  if (!project || project.sourceType !== "local") return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      local_exec_granted: granted,
      local_exec_granted_at: granted ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update local exec grant: ${error.message}`);
  }
  const updated = data ? rowToCanonical(data as StudioProjectRow) : null;

  if (updated?.workspaceId) {
    try {
      const { setLocalWorkspaceGrantsInternal } = await import(
        "@/lib/terminal-internal-client"
      );
      await setLocalWorkspaceGrantsInternal(updated.workspaceId, userId, {
        writeGranted: updated.localWriteGranted === true,
        execGranted: granted,
      });
    } catch (syncErr) {
      console.warn(
        `[local-projects] exec-grant sync to terminal failed for ${projectId}:`,
        syncErr instanceof Error ? syncErr.message : syncErr,
      );
    }
  }
  return updated;
}

/**
 * Toggle the explicit AI-provider consent on a local project. When
 * false, the workspace transport refuses file-content reads for this
 * project so no device-bound file content can reach a model provider.
 * Only meaningful for source_type 'local'.
 */
export async function setLocalProjectAiConsent(
  projectId: string,
  userId: string,
  consented: boolean,
): Promise<CanonicalProject | null> {
  const project = await getProject(projectId, userId);
  if (!project || project.sourceType !== "local") return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      local_ai_consented: consented,
      local_ai_consented_at: consented ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update local AI consent: ${error.message}`);
  }
  return data ? rowToCanonical(data as StudioProjectRow) : null;
}

/**
 * Update workspace fields on a canonical project.
 * Only operates on studio_projects — does not modify legacy table.
 */
export async function updateProjectWorkspace(
  projectId: string,
  userId: string,
  updates: {
    workspaceId?: string | null;
    workspaceStatus?: string;
    workspaceRoot?: string | null;
    /**
     * The workspace's real Git branch, as reported by the terminal
     * server after provisioning. Persisting it is what lets a managed
     * project render "Branch: main" instead of "—": managed projects
     * store NULL in github_branch because they have no GitHub branch.
     */
    workspaceBranch?: string | null;
    workspaceError?: string | null;
    workspacePreparedAt?: string;
    workspaceProvisioningToken?: string | null;
    /** Require this provisioning attempt to still own the row. */
    expectedProvisioningToken?: string;
  },
): Promise<CanonicalProject | null> {
  const update: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.workspaceId !== undefined) update.workspace_id = updates.workspaceId;
  if (updates.workspaceStatus !== undefined) update.workspace_status = updates.workspaceStatus;
  if (updates.workspaceRoot !== undefined) update.workspace_root = updates.workspaceRoot;
  if (updates.workspaceBranch !== undefined) update.workspace_branch = updates.workspaceBranch;
  if (updates.workspaceError !== undefined) update.workspace_error = updates.workspaceError;
  if (updates.workspacePreparedAt !== undefined)
    update.workspace_prepared_at = updates.workspacePreparedAt;
  if (updates.workspaceProvisioningToken !== undefined)
    update.workspace_provisioning_token = updates.workspaceProvisioningToken;

  let query = supabaseAdmin
    .from(TABLE)
    .update(update)
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false);
  if (updates.expectedProvisioningToken !== undefined) {
    query = query.eq("workspace_provisioning_token", updates.expectedProvisioningToken);
  }
  const { data, error } = await query.select().maybeSingle();

  if (data) {
    return rowToCanonical(data as StudioProjectRow);
  }

  // A real database error must NOT be collapsed into the "0 rows matched"
  // path below — callers otherwise report provisioning success while the
  // workspaceId was never persisted, leaving the row stuck mid-transition.
  if (error) {
    studioLog("updateProjectWorkspace:update_error", {
      projectId,
      userId,
      errorClass: error.message,
    });
    throw new Error(`[updateProjectWorkspace] workspace update failed: ${error.message}`);
  }

  // UPDATE matched 0 rows in studio_projects. If the project exists in the
  // legacy `projects` table, migrate it into studio_projects so workspace
  // fields can be persisted. Without this, workspace preparation succeeds on
  // the terminal server but the workspaceId is never saved — every subsequent
  // token request would see workspaceStatus="not_prepared" and return 409.
  const migrated = await migrateLegacyProjectToStudio(projectId, userId, update);
  if (migrated) return migrated;

  studioLog("updateProjectWorkspace:no_match", {
    projectId,
    userId,
    errorClass: "UPDATE matched no owned studio_projects row and no legacy project could be migrated",
  });
  return null;
}

/**
 * Migrate a legacy `projects` row into `studio_projects` so workspace fields
 * can be persisted. Called by updateProjectWorkspace when the UPDATE on
 * studio_projects matches 0 rows.
 *
 * This is a non-destructive migration — the legacy row is NOT deleted.
 * listProjects() already deduplicates by github_repository_id.
 */
async function migrateLegacyProjectToStudio(
  projectId: string,
  userId: string,
  workspaceUpdate: Record<string, unknown>,
): Promise<CanonicalProject | null> {
  // Fetch the legacy row
  const { data: legacyRow, error: legacyErr } = await supabaseAdmin
    .from(LEGACY_TABLE)
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .maybeSingle();

  if (legacyErr) {
    studioLog("updateProjectWorkspace:legacy_query_error", {
      projectId,
      userId,
      errorClass: legacyErr.message,
    });
    return null;
  }
  if (!legacyRow) return null;

  const legacy = legacyRow as LegacyProjectRow;

  // Insert into studio_projects with the same ID, carrying over GitHub fields
  // and applying the workspace update in the same operation.
  const insert: Record<string, unknown> = {
    id: legacy.id,
    user_id: legacy.user_id,
    name: legacy.repository_full_name || legacy.repository,
    slug: legacy.repository,
    source_type: "github",
    access_mode: legacy.repository_private ? "private" : "public",
    github_installation_id: legacy.github_installation_id,
    github_repository_id: legacy.repository_id,
    github_owner: legacy.owner,
    github_repo: legacy.repository,
    github_full_name: legacy.repository_full_name,
    github_default_branch: legacy.default_branch,
    github_branch: legacy.working_branch ?? legacy.selected_branch ?? legacy.default_branch,
    workspace_id: workspaceUpdate.workspace_id ?? legacy.workspace_id ?? null,
    workspace_status: workspaceUpdate.workspace_status ?? "not_prepared",
    workspace_root: workspaceUpdate.workspace_root ?? null,
    workspace_error: workspaceUpdate.workspace_error ?? null,
    workspace_prepared_at: workspaceUpdate.workspace_prepared_at ?? null,
    runtime_status: "stopped",
    created_at: legacy.created_at,
    updated_at: new Date().toISOString(),
  };

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from(TABLE)
    .insert(insert)
    .select()
    .maybeSingle();

  if (insertErr) {
    studioLog("updateProjectWorkspace:legacy_insert_error", {
      projectId,
      userId,
      errorClass: insertErr.message,
    });
    return null;
  }
  if (!inserted) {
    studioLog("updateProjectWorkspace:legacy_insert_no_data", {
      projectId,
      userId,
      errorClass: "Insert returned no data",
    });
    return null;
  }
  return rowToCanonical(inserted as StudioProjectRow);
}

/**
 * Ensure a project exists as a canonical row in studio_projects.
 *
 * If the project already exists in studio_projects, return it.
 * If it only exists in the legacy `projects` table, insert a new
 * studio_projects row with the same ID and GitHub metadata.
 *
 * This is an explicit, idempotent operation — NOT a hidden side effect
 * of updateProjectWorkspace. Call this before workspace provisioning
 * to guarantee the canonical row exists.
 *
 * The legacy row is never deleted. listProjects() deduplicates by
 * github_repository_id so both tables can coexist safely.
 *
 * Safe under concurrent calls: uses upsert with onConflict: id.
 */
export async function ensureCanonicalStudioProject(
  projectId: string,
  userId: string,
): Promise<CanonicalProject> {
  // 1. Check studio_projects first
  const { data: existing, error: existingErr } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .maybeSingle();

  if (existingErr) {
    studioLog("ensureCanonical:studio_projects_query_error", {
      projectId,
      userId,
      errorClass: existingErr.message,
    });
  }

  if (existing) {
    return rowToCanonical(existing as StudioProjectRow);
  }

  // 2. Read the legacy row if studio_projects doesn't have it
  const { data: legacyRow, error: legacyErr } = await supabaseAdmin
    .from(LEGACY_TABLE)
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .maybeSingle();

  if (legacyErr) {
    studioLog("ensureCanonical:legacy_query_error", {
      projectId,
      userId,
      errorClass: legacyErr.message,
    });
    throw new Error(`[ensureCanonical] legacy query failed: ${legacyErr.message}`);
  }

  if (!legacyRow) {
    // Project doesn't exist in the user's owned rows. Don't do a cross-user
    // lookup — that would leak another user's ID in error messages/logs.
    // Return a generic "not found" that doesn't distinguish "owned by someone
    // else" from "doesn't exist" (same as getProject's behavior).
    studioLog("ensureCanonical:not_found", {
      projectId,
      userId,
      errorClass: "Project not found in studio_projects or legacy projects table",
    });
    throw new Error('[ensureCanonical] project not found in studio_projects or legacy table');
  }

  const legacy = legacyRow as LegacyProjectRow;

  // 3. Insert into studio_projects with the same ID, preserving GitHub metadata.
  //    Use onConflict: id to handle the race where another concurrent call
  //    inserts the same row between our SELECT and INSERT.
  const insert: Record<string, unknown> = {
    id: legacy.id,
    user_id: legacy.user_id,
    name: legacy.repository_full_name || legacy.repository,
    slug: legacy.repository,
    source_type: "github",
    access_mode: legacy.repository_private ? "private" : "shared",
    template_id: null,
    github_installation_id: legacy.github_installation_id,
    github_repository_id: legacy.repository_id,
    github_owner: legacy.owner,
    github_repo: legacy.repository,
    github_full_name: legacy.repository_full_name,
    github_default_branch: legacy.default_branch,
    github_branch: legacy.working_branch ?? legacy.selected_branch ?? legacy.default_branch,
    latest_commit_sha: null,
    workspace_id: legacy.workspace_id ?? null,
    workspace_status: "not_prepared",
    workspace_root: null,
    workspace_error: null,
    workspace_prepared_at: null,
    runtime_status: "stopped",
    preview_url: null,
    runtime_error: null,
    framework: null,
    package_manager: null,
    root_directory: ".",
    development_command: null,
    build_command: null,
    test_command: null,
    install_command: null,
    created_at: legacy.created_at,
    updated_at: new Date().toISOString(),
  };

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from(TABLE)
    .upsert(insert, { onConflict: "id" })
    .select()
    .maybeSingle();

  if (insertErr) {
    studioLog("ensureCanonical:upsert_error", {
      projectId,
      userId,
      errorClass: insertErr.message,
    });
    throw new Error(`[ensureCanonical] upsert failed: ${insertErr.message}`);
  }

  if (!inserted) {
    studioLog("ensureCanonical:upsert_no_data", {
      projectId,
      userId,
      errorClass: "Upsert returned no data",
    });
    throw new Error('[ensureCanonical] upsert returned no data');
  }

  return rowToCanonical(inserted as StudioProjectRow);
}

/**
 * Atomically claim workspace provisioning for a project.
 *
 * Uses a conditional UPDATE to transition workspace_status from
 * "not_prepared" or "failed" to "provisioning". Only one request
 * can successfully make this transition — concurrent requests will
 * see 0 rows returned and know another request owns provisioning.
 *
 * This is a database-backed lock that works across separate server
 * instances (unlike an in-memory Map). The lock is released by
 * transitioning to "ready" or "failed" via updateProjectWorkspace.
 *
 * Returns the updated canonical project if this caller claimed the
 * lock, or null if another request already owns provisioning.
 */
export async function claimProvisioningLock(
  projectId: string,
  userId: string,
): Promise<CanonicalProject | null> {
  const provisioningToken = randomUUID();
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      workspace_status: "provisioning",
      workspace_error: null,
      workspace_provisioning_token: provisioningToken,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .in("workspace_status", ["not_prepared", "failed"])
    .select()
    .maybeSingle();

  // A database error is not "another request owns the lock" — collapsing it
  // into null makes every caller report PROVISIONING_IN_PROGRESS forever.
  if (error) {
    studioLog("claimProvisioningLock:update_error", {
      projectId,
      userId,
      errorClass: error.message,
    });
    throw new Error(`[claimProvisioningLock] failed to claim provisioning lock: ${error.message}`);
  }
  if (!data) return null;
  return rowToCanonical(data as StudioProjectRow);
}

/**
 * Recover stale provisioning locks.
 *
 * If a serverless function crashes after claiming the lock, the row stays
 * `provisioning` forever — no new claim can proceed because
 * `claimProvisioningLock` only matches `not_prepared`/`failed`.
 *
 * This function atomically transitions stale `provisioning` → `failed`
 * with `workspace_error = 'Provisioning timed out'`, allowing the next
 * caller to claim the lock.
 */
export async function recoverStaleProvisioning(
  projectId: string,
  userId: string,
  maxAgeMs: number = 300000, // 5 minutes
): Promise<boolean> {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();

  // Fetch the stale row first so we can preserve any existing error message.
  const { data: stale, error: fetchError } = await supabaseAdmin
    .from(TABLE)
    .select("workspace_error")
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .eq("workspace_status", "provisioning")
    .lt("updated_at", cutoff)
    .maybeSingle();

  if (fetchError) {
    studioLog("recoverStaleProvisioning:fetch_error", {
      projectId,
      userId,
      errorClass: fetchError.message,
    });
    return false;
  }
  if (!stale) return false;

  const previousError = stale.workspace_error;
  const newError = previousError
    ? `${previousError} | Provisioning timed out`
    : "Provisioning timed out";

  const { error: updateError } = await supabaseAdmin
    .from(TABLE)
    .update({
      workspace_status: "failed",
      workspace_error: newError,
      workspace_provisioning_token: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .eq("workspace_status", "provisioning")
    .lt("updated_at", cutoff);

  if (updateError) {
    studioLog("recoverStaleProvisioning:update_error", {
      projectId,
      userId,
      errorClass: updateError.message,
    });
    return false;
  }
  return true;
}

/**
 * Heartbeat for a held provisioning lock.
 *
 * The lock owner calls this on an interval while prepareWorkspaceInternal
 * is in flight. It only bumps updated_at while the row is still
 * "provisioning" — it cannot resurrect a lock that already settled or was
 * recovered, and it is what lets recoverStaleProvisioning use a short
 * dead-lock window without ever reclaiming an actively running job: a
 * live owner's row stays fresh, a dead one's freezes.
 */
export async function touchProvisioningHeartbeat(
  projectId: string,
  userId: string,
  provisioningToken: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ updated_at: new Date().toISOString() })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .eq("workspace_status", "provisioning")
    .eq("workspace_provisioning_token", provisioningToken)
    .select("id")
    .maybeSingle();

  if (error) {
    studioLog("touchProvisioningHeartbeat:update_error", {
      projectId,
      userId,
      errorClass: error.message,
    });
    return false;
  }
  return Boolean(data);
}

/**
 * Update runtime fields on a canonical project.
 */
export async function updateProjectRuntime(
  projectId: string,
  userId: string,
  updates: {
    runtimeStatus?: string;
    previewUrl?: string | null;
    runtimeError?: string | null;
  },
): Promise<CanonicalProject | null> {
  const update: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.runtimeStatus !== undefined) update.runtime_status = updates.runtimeStatus;
  if (updates.previewUrl !== undefined) update.preview_url = updates.previewUrl;
  if (updates.runtimeError !== undefined) update.runtime_error = updates.runtimeError;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update(update)
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .select()
    .maybeSingle();

  if (error) {
    studioLog("updateProjectRuntime:update_error", {
      projectId,
      userId,
      errorClass: error.message,
    });
    return null;
  }
  if (!data) return null;
  return rowToCanonical(data as StudioProjectRow);
}

/**
 * Delete a canonical project. Only deletes from studio_projects.
 * Does NOT delete from the legacy projects table.
 * Returns false if the project doesn't exist or doesn't belong to the user.
 *
 * The delete is ownership-scoped: the WHERE clause requires both the
 * project ID and the authenticated user ID to match. If no owned row is
 * deleted, returns false — callers should respond with a generic 404 so
 * a foreign user cannot determine whether the project exists.
 */
export async function deleteProject(
  projectId: string,
  userId: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .delete()
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .select("id")
    .maybeSingle();

  if (error) return false;
  return data !== null;
}

/** Rename an owned canonical project without changing its workspace binding. */
export async function renameProject(
  projectId: string,
  userId: string,
  name: string,
): Promise<CanonicalProject | null> {
  const normalizedName = normalizeProjectName(name);
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ name: normalizedName, slug: slugify(normalizedName), updated_at: new Date().toISOString() })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .select()
    .maybeSingle();
  if (error || !data) return null;
  return rowToCanonical(data as StudioProjectRow);
}

/**
 * Verify that a user owns a project and that the project has a ready workspace.
 * Throws with a specific code if verification fails.
 */
export async function verifyProjectWorkspace(
  projectId: string,
  userId: string,
): Promise<{ project: CanonicalProject; workspaceId: string; workspaceRoot: string }> {
  const project = await getProject(projectId, userId);
  if (!project) {
    throw new ProjectVerificationError("Project not found", "PROJECT_NOT_FOUND");
  }
  if (project.userId !== userId) {
    throw new ProjectVerificationError("Forbidden", "FORBIDDEN");
  }
  if (!project.workspaceId) {
    throw new ProjectVerificationError(
      "Workspace not provisioned",
      "WORKSPACE_NOT_PROVISIONED",
    );
  }
  if (project.workspaceStatus !== "ready") {
    throw new ProjectVerificationError(
      `Workspace not ready (current: ${project.workspaceStatus})`,
      "WORKSPACE_NOT_READY",
    );
  }
  if (!project.workspaceRoot) {
    throw new ProjectVerificationError(
      "Workspace root missing",
      "WORKSPACE_ROOT_MISSING",
    );
  }
  // Device-revocation check: a local project is only usable while its
  // paired device row is owned by this user and not revoked. This runs
  // on every verification (transport creation, project tools, AI
  // paths), so revocation takes effect on the next operation rather
  // than only at registration time.
  if (project.sourceType === "local" && project.localDeviceId) {
    const { getActivePairedDevice } = await import("./local-devices");
    const device = await getActivePairedDevice(userId, project.localDeviceId);
    if (!device) {
      throw new ProjectVerificationError(
        "The device paired to this local project has been revoked",
        "DEVICE_REVOKED",
      );
    }
  }
  return {
    project,
    workspaceId: project.workspaceId,
    workspaceRoot: project.workspaceRoot,
  };
}

export class ProjectVerificationError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = "ProjectVerificationError";
  }
}

/**
 * Update the workspace_type on a canonical project. This persists the
 * LiTT Creation Workspace project type (website, html, game2d, game3d,
 * app, component) server-side so it survives logout/login and is shared
 * across devices.
 *
 * This is SEPARATE from the `framework` column, which remains for actual
 * runtime technology values (static, nextjs, vite, expo). The preview
 * manager and terminal runtime depend on `framework` having correct
 * technology values.
 *
 * Only operates on studio_projects — does not modify legacy table.
 */
export async function updateProjectWorkspaceType(
  projectId: string,
  userId: string,
  workspaceType: string,
): Promise<CanonicalProject | null> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      workspace_type: workspaceType,
      updated_at: new Date().toISOString(),
    })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update workspace type: ${error.message}`);
  }

  return data ? rowToCanonical(data as StudioProjectRow) : null;
}
