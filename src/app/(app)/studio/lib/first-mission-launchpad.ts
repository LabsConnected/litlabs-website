import type { ProjectRuntimeState } from "@/lib/projects/runtime-state";
import type { ProviderHealth } from "../stores/useStudioModelStore";

export const FIRST_INSPECTION_PROMPT = [
  "Perform a read-only inspection of this project.",
  "Do not edit or change files, install dependencies, deploy, or run commands with side effects.",
  "Identify the project structure, detected stack, available scripts, and current workspace or git state using read-only tools only.",
  "Summarize what you verified and cite the file or tool evidence for each finding.",
].join(" ");

export type FirstMissionLaunchpadKey =
  | "checking"
  | "blocked"
  | "no_project"
  | "workspace_missing"
  | "workspace_preparing"
  | "workspace_failed"
  | "provider_unavailable"
  | "terminal_unreachable"
  | "verified"
  | "inspection_running"
  | "inspection_failed"
  | "inspection_cancelled"
  | "inspection_incomplete"
  | "inspection_proven";

export type FirstMissionActionId =
  | "start_website"
  | "start_app"
  | "open_templates"
  | "open_existing"
  | "start_blank_project"
  | "prepare_workspace"
  | "retry_workspace"
  | "configure_provider"
  | "connect_terminal"
  | "prepare_inspection"
  // New-project hero (approved-redesign piece 5, 2026-12-27): these
  // three open the REAL, already-wired Create-destination tools (the
  // same ones the mobile tools sheet and chat-intent handoffs already
  // use) rather than the generic project-name dialog start_website/
  // start_app open.
  | "start_video"
  | "start_audio"
  | "start_image";

export interface FirstMissionPrimaryAction {
  id: FirstMissionActionId;
  label: string;
  disabled: boolean;
  disabledReason?: string;
}

export interface FirstMissionFact {
  label: "Project" | "Workspace" | "AI provider" | "Terminal" | "Deployment";
  status: "verified" | "pending" | "unavailable" | "not_started";
  detail: string;
}

export interface FirstMissionLaunchpadState {
  key: FirstMissionLaunchpadKey;
  eyebrow: string;
  title: string;
  description: string;
  facts: FirstMissionFact[];
  primaryAction: FirstMissionPrimaryAction | null;
  mutationActionsAllowed: boolean;
  inspectionEvidence: FirstMissionToolResult[];
  /**
   * Active project id (null when there is no project yet). Lets the empty
   * state persist the business profile straight to the project; without one
   * the describe box stashes a pending intake instead.
   */
  projectId: string | null;
}

export interface FirstMissionToolResult {
  toolId: string;
  success?: boolean;
  summary?: string;
}

export interface FirstMissionInspectionState {
  status: "running" | "completed" | "failed" | "cancelled";
  toolResults: FirstMissionToolResult[];
  persistedAssistantResponse: boolean;
}

export interface FirstMissionLaunchpadInput {
  runtime: ProjectRuntimeState;
  runtimeLoading: boolean;
  runtimeError?: string | null;
  providerHealth?: ProviderHealth;
  inspection?: FirstMissionInspectionState;
}

const READ_ONLY_INSPECTION_TOOLS = new Set([
  "get_active_project",
  "git_status",
  "inspect_project_files",
  "list_files",
  "read_file",
  "search_code",
]);

export function isSuccessfulReadOnlyInspectionTool(result: FirstMissionToolResult): boolean {
  return result.success === true && READ_ONLY_INSPECTION_TOOLS.has(result.toolId);
}

function fact(
  label: FirstMissionFact["label"],
  status: FirstMissionFact["status"],
  detail: string,
): FirstMissionFact {
  return { label, status, detail };
}

function factsFor(runtime: ProjectRuntimeState, providerHealth?: ProviderHealth): FirstMissionFact[] {
  const hasProject = Boolean(runtime.projectId);
  const workspaceReady = runtime.workspaceProvisioned && runtime.workspaceStatus === "ready";
  const providerAvailable = providerHealth === "available" || providerHealth === "degraded";
  const resolved = runtimeResolved(runtime);
  const workspaceStatus = runtime.workspaceStatus?.toLowerCase();
  const workspaceFailed = workspaceStatus === "failed" || workspaceStatus === "error";

  // Workspace fact — entry truth (Larry, 2026-12-18: "workspace …
  // should always be ready soon as i enter"):
  // - Runtime not resolved yet: no claim at all, just "Checking".
  // - No project: a workspace belongs to a project (its id/status live
  //   on the project row and provisioning is keyed by project), so
  //   entry cannot prepare one without minting a project — and Studio
  //   never mints a project behind the user's back (clean start). The
  //   fact states the one remaining step as the action it is, never
  //   "Not prepared" / "Unavailable".
  // - Project, not ready: the runtime poll schedules provisioning
  //   recovery by itself (not_prepared, stale provisioning, failed
  //   after backoff), so the honest state is automatic setup, not a
  //   demand for a tap. A failed setup says so plainly instead of
  //   dumping the raw status string.
  const workspaceFact = !resolved
    ? fact("Workspace", "pending", "Checking")
    : workspaceReady
      ? fact("Workspace", "verified", "Verified ready")
      : !hasProject
        ? fact("Workspace", "pending", "Sets up by itself — pick a project or tell LiTT what to build")
        : workspaceFailed
          ? fact("Workspace", "unavailable", "Setup didn't finish — you can try again below")
          : fact("Workspace", "pending", "Setting up automatically");

  // Terminal fact — service state and command execution are separate
  // truths (Larry, 2026-12-18): the terminal SERVICE being up (Logs
  // and Activity are live) must never read "Unavailable" just because
  // command execution is off — on the hosted service execution stays
  // off until the sandbox is proven, by design. "Unavailable" is
  // reserved for a service that genuinely does not answer, and a
  // never-resolved runtime claims nothing. (Server-side executability
  // stays the canonical truth for the verified case — derived from
  // workspace + terminal-server reachability, NOT PTY attachment.)
  const terminalFact = !resolved
    ? fact("Terminal", "pending", "Checking")
    : runtime.executionAvailable
      ? fact("Terminal", "verified", "Terminal server reachable — commands can run")
      : runtime.terminalServerReachable
        ? fact("Terminal", "pending", "Terminal is on — Logs and Activity are live. Running commands is off until the sandbox is proven.")
        : fact("Terminal", "unavailable", "Terminal service isn't reachable — Logs and Activity are paused");

  return [
    fact(
      "Project",
      hasProject ? "verified" : "not_started",
      hasProject ? runtime.projectName ?? "Project selected" : "No project selected",
    ),
    workspaceFact,
    fact(
      "AI provider",
      providerHealth === undefined
        ? "pending"
        : providerAvailable
          ? "verified"
          : "unavailable",
      providerHealth === undefined
        ? "Checking provider"
        : providerAvailable
          ? providerHealth === "degraded" ? "Available with limitations" : "Available"
          : "Configuration required",
    ),
    terminalFact,
    fact("Deployment", "not_started", "Not checked by the first mission"),
  ];
}

function action(id: FirstMissionActionId, label: string): FirstMissionPrimaryAction {
  return { id, label, disabled: false };
}

function isWorkspaceFailure(runtime: ProjectRuntimeState): boolean {
  const status = runtime.workspaceStatus?.toLowerCase();
  return runtime.phase === "error"
    || status === "failed"
    || status === "error";
}

type LaunchpadStateWithoutProject = Omit<FirstMissionLaunchpadState, "projectId">;

/**
 * A runtime state counts as RESOLVED only once a resolve attempt has
 * completed and stamped it. INITIAL_RUNTIME_STATE carries the epoch
 * sentinel (lastCheckedAt = 1970-01-01) — it is the never-resolved
 * placeholder every consumer starts from, and it can flow into this
 * derivation with settled-looking companions (runtimeLoading already
 * false, a stale error, a provider verdict recorded by an earlier
 * surface) because the hooks' loading flags are one-shot: they do not
 * re-arm when a new project resolve begins. Unknown ≠ disconnected:
 * a never-resolved runtime renders the neutral checking state, never
 * a failure or connection claim about a project nobody has checked.
 */
function runtimeResolved(runtime: ProjectRuntimeState): boolean {
  const stamped = Date.parse(runtime.lastCheckedAt);
  return Number.isFinite(stamped) && stamped > 0;
}

function deriveLaunchpad(input: FirstMissionLaunchpadInput): LaunchpadStateWithoutProject {
  const { runtime, runtimeLoading, runtimeError, providerHealth } = input;
  const facts = factsFor(runtime, providerHealth);
  const blocked = { mutationActionsAllowed: false, inspectionEvidence: [] };

  if (
    runtimeLoading ||
    runtime.phase === "resolving" ||
    providerHealth === undefined ||
    !runtimeResolved(runtime)
  ) {
    return {
      key: "checking",
      eyebrow: "Getting things ready",
      title: "What do you want LiTT to do?",
      description: "LiTT is getting set up — just a few seconds.",
      facts,
      primaryAction: null,
      ...blocked,
    };
  }

  if (runtime.phase === "unauthenticated") {
    return {
      key: "blocked",
      eyebrow: "Sign-in needed",
      title: "Please sign in again",
      description: "Your session expired. Sign in again to keep going.",
      facts,
      primaryAction: null,
      ...blocked,
    };
  }

  if (runtimeError) {
    return {
      key: "blocked",
      eyebrow: "Couldn't check status",
      title: "Something needs attention",
      description: runtimeError,
      facts,
      primaryAction: null,
      ...blocked,
    };
  }

  if (!runtime.projectId || runtime.phase === "idle") {
    return {
      key: "no_project",
      eyebrow: "Let's get started",
      title: "What do you want LiTT to do?",
      description: "Tell LiTT what you want in your own words — a website, a fix, a fresh look. Nothing runs until you say so.",
      facts,
      primaryAction: action("start_blank_project", "Get started"),
      ...blocked,
    };
  }

  if (runtime.phase === "workspace_not_provisioned" || !runtime.workspaceId) {
    return {
      key: "workspace_missing",
      eyebrow: "Almost ready",
      title: "What do you want LiTT to do?",
      description: "Your workspace is setting up on its own — no tap needed. You can tell LiTT what to build whenever you're ready.",
      facts,
      primaryAction: action("prepare_workspace", "Set up"),
      ...blocked,
    };
  }

  if (runtime.phase === "workspace_not_ready") {
    if (isWorkspaceFailure(runtime)) {
      return {
        key: "workspace_failed",
        eyebrow: "Needs attention",
        title: "Setup didn't finish",
        description: runtime.error?.message ?? "The setup didn't complete. You can try again.",
        facts,
        primaryAction: action("retry_workspace", "Try again"),
        ...blocked,
      };
    }

    return {
      key: "workspace_preparing",
      eyebrow: "Getting things ready",
      title: "Setting things up",
      description: "LiTT is preparing your space. This usually takes about a minute.",
      facts,
      primaryAction: null,
      ...blocked,
    };
  }

  if (providerHealth === "unavailable" || providerHealth === "locked") {
    return {
      key: "provider_unavailable",
      eyebrow: "One more step",
      title: "Connect your AI",
      description: "LiTT needs an AI connection to do the work — it takes about a minute.",
      facts,
      primaryAction: action("configure_provider", "Connect AI"),
      ...blocked,
    };
  }

  // Terminal/command execution is a separate capability, not the gate for
  // the first mission. executionAvailable = workspace ready AND terminal
  // server reachable (transport.exec → terminal-server HTTP); on the
  // hosted service that execution path is unavailable by design, while
  // chat, generation, and file work run without it. When the workspace IS
  // ready, fall through to the verified flow — the Terminal fact already
  // reports execution as unavailable, which is the whole truth, stated
  // where it belongs. The blocking state remains only for the residue
  // where the workspace itself is not ready either, and its copy names
  // the actual gap: command execution, not a general "live connection".
  if (!runtime.executionAvailable) {
    const workspaceReady =
      runtime.workspaceProvisioned && runtime.workspaceStatus === "ready";
    if (!workspaceReady) {
      return {
        key: "terminal_unreachable",
        eyebrow: "One more step",
        title: "Almost there",
        description:
          "LiTT can't run commands yet — the terminal execution connection isn't reachable, and your workspace isn't fully ready. You can still chat with LiTT in the meantime.",
        facts,
        primaryAction: action("connect_terminal", "Connect"),
        ...blocked,
      };
    }
  }

  if (input.inspection) {
    const inspectionEvidence = input.inspection.toolResults.filter(
      isSuccessfulReadOnlyInspectionTool,
    );

    if (input.inspection.status === "running") {
      return {
        key: "inspection_running",
        eyebrow: "Working on it",
        title: "Looking over your project",
        description: "LiTT is reading through the project to understand it. Nothing is being changed.",
        facts,
        primaryAction: null,
        mutationActionsAllowed: false,
        inspectionEvidence,
      };
    }

    if (input.inspection.status === "failed") {
      return {
        key: "inspection_failed",
        eyebrow: "Needs attention",
        title: "That didn't finish",
        description: "LiTT couldn't finish looking over the project. You can still tell it what you want.",
        facts,
        primaryAction: null,
        mutationActionsAllowed: false,
        inspectionEvidence,
      };
    }

    if (input.inspection.status === "cancelled") {
      return {
        key: "inspection_cancelled",
        eyebrow: "Stopped",
        title: "That was stopped",
        description: "The look-over was stopped before it finished. Nothing was changed.",
        facts,
        primaryAction: null,
        mutationActionsAllowed: false,
        inspectionEvidence,
      };
    }

    if (inspectionEvidence.length === 0 || !input.inspection.persistedAssistantResponse) {
      return {
        key: "inspection_incomplete",
        eyebrow: "Almost",
        title: "Couldn't verify everything",
        description: "LiTT didn't get a complete picture. You can still describe what you want.",
        facts,
        primaryAction: null,
        mutationActionsAllowed: false,
        inspectionEvidence,
      };
    }

    return {
      key: "inspection_proven",
      eyebrow: "Ready",
      title: "What do you want LiTT to do?",
      description: "LiTT has looked over the project. Tell it what you want in your own words.",
      facts,
      primaryAction: null,
      mutationActionsAllowed: true,
      inspectionEvidence,
    };
  }

  return {
    key: "verified",
    eyebrow: "Ready",
    title: "What do you want LiTT to do?",
    description: "Tell LiTT what you want in your own words — a website, a fix, a fresh look.",
    facts,
    primaryAction: action("prepare_inspection", "Look over my project first"),
    ...blocked,
  };
}

export function deriveFirstMissionLaunchpadState(
  input: FirstMissionLaunchpadInput,
): FirstMissionLaunchpadState {
  return {
    ...deriveLaunchpad(input),
    projectId: input.runtime.projectId ?? null,
  };
}
