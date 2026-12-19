import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import type { ConversationMessage } from "@/lib/studio/types";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Walk2 D1 (2026-12-19) — chats swapped. Larry's walk of the #1332
 * build: he picked Sudsy Paws, the Board/Files/preview followed the
 * pick, but the CHAT showed the home project's conversation (and
 * the reverse). Root cause: the remembered-restore effect fired on
 * ANY landing with no ?conversation= — including a direct
 * /studio?project=<id> landing — and router.replace'd BOTH params
 * to the remembered user_active_project pair. The loader also
 * treated a URL conversation from the previous project as "some
 * conversation is named", which made its project-open restore
 * unreachable and left the stale selection on screen.
 *
 * These tests pin the fix: an explicit ?project= yields to the
 * picked project (no remembered fetch, no URL rewrite), the loader
 * selects only from the picked project's own list, a send always
 * carries the picked project's conversation + project id, and the
 * coherence invariant clears a selection the store's own list
 * proves belongs to another project.
 */

const navState = vi.hoisted(() => ({
  searchParams: new URLSearchParams("project=proj-sudsy"),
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

const HOME = "proj-home";
const SUDSY = "proj-sudsy";

const CONVERSATIONS_BY_PROJECT: Record<string, Array<{ id: string; projectId: string; title: string }>> = {
  [HOME]: [
    { id: "conv-a1", projectId: HOME, title: "Home chat" },
    { id: "conv-a2", projectId: HOME, title: "Home chat, earlier" },
  ],
  [SUDSY]: [
    { id: "conv-b1", projectId: SUDSY, title: "Sudsy Paws chat" },
    { id: "conv-b2", projectId: SUDSY, title: "Sudsy Paws chat, earlier" },
  ],
};

// The remembered pair (user_active_project) points at the HOME
// project — the setup that swapped Larry's chats.
const REMEMBERED = {
  projectId: HOME,
  conversationId: "conv-a1",
  workspaceTool: null,
};

const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
  id: "msg-x",
  conversationId: "conv-b1",
  ownerId: "user-1",
  projectId: SUDSY,
  role: "assistant",
  agentSlug: "litt",
  agentMode: "standard",
  agentInstanceId: null,
  content: "",
  status: "completed",
  parentMessageId: null,
  regenerationOfMessageId: null,
  clientRequestId: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

describe("walk2 D1 — chat follows the picked project", () => {
  let resolveFetches: number;
  let messageFetches: string[];
  let messagePosts: Array<{ conversationId: string; body: Record<string, unknown> }>;

  beforeEach(() => {
    resolveFetches = 0;
    messageFetches = [];
    messagePosts = [];
    navState.replaceCalls = [];
    navState.searchParams = new URLSearchParams(`project=${SUDSY}`);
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
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.startsWith("/api/project/resolve")) {
          resolveFetches += 1;
          return jsonResponse({ restore: REMEMBERED });
        }
        const postMatch = url.match(/^\/api\/studio\/conversations\/([^/]+)\/messages$/);
        if (method === "POST" && postMatch) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          messagePosts.push({ conversationId: postMatch[1], body });
          return jsonResponse({
            userMessage: makeMsg({
              id: `u-${messagePosts.length}`,
              conversationId: postMatch[1],
              role: "user",
              content: String(body.message ?? ""),
            }),
            assistantMessage: makeMsg({
              id: `a-${messagePosts.length}`,
              conversationId: postMatch[1],
              content: "Answer.",
            }),
            revision: 2,
          });
        }
        const listMatch = url.match(/^\/api\/studio\/conversations\?projectId=([^&]+)/);
        if (method === "GET" && listMatch) {
          const projectId = decodeURIComponent(listMatch[1]);
          return jsonResponse({
            conversations: CONVERSATIONS_BY_PROJECT[projectId] ?? [],
          });
        }
        const messagesMatch = url.match(/^\/api\/studio\/conversations\/([^/]+)\/messages/);
        if (method === "GET" && messagesMatch) {
          messageFetches.push(messagesMatch[1]);
          return jsonResponse({ messages: [], revision: 1 });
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

  it("direct ?project=B landing with remembered=A opens B's chat and never rewrites the URL to the remembered pair", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: SUDSY }));
    await settle();

    // B's own most recent conversation is selected and loaded.
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-b1");
    expect(messageFetches).toContain("conv-b1");
    expect(messageFetches).not.toContain("conv-a1");
    // The remembered-restore effect must not fire at all on an
    // explicit-project landing: no fetch of its own (the single
    // resolve fetch is the loader's project-open restore check)
    // and no router.replace toward the remembered pair.
    expect(resolveFetches).toBe(1);
    expect(
      navState.replaceCalls.some((u) => u.includes(`project=${HOME}`)),
    ).toBe(false);
  });

  it("A→B→A: selection and the project sent on POST follow the picked project at each step", async () => {
    navState.searchParams = new URLSearchParams(`project=${HOME}`);
    const { result, rerender } = renderHook(
      (props: { serverProjectId: string }) => useCanonicalConversation(props),
      { initialProps: { serverProjectId: HOME } },
    );
    await settle();
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-a1");

    await act(async () => {
      await result.current.send("hello from home");
    });
    expect(messagePosts).toHaveLength(1);
    expect(messagePosts[0].conversationId).toBe("conv-a1");
    expect(messagePosts[0].body.projectId).toBe(HOME);

    // Pick B — the picker sets ?project= and drops ?conversation=.
    navState.searchParams = new URLSearchParams(`project=${SUDSY}`);
    rerender({ serverProjectId: SUDSY });
    await settle();
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-b1");

    await act(async () => {
      await result.current.send("hello from sudsy");
    });
    expect(messagePosts).toHaveLength(2);
    expect(messagePosts[1].conversationId).toBe("conv-b1");
    expect(messagePosts[1].body.projectId).toBe(SUDSY);

    // Back to A.
    navState.searchParams = new URLSearchParams(`project=${HOME}`);
    rerender({ serverProjectId: HOME });
    await settle();
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-a1");

    await act(async () => {
      await result.current.send("back home again");
    });
    expect(messagePosts).toHaveLength(3);
    expect(messagePosts[2].conversationId).toBe("conv-a1");
    expect(messagePosts[2].body.projectId).toBe(HOME);
  });

  it("a stale URL naming the previous project's conversation falls back to the picked project's own chat", async () => {
    // A stale link (or the old restore's rewrite) can name project B
    // together with project A's conversation. The loader must treat
    // that conversation id as absent for B and run the project-open
    // restore — before the fix it selected nothing and left any
    // in-memory residue on screen.
    navState.searchParams = new URLSearchParams(`project=${SUDSY}&conversation=conv-a1`);
    renderHook(() => useCanonicalConversation({ serverProjectId: SUDSY }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-b1");
    expect(messageFetches).toContain("conv-b1");
    expect(messageFetches).not.toContain("conv-a1");
  });

  it("invariant: a selection the store list proves belongs to another project is cleared", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: SUDSY }));
    await settle();
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-b1");

    // Simulate the swap landing in the store: B's list loaded, but
    // the selection is A's conversation (present in the list with
    // its real projectId, as a stale cross-project list would hold).
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([
        ...CONVERSATIONS_BY_PROJECT[SUDSY],
        ...CONVERSATIONS_BY_PROJECT[HOME],
        // The fixture rows carry only the fields these tests read
        // (id / projectId / title); the store treats rows opaquely.
      ] as never);
      st.selectConversation("conv-a1");
    });
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBeNull();
  });
});
