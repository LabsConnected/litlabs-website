import { beforeEach, describe, expect, it, vi } from "vitest";

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
    removeItem: vi.fn((key: string) => { delete store[key]; }),
    clear: vi.fn(() => { store = {}; }),
  };
})();

Object.defineProperty(window, "localStorage", { value: localStorageMock });

describe("useStudioAgentStore scope isolation", () => {
  beforeEach(() => {
    localStorageMock.clear();
    vi.resetModules();
  });

  it("never inherits the legacy unscoped execution mode", async () => {
    localStorageMock.setItem("litt:executionMode", "auto");
    const { useStudioAgentStore } = await import("./useStudioAgentStore");
    expect(useStudioAgentStore.getState().executionMode).toBe("act");
    useStudioAgentStore.getState().setScope("user-1", "project-1");
    expect(useStudioAgentStore.getState().executionMode).toBe("act");
  });

  it("execution mode persists only inside its user+project scope", async () => {
    const { useStudioAgentStore } = await import("./useStudioAgentStore");
    const store = useStudioAgentStore.getState();
    store.setScope("user-1", "project-1");
    store.setExecutionMode("auto");
    expect(localStorageMock.getItem("litt:executionMode:v2:user-1:project-1")).toBe("auto");
    expect(localStorageMock.getItem("litt:executionMode")).toBeNull();

    // Another project and another user start at approval-required.
    useStudioAgentStore.getState().setScope("user-1", "project-2");
    expect(useStudioAgentStore.getState().executionMode).toBe("act");
    useStudioAgentStore.getState().setScope("user-2", "project-1");
    expect(useStudioAgentStore.getState().executionMode).toBe("act");

    // Returning to the original scope restores only its own mode.
    useStudioAgentStore.getState().setScope("user-1", "project-1");
    expect(useStudioAgentStore.getState().executionMode).toBe("auto");
  });

  it("scope change resets agent selection; clean start resets execution mode", async () => {
    const { useStudioAgentStore } = await import("./useStudioAgentStore");
    const store = useStudioAgentStore.getState();
    store.setScope("user-1", "project-1");
    store.setActiveAgent("coder");
    store.setActiveAgentInstance("instance-1", "coder");
    store.setExecutionMode("auto");

    useStudioAgentStore.getState().setScope("user-1", null);
    const state = useStudioAgentStore.getState();
    expect(state.scopeKey).toBeNull();
    expect(state.activeAgentId).toBe("litt");
    expect(state.activeAgentMode).toBe("standard");
    expect(state.activeAgentInstanceId).toBeNull();
    expect(state.executionMode).toBe("act");
  });

  it("same-scope re-entry keeps agent and execution state", async () => {
    const { useStudioAgentStore } = await import("./useStudioAgentStore");
    const store = useStudioAgentStore.getState();
    store.setScope("user-1", "project-1");
    store.setActiveAgent("writer");
    store.setExecutionMode("plan");
    useStudioAgentStore.getState().setScope("user-1", "project-1");
    expect(useStudioAgentStore.getState().activeAgentId).toBe("writer");
    expect(useStudioAgentStore.getState().executionMode).toBe("plan");
  });
});
