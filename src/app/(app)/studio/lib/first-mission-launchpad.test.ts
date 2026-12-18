import { describe, expect, it } from "vitest";
import {
  FIRST_INSPECTION_PROMPT,
  deriveFirstMissionLaunchpadState,
  isSuccessfulReadOnlyInspectionTool,
  type FirstMissionLaunchpadInput,
} from "./first-mission-launchpad";
import {
  INITIAL_RUNTIME_STATE,
  type ProjectRuntimeState,
} from "@/lib/projects/runtime-state";

function runtime(overrides: Partial<ProjectRuntimeState>): ProjectRuntimeState {
  return {
    ...INITIAL_RUNTIME_STATE,
    lastCheckedAt: "2026-08-31T00:00:00.000Z",
    ...overrides,
  };
}

const project = {
  projectId: "project-1",
  projectName: "First project",
  sourceType: "blank" as const,
};

describe("unresolved runtime gate — unknown is not disconnected", () => {
  it("renders the neutral checking state for a never-resolved runtime, even when an error and an unavailable provider ride the inputs", () => {
    // First-load window: the runtime is still the INITIAL placeholder
    // (epoch lastCheckedAt — no resolve has ever completed), but a caller
    // can already supply runtimeLoading=false, a stale error, and a
    // provider verdict. None of that is settled truth about THIS project:
    // no failure or connection claim may render from it.
    const result = deriveFirstMissionLaunchpadState({
      runtime: { ...INITIAL_RUNTIME_STATE },
      runtimeLoading: false,
      runtimeError: "Runtime resolve failed (500)",
      providerHealth: "unavailable",
    });
    expect(result.key).toBe("checking");
    expect(result.title).not.toMatch(/attention|connect/i);
    expect(result.description).not.toMatch(/fail|connection|attention/i);
    expect(result.primaryAction).toBeNull();
  });

  it("never reaches the terminal_unreachable claim from a never-resolved runtime", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "provisioning",
        workspaceProvisioned: false,
        executionAvailable: false,
        lastCheckedAt: new Date(0).toISOString(),
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });
    expect(result.key).toBe("checking");
  });

  it("still renders the settled blocked state once a failed resolve has actually completed", () => {
    // A completed-but-failed resolve is stamped (real lastCheckedAt) —
    // the gate must not swallow genuine settled failures.
    const result = deriveFirstMissionLaunchpadState({
      runtime: {
        ...INITIAL_RUNTIME_STATE,
        lastCheckedAt: "2026-08-31T00:00:00.000Z",
      },
      runtimeLoading: false,
      runtimeError: "Runtime resolve failed (500)",
      providerHealth: "available",
    });
    expect(result.key).toBe("blocked");
    expect(result.description).toBe("Runtime resolve failed (500)");
  });
});

const cases: Array<{
  name: string;
  input: FirstMissionLaunchpadInput;
  key: string;
  action: string | null;
  actionDisabled?: boolean;
  forbiddenReady?: boolean;
}> = [
  {
    name: "keeps unresolved checks in checking state",
    input: { runtime: runtime({ phase: "idle" }), runtimeLoading: true },
    key: "checking",
    action: null,
    forbiddenReady: true,
  },
  {
    name: "starts a blank project when no project exists",
    input: { runtime: runtime({ phase: "idle" }), runtimeLoading: false, providerHealth: "available" },
    key: "no_project",
    action: "start_blank_project",
    forbiddenReady: true,
  },
  {
    name: "prepares a missing workspace",
    input: {
      runtime: runtime({ ...project, phase: "workspace_not_provisioned" }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "workspace_missing",
    action: "prepare_workspace",
  },
  {
    name: "waits while a workspace is preparing",
    input: {
      runtime: runtime({
        ...project,
        phase: "workspace_not_ready",
        workspaceId: "workspace-1",
        workspaceStatus: "preparing",
      }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "workspace_preparing",
    action: null,
    actionDisabled: true,
  },
  {
    name: "retries a failed workspace",
    input: {
      runtime: runtime({
        ...project,
        phase: "workspace_not_ready",
        workspaceId: "workspace-1",
        workspaceStatus: "failed",
        error: { code: "WORKSPACE_NOT_READY", message: "Clone failed" },
      }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "workspace_failed",
    action: "retry_workspace",
  },
  {
    name: "configures an unavailable provider before terminal recovery",
    input: {
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "unavailable",
    },
    key: "provider_unavailable",
    action: "configure_provider",
  },
  {
    // A ready workspace + available provider is a working state: terminal
    // command execution being unavailable (on the hosted service it is
    // disabled by design) must NOT gate the first mission behind a
    // "connect" step. The Terminal fact reports it; the launchpad proceeds.
    name: "does not gate a ready workspace on terminal execution",
    input: {
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "verified",
    action: "prepare_inspection",
  },
  {
    name: "keeps the terminal state when the workspace itself is not ready",
    input: {
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "provisioning",
        workspaceProvisioned: false,
        readAccess: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "terminal_unreachable",
    action: "connect_terminal",
  },
  {
    name: "prepares inspection only when runtime and provider are verified",
    input: {
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalConnected: true,
        executionAvailable: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    },
    key: "verified",
    action: "prepare_inspection",
  },
  {
    name: "does not treat fully ready runtime as inspection proven while inspection runs",
    input: {
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalConnected: true,
        executionAvailable: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "running" as const, toolResults: [{ toolId: "read_file", success: true }], persistedAssistantResponse: false },
    },
    key: "inspection_running",
    action: null,
  },
  {
    name: "keeps runtime ready blocked when inspection is incomplete",
    input: {
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalConnected: true,
        executionAvailable: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "completed" as const, toolResults: [{ toolId: "read_file", success: true }], persistedAssistantResponse: false },
    },
    key: "inspection_incomplete",
    action: null,
  },
  {
    name: "keeps runtime ready blocked when no qualifying read evidence exists",
    input: {
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalConnected: true,
        executionAvailable: true,
        readAccess: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "completed" as const, toolResults: [{ toolId: "edit_file", success: true }], persistedAssistantResponse: true },
    },
    key: "inspection_incomplete",
    action: null,
  },
];

describe("deriveFirstMissionLaunchpadState", () => {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = deriveFirstMissionLaunchpadState(testCase.input);

      expect(result.key).toBe(testCase.key);
      expect(result.primaryAction?.id ?? null).toBe(testCase.action);
      expect(result.primaryAction?.disabled ?? (testCase.action === null)).toBe(
        testCase.actionDisabled ?? (testCase.action === null),
      );
      if (testCase.forbiddenReady) {
        expect(`${result.eyebrow} ${result.title} ${result.description}`).not.toMatch(
          /workspace ready|workspace online/i,
        );
      }
    });
  }

  it("treats an unknown provider check as checking, never ready", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalConnected: true,
        executionAvailable: true,
      }),
      runtimeLoading: false,
      providerHealth: undefined,
    });

    expect(result.key).toBe("checking");
    expect(result.primaryAction).toBeNull();
  });

  it("never claims a ready workspace needs a 'live connection' when only terminal execution is unavailable", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        readAccess: true,
        executionAvailable: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(result.key).toBe("verified");
    expect(result.description).not.toMatch(/live connection/i);
    // The unavailability is still reported — as the Terminal fact, which is
    // the state it actually describes.
    const terminalFact = result.facts.find((fact) => fact.label === "Terminal");
    expect(terminalFact?.status).toBe("unavailable");
  });

  it("scopes the residual terminal state to command execution, not a general 'live connection'", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "terminal_unreachable",
        workspaceId: "workspace-1",
        workspaceStatus: "provisioning",
        workspaceProvisioned: false,
        readAccess: false,
        executionAvailable: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(result.key).toBe("terminal_unreachable");
    expect(result.description).not.toMatch(/needs a live connection/i);
    expect(result.description.toLowerCase()).toContain("command");
  });

  it("does not derive readiness from project existence", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({ ...project, phase: "workspace_not_provisioned" }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(result.key).toBe("workspace_missing");
    expect(result.facts.find((fact) => fact.label === "Terminal")?.status).not.toBe("verified");
    expect(result.facts.find((fact) => fact.label === "Deployment")?.status).not.toBe("verified");
  });

  it("defines a read-only mission that does not auto-authorize changes", () => {
    expect(FIRST_INSPECTION_PROMPT).toMatch(/read-only/i);
    expect(FIRST_INSPECTION_PROMPT).toMatch(/do not (edit|change)/i);
    expect(FIRST_INSPECTION_PROMPT).toMatch(/evidence/i);
  });

  it.each([
    { label: "list_files", toolId: "list_files", success: true, expected: true },
    { label: "read_file", toolId: "read_file", success: true, expected: true },
    { label: "search_code", toolId: "search_code", success: true, expected: true },
    { label: "edit_file", toolId: "edit_file", success: true, expected: false },
    { label: "run_project_checks", toolId: "run_project_checks", success: true, expected: false },
    { label: "request_deployment_approval", toolId: "request_deployment_approval", success: true, expected: false },
  ])("classifies %s as read-only evidence: %s", ({ toolId, success, expected }) => {
    expect(isSuccessfulReadOnlyInspectionTool({ toolId, success })).toBe(expected);
  });

  it("requires at least one successful read-only tool result for proof", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: verifiedRuntime,
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "completed" as const, toolResults: [{ toolId: "edit_file", success: true }], persistedAssistantResponse: true },
    });

    expect(result.key).toBe("inspection_incomplete");
    expect(result.mutationActionsAllowed).toBe(false);
  });

  it("requires a persisted assistant response for proof", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: verifiedRuntime,
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "completed" as const, toolResults: [{ toolId: "read_file", success: true }], persistedAssistantResponse: false },
    });

    expect(result.key).toBe("inspection_incomplete");
    expect(result.mutationActionsAllowed).toBe(false);
  });

  it("proves inspection only from completed read evidence and persistence", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: verifiedRuntime,
      runtimeLoading: false,
      providerHealth: "available",
      inspection: { status: "completed" as const, toolResults: [{ toolId: "read_file", success: true, summary: "Read package.json" }], persistedAssistantResponse: true },
    });

    expect(result.key).toBe("inspection_proven");
    expect(result.mutationActionsAllowed).toBe(true);
    expect(result.primaryAction).toBeNull();
  });

  const verifiedRuntime = runtime({
    ...project,
    phase: "ready",
    workspaceId: "workspace-1",
    workspaceStatus: "ready",
    workspaceProvisioned: true,
    terminalConnected: true,
    executionAvailable: true,
    readAccess: true,
  });

  it("carries the project id through so the empty state can persist the business profile", () => {
    const withProject = deriveFirstMissionLaunchpadState({
      runtime: verifiedRuntime,
      runtimeLoading: false,
      providerHealth: "available",
    });
    expect(withProject.projectId).toBe("project-1");

    const withoutProject = deriveFirstMissionLaunchpadState({
      runtime: runtime({ phase: "idle" }),
      runtimeLoading: false,
      providerHealth: "available",
    });
    expect(withoutProject.projectId).toBeNull();
  });
});

describe("entry facts — workspace and terminal tell the truth (2026-12-18)", () => {
  const factFor = (
    result: ReturnType<typeof deriveFirstMissionLaunchpadState>,
    label: string,
  ) => result.facts.find((fact) => fact.label === label);

  it("no project: the workspace fact states the one remaining step as an action — never 'Not prepared' / 'Unavailable'", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({ phase: "idle", terminalServerReachable: true }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(result.key).toBe("no_project");
    const workspace = factFor(result, "Workspace");
    expect(workspace?.status).toBe("pending");
    expect(workspace?.detail).toContain("Sets up by itself");
    expect(workspace?.detail).not.toContain("Not prepared");
  });

  it("terminal service up but execution off: the terminal fact says the service is on and names the sandbox rule — never bare 'Unavailable'", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        phase: "idle",
        terminalServerReachable: true,
        executionAvailable: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    const terminal = factFor(result, "Terminal");
    expect(terminal?.status).toBe("pending");
    expect(terminal?.status).not.toBe("unavailable");
    expect(terminal?.detail).toContain("Logs and Activity are live");
    expect(terminal?.detail).toContain("Running commands is off until the sandbox is proven");
    expect(terminal?.detail).not.toBe("Command execution unavailable");
  });

  it("terminal service genuinely unreachable (resolved runtime): the terminal fact is unavailable with a plain reason", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        phase: "idle",
        terminalServerReachable: false,
        executionAvailable: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    const terminal = factFor(result, "Terminal");
    expect(terminal?.status).toBe("unavailable");
    expect(terminal?.detail).toContain("isn't reachable");
    expect(terminal?.detail).not.toBe("Command execution unavailable");
  });

  it("project with a not_prepared workspace: the workspace fact reports automatic setup, not a raw status dump", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "workspace_not_provisioned",
        workspaceStatus: "not_prepared",
        workspaceProvisioned: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    const workspace = factFor(result, "Workspace");
    expect(workspace?.status).toBe("pending");
    expect(workspace?.detail).toBe("Setting up automatically");
    expect(workspace?.detail).not.toContain("Status:");
  });

  it("project with a failed workspace: the workspace fact says setup didn't finish, in plain words", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "workspace_not_ready",
        workspaceId: "workspace-1",
        workspaceStatus: "failed",
        workspaceProvisioned: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    const workspace = factFor(result, "Workspace");
    expect(workspace?.status).toBe("unavailable");
    expect(workspace?.detail).toContain("Setup didn't finish");
    expect(workspace?.detail).not.toContain("Status:");
  });

  it("never-resolved runtime: workspace and terminal facts claim nothing — both read Checking", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: { ...INITIAL_RUNTIME_STATE },
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(factFor(result, "Workspace")?.status).toBe("pending");
    expect(factFor(result, "Workspace")?.detail).toBe("Checking");
    expect(factFor(result, "Terminal")?.status).toBe("pending");
    expect(factFor(result, "Terminal")?.detail).toBe("Checking");
  });

  it("ready workspace with execution available: both facts stay verified (unchanged truth)", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "ready",
        workspaceId: "workspace-1",
        workspaceStatus: "ready",
        workspaceProvisioned: true,
        terminalServerReachable: true,
        executionAvailable: true,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(factFor(result, "Workspace")?.status).toBe("verified");
    expect(factFor(result, "Terminal")?.status).toBe("verified");
  });

  it("workspace_missing copy presents setup as automatic, with Set up kept as the manual accelerator", () => {
    const result = deriveFirstMissionLaunchpadState({
      runtime: runtime({
        ...project,
        phase: "workspace_not_provisioned",
        workspaceStatus: "not_prepared",
        workspaceProvisioned: false,
      }),
      runtimeLoading: false,
      providerHealth: "available",
    });

    expect(result.key).toBe("workspace_missing");
    expect(result.description).toContain("setting up on its own");
    expect(result.description).not.toContain("One quick setup step");
    expect(result.primaryAction?.id).toBe("prepare_workspace");
  });
});
