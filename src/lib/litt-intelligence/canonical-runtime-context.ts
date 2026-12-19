/**
 * Canonical Runtime Context — the single authoritative source of runtime
 * state for all workspace-aware chat requests.
 *
 * This module merges:
 *   1. Server-side project runtime (from verifyProjectWorkspace + DB)
 *   2. Client-side runtime hints (terminal PTY status, voice, camera)
 *   3. Terminal server health check
 *
 * The LLM must NEVER guess connection state. It reads this context.
 *
 * Key principle: the client-side terminal store is the source of truth
 * for PTY session status. The server can verify the terminal server is
 * alive but cannot know if a specific client has an active PTY session.
 * We trust the client's terminal status hint when it says "connected"
 * and verify the server is alive as a secondary check.
 */

import "server-only";

import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { isHostExecutionPermitted } from "@/lib/host-execution-guard";
import { isSandboxExecutionAvailable } from "@/lib/terminal-internal-client";
import { getStudioContext } from "@/lib/capabilities/studio-context";
import { capabilityNotice, type WorkspaceShape } from "@/lib/studio/workspace-capability";
import type { DeploymentStatus } from "@/lib/deployments/user-deployment";
import type { StudioContext } from "@/lib/capabilities/studio-context";

// ─── Types ────────────────────────────────────────────────────────

export interface CanonicalRuntimeContext {
  projectId: string | null;
  projectName: string | null;
  /** Project runtime metadata; used for explicit static-site instructions. */
  framework?: string | null;
  workspaceId: string | null;
  workspaceReady: boolean;
  workspaceRoot: string | null;
  /** Server-side workspace execution is available (verifyProjectWorkspace passed). */
  workspaceExecutionAvailable: boolean;
  /**
   * Why execution is unavailable when a by-design gate — not a missing
   * workspace — is the cause. "host-execution-unavailable": the project
   * is GitHub-backed and the hosted service cannot open repo workspaces
   * until a verified sandbox exists (the repo gate /api/project-runtime
   * computes from the same facts). Null when no gate applies.
   * Optional for the same reason as workspaceFileOpsFailing above:
   * partial context literals in tests and fallbacks omit it.
   */
  executionGate?: "host-execution-unavailable" | null;
  terminalConnected: boolean;
  terminalStatus: "connected" | "disconnected" | "connecting" | "error" | "unavailable";
  terminalServerAlive: boolean;
  githubConnected: boolean;
  repository: string | null;
  branch: string | null;
  writePermission: boolean;
  /**
   * True when the /ws-files reachability probe failed at transport
   * creation: the DB row said the workspace is ready, but file operations
   * will time out. The context block must say so instead of claiming
   * "Write permission: allowed".
   */
  workspaceFileOpsFailing?: boolean;
  previewStatus: "ready" | "unavailable" | "unknown";
  availableTools: string[];
  executionMode: "plan" | "act" | "auto";
  model: string | null;
  provider: string | null;
  sourceType: "github" | "blank" | "template" | "upload" | null;
  /** Workspace capability shape — drives not-applicable classification. */
  workspaceShape?: WorkspaceShape | null;
  /**
   * Deployment state — INDEPENDENT of previewStatus. A ready preview is a dev
   * process answering behind auth; a ready deployment is a public URL anyone
   * can open. Neither implies the other.
   */
  deploymentStatus: DeploymentStatus;
  /** The verified public URL, set only when deploymentStatus is "ready". */
  deploymentUrl: string | null;
}

export interface ClientRuntimeHint {
  terminalStatus?: string;
  terminalSessionId?: string | null;
  terminalCwd?: string | null;
  workspaceStatus?: string;
  voiceTransportConnected?: boolean;
  cameraActive?: boolean;
}

// ─── Builder ──────────────────────────────────────────────────────

/**
 * Build the canonical runtime context for a chat request.
 *
 * This is the ONE function that all workspace-aware chat routes should
 * call to get authoritative runtime state. It merges server-side
 * verification with client-side hints.
 *
 * @param userId - Authenticated user ID
 * @param projectId - Active project ID (may be null for non-project chat)
 * @param clientHint - Optional client-side runtime state
 * @param options - Optional studio context (to avoid duplicate fetches)
 */
export async function buildCanonicalRuntimeContext(
  userId: string,
  projectId: string | null,
  clientHint?: ClientRuntimeHint,
  options?: {
    studioContext?: StudioContext;
    executionMode?: "plan" | "act" | "auto";
    model?: string;
    provider?: string;
  },
): Promise<CanonicalRuntimeContext> {
  // Start with defaults — never guess "ready"
  const ctx: CanonicalRuntimeContext = {
    projectId: null,
    projectName: null,
    framework: null,
    workspaceId: null,
    workspaceReady: false,
    workspaceExecutionAvailable: false,
    executionGate: null,
    workspaceRoot: null,
    terminalConnected: false,
    terminalStatus: "disconnected",
    terminalServerAlive: false,
    githubConnected: false,
    repository: null,
    branch: null,
    writePermission: false,
    previewStatus: "unknown",
    availableTools: [],
    executionMode: options?.executionMode ?? "act",
    model: options?.model ?? null,
    provider: options?.provider ?? null,
    sourceType: null,
    workspaceShape: null,
    deploymentStatus: "not_started",
    deploymentUrl: null,
  };

  if (!projectId || !userId) {
    return ctx;
  }

  ctx.projectId = projectId;

  // Get studio context (may be passed in to avoid duplicate fetch).
  // Pass projectId so getStudioContext resolves the canonical project
  // (studio_projects first, then legacy) instead of only querying the
  // legacy projects table. This fixes the divergence where LiTT said
  // "repository not connected" for projects the Studio UI showed as
  // connected.
  const studioCtx = options?.studioContext ?? await getStudioContext(userId, projectId);

  ctx.githubConnected = studioCtx.repositoryConnected;
  ctx.repository = studioCtx.repositoryName ?? null;
  ctx.availableTools = studioCtx.availableTools;

  // Try to verify workspace (server-side authoritative)
  try {
    const verified = await verifyProjectWorkspace(projectId, userId);
    ctx.workspaceId = verified.workspaceId;
    ctx.workspaceRoot = verified.workspaceRoot;
    ctx.workspaceReady = true;
    // A verified static workspace supports file tools. Shell execution is
    // restricted separately by tool health and the terminal-server Gate 1.
    ctx.workspaceExecutionAvailable = true;
    // Repo gate (build honesty, Larry 2026-12-19): a GitHub-backed
    // project whose stored workspace status reads "ready" still cannot
    // EXECUTE on the hosted service — opening the repo as a live
    // workspace is fail-closed until a verified sandbox exists (the
    // same first-principles gate /api/project-runtime computes).
    // Trusting the DB row alone flipped execution on here, so a build
    // ask in the home project started a run whose steps failed one by
    // one with "Host execution is disabled". Reads are NOT gated:
    // workspaceReady and writePermission keep the verified values —
    // only execution is refused, up front, by the messages route.
    if (
      verified.project.githubFullName &&
      !isHostExecutionPermitted() &&
      !(await isSandboxExecutionAvailable(userId))
    ) {
      ctx.workspaceExecutionAvailable = false;
      ctx.executionGate = "host-execution-unavailable";
    }
    ctx.projectName = verified.project.name;
    ctx.framework = verified.project.framework ?? null;
    ctx.branch = verified.project.githubBranch ?? verified.project.githubDefaultBranch ?? null;
    ctx.sourceType = verified.project.sourceType ?? null;
    ctx.repository = verified.project.githubFullName ?? null;
    ctx.githubConnected = !!verified.project.githubFullName;
    ctx.writePermission = true;
    // Preview readiness is a SEPARATE fact from workspace readiness. It was
    // previously set to "ready" here, so a verified workspace silently
    // implied a running preview. Preview state comes from the project's
    // runtime status, and stays "unknown" when nothing has reported it.
    ctx.previewStatus = verified.project.runtimeStatus === "ready" && verified.project.previewUrl
      ? "ready"
      : verified.project.runtimeStatus === "failed" || verified.project.runtimeError
        ? "unavailable"
        : "unknown";
    // Record workspace shape so repo-only checks can be classified N/A.
    ctx.workspaceShape = {
      framework: verified.project.framework,
      packageManager: verified.project.packageManager,
      githubFullName: verified.project.githubFullName,
      sourceType: verified.project.sourceType ?? null,
    };
  } catch {
    // Workspace not ready — check client hint for terminal-based write surface
    ctx.workspaceReady = false;
  }

  // Deployment state — read independently of preview. Any failure here
  // leaves it at "not_started": the context never guesses that something was
  // published.
  try {
    const { findLatestDeploymentForProject } = await import("@/lib/deployments/deployment-store");
    const latest = await findLatestDeploymentForProject(projectId, userId);
    if (latest) {
      ctx.deploymentStatus = latest.status;
      // A URL is reported only for a ready, verified deployment.
      ctx.deploymentUrl = latest.status === "ready" && latest.urlVerified ? latest.publicUrl : null;
    }
  } catch {
    // Storage unavailable (or the table not yet migrated) — stay at
    // "not_started" rather than implying a deployment exists.
  }

  // Terminal status: trust client hint (it knows PTY state)
  // The client-side terminal store is the source of truth for PTY sessions
  if (clientHint?.terminalStatus === "connected" && clientHint.terminalCwd) {
    ctx.terminalConnected = true;
    ctx.terminalStatus = "connected";
    // Terminal provides a write surface even without workspace provisioning
    if (!ctx.writePermission) {
      ctx.writePermission = true;
    }
  } else if (clientHint?.terminalStatus === "connecting") {
    ctx.terminalStatus = "connecting";
    ctx.terminalConnected = false;
  } else if (clientHint?.terminalStatus === "error" || clientHint?.terminalStatus === "auth_failed" || clientHint?.terminalStatus === "pty_failed") {
    ctx.terminalStatus = "error";
    ctx.terminalConnected = false;
  } else {
    ctx.terminalStatus = "disconnected";
    ctx.terminalConnected = false;
  }

  // Terminal server alive check (from studio context)
  ctx.terminalServerAlive = studioCtx.terminalConnected;

  // If terminal server is alive but client says disconnected,
  // the terminal is available but no PTY session is open.
  // This is NOT "terminal not connected" — it's "terminal available, no active session"
  if (ctx.terminalServerAlive && !ctx.terminalConnected && ctx.terminalStatus === "disconnected") {
    // The terminal server is alive — a session can be opened
    // Don't claim "disconnected" as if the terminal is broken
    ctx.terminalStatus = "disconnected"; // truthful: no active PTY session
  }

  return ctx;
}

// ─── LLM Context Block ────────────────────────────────────────────

/**
 * Build a plain-English context block for the LLM system prompt.
 * The LLM must read this block and never guess connection state.
 */
export function buildRuntimeContextBlock(ctx: CanonicalRuntimeContext): string {
  const lines: string[] = [
    "RUNTIME CONTEXT (server-authoritative — do not guess):",
    `- Project: ${ctx.projectName ?? "none"}`,
    `- Project ID: ${ctx.projectId ?? "none"}`,
    `- Workspace: ${ctx.workspaceReady ? "ready" : "not ready"}`,
    `- Workspace execution: ${ctx.workspaceExecutionAvailable ? (ctx.framework === "static" ? "file tools available; shell commands disabled" : "available — LiTT can read, write, and execute commands in the workspace") : "not available"}`,
    `- Visible terminal UI: ${ctx.terminalStatus}${ctx.terminalServerAlive ? " (server alive)" : ""}`,
    `- Repository: ${ctx.githubConnected ? ctx.repository ?? "connected" : "not connected"}`,
    `- Branch: ${ctx.branch ?? "none"}`,
    `- Write permission: ${ctx.writePermission ? "allowed" : "not allowed"}`,
    ...(ctx.workspaceFileOpsFailing
      ? [
          "- Workspace file operations: FAILING — the file transport is not reachable; reads and writes will time out. " +
            "Do not claim a write succeeded unless a tool result confirms it.",
        ]
      : []),
    `- Preview: ${ctx.previewStatus}`,
    `- Deployment: ${ctx.deploymentStatus}`,
    `- Live URL: ${ctx.deploymentUrl ?? "none"}`,
    `- Available tools: ${ctx.availableTools.length > 0 ? ctx.availableTools.join(", ") : "none"}`,
    `- Execution mode: ${ctx.executionMode}`,
    "- Live data: state the current time, weather, news or prices ONLY from a tool result in this conversation. Web-search snippets are page text as published — never present a snippet, or a value from memory, as the current time or as a live reading.",
  ];

  if (ctx.projectId) {
    lines.push("");
    lines.push(`IMPORTANT: When calling project tools (inspect_project_files, read_file, edit_file, etc.), pass project_id="${ctx.projectId}". Do NOT use the repository name as project_id.`);
    lines.push("PATH CONTRACT: file paths are always workspace-relative. Use '.' for the workspace root; never pass an absolute path, drive letter, or '..' parent segment.");
    lines.push("PATCH RECOVERY: before apply_patch, read the target file. If a patch is rejected because its search text does not match, use the returned current file content to regenerate it or use files.write with complete literal content. Never repeat the same rejected patch blindly.");
    lines.push("EDITING AN EXISTING FILE: read the target file first, then make the change with apply_patch — a small search/replace covering just the requested change. Never rewrite a whole file with files.write for a small change (a heading, a price, a line of text): the patch IS the edit. files.write is for new files or an explicit full rewrite the user asked for.");
    if (ctx.framework === "static") {
      lines.push("STATIC SITE CONTRACT: for a static or empty-static website, the runnable and deployable entry file must be workspace-root index.html. Use path=\"index.html\"; do not put the entry file under public/.");
      lines.push(
        "STYLING CONTRACT (Tailwind browser CDN): when a static page uses the Tailwind CSS browser build, the <head> MUST follow this exact pattern: " +
        '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>, fonts via <link> tags (preconnect + stylesheet), ' +
        "and custom CSS in <style type=\"text/tailwindcss\"> (use @theme for design tokens). " +
        "@theme takes CSS custom properties, NEVER a v3 config object: write @theme { --color-primary: #a8ff2f; --font-sans: \"Inter\", sans-serif; } " +
        "— keys like colors:, extend:, fontFamily: or quoted literal values ('#hex', ['a','b']) inside @theme throw CssSyntaxError and compile ZERO utilities. " +
        "NEVER put an @import line inside <style type=\"text/tailwindcss\"> unless the block also contains @import \"tailwindcss\"; as its first line — " +
        "the Tailwind v4 browser build silently compiles ZERO utilities when it sees any @import without tailwindcss, leaving the page completely unstyled with no error. " +
        "Load Google Fonts with <link>, never with @import. " +
        "LAYOUT RULE: a fixed/sticky header (fixed top-0) MUST be paired with matching top padding on the following content " +
        "(e.g. pt-16/pt-20 on the first section or main) — never let fixed navigation overlap the hero or headings. " +
        "RESPONSIVE LAYOUT RULE (ACC-08): page content lives in a full-width shell; sections centre their content in a " +
        "WIDE container (w-full max-w-6xl or max-w-7xl, mx-auto, px-4 or px-6) — the container caps at desktop content " +
        "width, never at phone width. No top-level wrapper may cap the page below about 64rem, and no layout container " +
        "may use a fixed pixel width. Card and item grids must expand with the screen: 1 column on phones, 2 to 4 " +
        "columns at md/lg (e.g. grid md:grid-cols-2 lg:grid-cols-3). Lay cards out with normal flow or grid — never " +
        "absolute positioning or negative margins that can pull cards over each other — and give the hero padding " +
        "and min-height, never a fixed height that truncates its heading. " +
        "DESIGN QUALITY (LiTT Black Label): default to a premium dark aesthetic — near-black background, ONE accent color, " +
        "generous whitespace, restrained borders (white/5-white/10), soft glass surfaces, consistent spacing rhythm, " +
        "responsive stacking below md. Avoid template-looking centered walls of text; use real headings, hierarchy, and section padding. " +
        "READABILITY RULE: pair every text color with the background this same document actually declares behind it — " +
        "light text is allowed ONLY where the element itself, a section ancestor, or body declares a dark background in the same CSS; " +
        "if that dark background is not declared, the text must be dark. Describing a dark theme in your reply does not make it so: " +
        "a page whose words cannot be read on its own declared colors is a failed build. " +
        "ACCENT RULE (ACC-07): every text color must meet WCAG AA against its declared background — at least 4.5:1 for " +
        "normal text, 3:1 for large text (24px+, or 18.66px+ bold). A bright theme primary/accent (a lime, yellow, or neon) " +
        "almost never meets that bar on a light background: never use the primary/accent for small text — prices, captions, " +
        "links, labels, body copy — on a background it fails against. Accents are for large headings, buttons with their own " +
        "passing pairing, borders, and decoration; small text gets a color that passes on the background behind it. " +
        "PLAIN-CSS FLOOR (ACC-03): the page's core presentation must not depend on the runtime compiler — " +
        "ALWAYS also declare the body's background and text colors as plain CSS in a regular <style> block " +
        "(e.g. <style>body { background-color: #03050a; color: #f5f5f4; }</style>), so the page renders its theme " +
        "even where the compiled output is unavailable or differs, and so its readability can be verified from the document itself. " +
        "V4 VARIABLE RULE: Tailwind v4 dropped the v3 variable shorthand — bg-[--color-x] compiles to a declaration browsers " +
        "drop as invalid, silently removing the background while text colors still apply (white text on no background = invisible). " +
        "Reference theme variables as bg-(--color-x) or bg-[var(--color-x)], never bg-[--color-x].",
      );
    }
  }

  if (ctx.model) {
    lines.push(`- Model: ${ctx.model}`);
  }
  if (ctx.provider) {
    lines.push(`- Provider: ${ctx.provider}`);
  }

  lines.push("");
  lines.push("RULE: Never claim a capability is ready, connected, or running if the runtime context above says otherwise.");
  if (ctx.deploymentStatus !== "ready") {
    lines.push(
      "IMPORTANT: A preview is NOT a deployment. Nothing has been deployed and there is no live URL. "
      + "The preview runs behind this app's login; only a deployment produces a public address. "
      + "To publish, call project.deploy and report the URL it returns — never present a preview link as a live site.",
    );
  } else {
    lines.push(`The project is deployed and its verified public URL is ${ctx.deploymentUrl ?? "unknown"}.`);
  }
  lines.push("RULE: These states are INDEPENDENT. A ready preview does not mean the terminal is connected, the repository is healthy, the build succeeded, or anything was deployed. Report each state on its own evidence.");
  lines.push("RULE: Never report work as complete without evidence. A build is complete only after a mutating tool call returned a successful result; a deployment is complete only after it succeeded and its live URL was verified. Acknowledging a request is not completing it.");

  // Static / repo-less workspaces: absent tooling is the workspace type, not
  // a defect. Without this the model reports "tsc is broken", "ESLint config
  // missing", "git is not installed" and proposes installs for a workspace
  // that intentionally has none.
  const notice = ctx.workspaceShape ? capabilityNotice(ctx.workspaceShape) : null;
  if (notice) {
    lines.push(notice);
  } else if (!ctx.githubConnected) {
    lines.push("WORKSPACE TYPE: no repository is connected, so git tooling (status, diff, log, commit, push, pull requests) is NOT APPLICABLE — not broken. Do not report it as a failure and do not propose installing Git.");
  }

  if (ctx.workspaceExecutionAvailable && !ctx.terminalConnected) {
    lines.push(ctx.framework === "static"
      ? "The visible terminal UI is disconnected. File tools are available for this static workspace; shell commands are disabled. Use files.write to create index.html."
      : "IMPORTANT: Workspace execution is available even though the visible terminal UI is disconnected. You CAN read files, write files, and run commands. Do NOT say 'terminal is not connected' — say 'I can execute workspace operations' instead.");
  } else if (!ctx.workspaceExecutionAvailable && ctx.terminalConnected) {
    lines.push("IMPORTANT: The visible terminal UI is connected but server-side workspace execution is not verified. You can see terminal output but cannot execute tools safely.");
  } else if (ctx.workspaceExecutionAvailable && ctx.terminalConnected) {
    lines.push("Both workspace execution and visible terminal are available.");
  } else {
    lines.push("No workspace execution or terminal connection is available. You can only chat.");
  }

  if (ctx.executionMode === "act") {
    lines.push(
      "APPROVAL: You are in ACT mode. Mutations (file writes, commands) require explicit user approval — " +
      "the approval gate pauses the run and shows the user an Approve/Reject card automatically when you emit a mutating tool call. " +
      "When the user explicitly asks you to build, create, write, or apply a change, EMIT THE TOOL CALL NOW. " +
      "Do NOT describe the plan and ask for approval in prose — a prose ask creates no card and stalls the run with nothing executed.",
    );
  } else if (ctx.executionMode === "auto") {
    lines.push("APPROVAL: You are in AUTO mode. Safe workspace operations (file reads, writes, patches, git commit, builds) are auto-approved. Sensitive actions (force push, delete, rebase) still require approval.");
  } else {
    lines.push("APPROVAL: You are in PLAN mode. No mutations allowed — read-only inspection only.");
  }

  return lines.join("\n");
}
