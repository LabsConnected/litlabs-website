import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Rerun #4 defect #4 (2026-12-18): a plain reload of Studio stripped
 * the conversation from the URL and the chat came back blank, even
 * though the remembered context (user_active_project.conversation_id)
 * held it. On a bare /studio landing the hook must restore the
 * remembered conversation through GET /api/project/resolve — by
 * writing project+conversation into the URL, exactly like tapping
 * the remembered-context link — while an explicit conversation in
 * the URL always wins and a dismissed indicator is not forced back.
 */

const navState = vi.hoisted(() => ({
  searchParams: new URLSearchParams(""),
  replaceCalls: [] as string[],
}));

const authHolder = vi.hoisted(() => ({
  current: {
    userId: "user-1" as string | null,
    getToken: async () => "token-1",
    isLoaded: true,
    isSignedIn: true,
  },
}));

vi.mock("next/navigation", () => {
  const router = {
    replace: (url: string) => {
      navState.replaceCalls.push(url);
    },
    push: () => {},
    refresh: () => {},
    prefetch: () => {},
  };
  return {
    useRouter: () => router,
    usePathname: () => "/studio",
    useSearchParams: () => navState.searchParams,
  };
});

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => authHolder.current,
}));

vi.mock("./useConnectionSummary", () => {
  const value = {
    capabilities: {
      repository: "none",
      repositoryName: null,
      repositoryIndexed: false,
      projectId: null,
      projectName: null,
      defaultBranch: null,
      activeBranch: null,
      sourceType: null,
      sourceKind: null,
      sourceLabel: null,
      sourceStatus: null,
      versionControl: "none",
      githubConnected: false,
      workspaceStatus: null,
      githubInstalled: false,
      terminalExecution: "unavailable",
      writeAccess: false,
      connectedProviders: [],
      availableTools: [],
      connectionSummary: "No services connected.",
      terminalStatus: "disconnected",
      terminalSessionId: null,
      terminalError: null,
      terminalFailureStage: null,
      terminalCwd: null,
      terminalServerReachable: false,
      voiceTransportConnected: false,
      voiceMicrophoneOn: false,
      voiceHealth: { configured: false, tokenService: "unknown", available: false },
    },
  };
  return { useConnectionSummary: () => value };
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const RESTORE = {
  projectId: "proj-built",
  projectName: "Spring Lake Dog Grooming",
  conversationId: "conv-built",
  workspaceTool: "code",
  deviceId: null,
  updatedAt: "2026-12-18T16:00:00.000Z",
};

describe("remembered conversation restore on reload", () => {
  let resolveResponse: { restore: typeof RESTORE | null };
  let resolveFetches: number;

  beforeEach(() => {
    resolveResponse = { restore: RESTORE };
    resolveFetches = 0;
    navState.replaceCalls = [];
    navState.searchParams = new URLSearchParams("");
    authHolder.current = {
      userId: "user-1",
      getToken: async () => "token-1",
      isLoaded: true,
      isSignedIn: true,
    };
    window.sessionStorage.clear();
    useConversationStore.getState().resetForProject();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/project/resolve")) {
          resolveFetches += 1;
          return jsonResponse(resolveResponse);
        }
        if (url.startsWith("/api/studio/conversations")) {
          return jsonResponse({ conversations: [] });
        }
        return jsonResponse({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function settle() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("restores the remembered conversation into the URL on a bare landing", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(resolveFetches).toBe(1);
    const restoreWrite = navState.replaceCalls.find((u) =>
      u.includes("conversation=conv-built"),
    );
    expect(restoreWrite).toBeDefined();
    expect(restoreWrite).toContain("project=proj-built");
    // Persisted workspaceTool ("code") is context, not a request: restore
    // lands chat-first so reload never summons the Board (2026-12-30).
    expect(restoreWrite).toContain("tool=chat");
    expect(restoreWrite).not.toContain("tool=code");
  });

  it("never restores when the URL already names a conversation", async () => {
    navState.searchParams = new URLSearchParams("conversation=conv-explicit");
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(resolveFetches).toBe(0);
    expect(
      navState.replaceCalls.some((u) => u.includes("conversation=conv-built")),
    ).toBe(false);
  });

  it("does nothing when there is no remembered context", async () => {
    resolveResponse = { restore: null };
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(resolveFetches).toBe(1);
    expect(
      navState.replaceCalls.some((u) => u.includes("conversation=")),
    ).toBe(false);
  });

  it("honors the session dismissal of the remembered indicator", async () => {
    window.sessionStorage.setItem(
      "litt:restore-indicator-dismissed:proj-built",
      "1",
    );
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(
      navState.replaceCalls.some((u) => u.includes("conversation=conv-built")),
    ).toBe(false);
  });
});
