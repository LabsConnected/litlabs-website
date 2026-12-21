import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock localStorage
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

describe("useStudioModelStore", () => {
  beforeEach(() => {
    localStorageMock.clear();
    vi.resetModules();
  });

  it("initializes with default model when no localStorage", async () => {
    const { useStudioModelStore } = await import("./useStudioModelStore");
    const state = useStudioModelStore.getState();
    expect(state.selectedModel).toBeDefined();
    expect(state.selectedModel.id).toBe("litt-auto");
  });

  it("restores only same user+project model; new project defaults", async () => {
    localStorageMock.setItem("litt-selected-model-v2", "groq-llama-70b");
    localStorageMock.setItem("litt-selected-model-v3:user-1:project-1", "groq-llama-70b");
    const { useStudioModelStore } = await import("./useStudioModelStore");
    expect(useStudioModelStore.getState().selectedModel.id).toBe("litt-auto");
    useStudioModelStore.getState().setScope("user-1", "project-1");
    expect(useStudioModelStore.getState().selectedModel.id).toBe("groq-llama-70b");
    useStudioModelStore.getState().setScope("user-1", "project-2");
    expect(useStudioModelStore.getState().selectedModel.id).toBe("litt-auto");
  });

  it("falls back to default when localStorage has invalid model ID", async () => {
    localStorageMock.setItem("litt-selected-model-v2", "nonexistent-model");
    const { useStudioModelStore } = await import("./useStudioModelStore");
    const state = useStudioModelStore.getState();
    expect(state.selectedModel.id).toBe("litt-auto");
  });

  it("selectModel updates the store", async () => {
    const { useStudioModelStore, MODELS } = await import("./useStudioModelStore");
    const geminiModel = MODELS.find((m) => m.id === "gemini-flash-latest")!;
    useStudioModelStore.getState().selectModel(geminiModel);
    expect(useStudioModelStore.getState().selectedModel.id).toBe("gemini-flash-latest");
  });

  it("scope change clears provider health and fallback notice; same scope keeps them", async () => {
    const { useStudioModelStore } = await import("./useStudioModelStore");
    const store = useStudioModelStore.getState();
    store.setScope("user-1", "project-1");
    store.setProviderHealth("openai", "locked");
    store.setFallbackNotice("fell back");
    // Same scope re-entry (effect re-run) keeps provider truth.
    useStudioModelStore.getState().setScope("user-1", "project-1");
    expect(useStudioModelStore.getState().providerHealth["openai"]).toBe("locked");
    // Other project, other user, and clean start inherit nothing.
    useStudioModelStore.getState().setScope("user-1", "project-2");
    expect(useStudioModelStore.getState().providerHealth).toEqual({});
    expect(useStudioModelStore.getState().fallbackNotice).toBeNull();
    useStudioModelStore.getState().setProviderHealth("groq", "available");
    useStudioModelStore.getState().setScope("user-2", "project-2");
    expect(useStudioModelStore.getState().providerHealth).toEqual({});
    useStudioModelStore.getState().setProviderHealth("groq", "available");
    useStudioModelStore.getState().setScope("user-2", null);
    expect(useStudioModelStore.getState().providerHealth).toEqual({});
    expect(useStudioModelStore.getState().selectedModel.id).toBe("litt-auto");
    expect(useStudioModelStore.getState().scopeKey).toBeNull();
  });

  it("setProviderHealth updates provider health status", async () => {
    const { useStudioModelStore } = await import("./useStudioModelStore");
    useStudioModelStore.getState().setProviderHealth("openai", "locked");
    expect(useStudioModelStore.getState().providerHealth["openai"]).toBe("locked");
  });

  it("MODELS array contains all expected categories", async () => {
    const { MODELS } = await import("./useStudioModelStore");
    const categories = new Set(MODELS.map((m) => m.category));
    // Current categories: litt-alias (LiTT branded models), byok (bring-your-own-key), advanced (raw providers)
    expect(categories.has("litt-alias")).toBe(true);
    expect(categories.has("byok")).toBe(true);
    expect(categories.has("advanced")).toBe(true);
  });
});
