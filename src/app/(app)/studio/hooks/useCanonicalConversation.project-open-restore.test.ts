import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Walk fix (2026-12-18), priority 1 — chat history: opening a project
 * from /projects lands on /studio?project=<id> with NO conversation
 * named, and the chat showed an empty "Conversation start" even
 * though the project has a conversation (the one that built it).
 * The loader must surface the project's conversation on an explicit
 * project open: the remembered conversation when the validated
 * last-active record (user_active_project) points at THIS project
 * and names a conversation in the project's own list; otherwise the
 * project's most recent conversation. An explicit conversation in
 * the URL still wins, and a bare landing (no ?project=) is untouched
 * — the remembered-restore effect owns that path.
 */

const navState = vi.hoisted(() => ({
  searchParams: new URLSearchParams("project=proj-built"),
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

const CONVERSATIONS = [
  { id: "conv-built", projectId: "proj-built", title: "Build the grooming site" },
  { id: "conv-older", projectId: "proj-built", title: "Earlier chat" },
];

describe("project-open conversation restore", () => {
  let restore: {
    projectId: string;
    conversationId: string | null;
    workspaceTool: string | null;
  } | null;
  let messageFetches: string[];

  beforeEach(() => {
    restore = {
      projectId: "proj-built",
      conversationId: "conv-built",
      workspaceTool: null,
    };
    messageFetches = [];
    navState.replaceCalls = [];
    navState.searchParams = new URLSearchParams("project=proj-built");
    authHolder.current = {
      userId: "user-1",
      getToken: async () => "token-1",
      isLoaded: true,
      isSignedIn: true,
    };
    window.sessionStorage.clear();
    // Isolate the loader path under test: the remembered-restore
    // effect (which writes the remembered context into the URL) is
    // covered by its own suite; dismissing its indicator here keeps
    // it from racing the project-open restore in the loader.
    window.sessionStorage.setItem(
      "litt:restore-indicator-dismissed:proj-built",
      "1",
    );
    useConversationStore.getState().resetForProject();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/project/resolve")) {
          return jsonResponse({ restore });
        }
        if (url.startsWith("/api/studio/conversations?")) {
          return jsonResponse({ conversations: CONVERSATIONS });
        }
        const messagesMatch = url.match(/^\/api\/studio\/conversations\/([^/]+)\/messages/);
        if (messagesMatch) {
          messageFetches.push(messagesMatch[1]);
          return jsonResponse({
            messages: [
              {
                id: "msg-1",
                conversationId: messagesMatch[1],
                role: "user",
                content: "Build the site",
                status: "complete",
                createdAt: "2026-12-18T15:00:00.000Z",
              },
            ],
            revision: 3,
          });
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
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("surfaces the remembered conversation when opening the project from /projects", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-built" }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-built");
    expect(messageFetches).toContain("conv-built");
    const messages =
      useConversationStore.getState().messagesByConversationId["conv-built"] ?? [];
    expect(messages.length).toBe(1);
  });

  it("falls back to the project's most recent conversation when the remembered record points at another project", async () => {
    restore = { projectId: "proj-other", conversationId: "conv-foreign", workspaceTool: null };
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-built" }));
    await settle();

    // The foreign conversation is never selected (no cross-project
    // contamination); the project's own newest conversation is.
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-built");
    expect(messageFetches).not.toContain("conv-foreign");
  });

  it("falls back to the most recent conversation when there is no remembered record", async () => {
    restore = null;
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-built" }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-built");
  });

  it("an explicit conversation in the URL still wins over the project restore", async () => {
    navState.searchParams = new URLSearchParams(
      "project=proj-built&conversation=conv-older",
    );
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-built" }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-older");
    expect(messageFetches).toContain("conv-older");
  });

  it("does not restore on a bare landing with no project in the URL", async () => {
    navState.searchParams = new URLSearchParams("");
    restore = null;
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-built" }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBeNull();
    expect(messageFetches).toEqual([]);
  });
});
