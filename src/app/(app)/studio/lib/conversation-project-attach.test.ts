import { describe, expect, it } from "vitest";
import type { Conversation } from "@/lib/studio/types";
import type { ChatMessage } from "../stores/useConversationStore";
import {
  conversationBuildProjectId,
  conversationHasBuildEvidence,
  type ConversationAttachState,
} from "./conversation-project-attach";

/**
 * Rerun #4 defect #1 (2026-12-18): after a successful build, Studio
 * showed "No project selected" because nothing pinned the built
 * conversation's project. The pin must fire only on real build
 * evidence in the selected conversation — plain chat must never
 * attach the blank minted project and collapse the clean entry.
 */

function conversation(id: string, projectId: string): Conversation {
  return {
    id,
    ownerId: "user-1",
    projectId,
    title: null,
    activeAgentSlug: "litt",
    activeAgentMode: "build",
    agentInstanceId: null,
  } as unknown as Conversation;
}

function message(execution: ChatMessage["execution"]): ChatMessage {
  return {
    id: `msg-${Math.random()}`,
    role: "assistant",
    content: "",
    agentSlug: null,
    agentMode: null,
    status: "completed",
    createdAt: new Date().toISOString(),
    parentMessageId: null,
    regenerationOfMessageId: null,
    execution,
  } as ChatMessage;
}

function state(
  messages: ChatMessage[],
  overrides: Partial<ConversationAttachState> = {},
): ConversationAttachState {
  return {
    conversations: [conversation("conv-1", "proj-built")],
    selectedConversationId: "conv-1",
    messagesByConversationId: { "conv-1": messages },
    ...overrides,
  };
}

const NO_CURRENT = { urlProjectId: null, resolvedProjectId: null };

describe("conversationHasBuildEvidence", () => {
  it("is true when the workspace changed", () => {
    expect(
      conversationHasBuildEvidence([
        message({
          mode: "build",
          toolCalls: [],
          workspaceChange: { status: "changed" },
        }),
      ]),
    ).toBe(true);
  });

  it("is true on a successful mutating tool call", () => {
    expect(
      conversationHasBuildEvidence([
        message({
          mode: "build",
          toolCalls: [{ toolId: "files.write", success: true, mutating: true }],
        }),
      ]),
    ).toBe(true);
  });

  it("is false for reads, failed writes, and plain chat", () => {
    expect(
      conversationHasBuildEvidence([
        message({
          mode: "build",
          toolCalls: [
            { toolId: "files.read", success: true, mutating: false },
            { toolId: "files.write", success: false, mutating: true },
          ],
          workspaceChange: { status: "unchanged" },
        }),
        message(null),
      ]),
    ).toBe(false);
  });
});

describe("conversationBuildProjectId", () => {
  it("returns the built project once build evidence lands", () => {
    const s = state([
      message({
        mode: "build",
        toolCalls: [],
        workspaceChange: { status: "changed" },
      }),
    ]);
    expect(conversationBuildProjectId(s, NO_CURRENT)).toBe("proj-built");
  });

  it("returns null before any build evidence (plain chat stays unattached)", () => {
    const s = state([message(null)]);
    expect(conversationBuildProjectId(s, NO_CURRENT)).toBeNull();
  });

  it("returns null when the project is already active or resolved", () => {
    const s = state([
      message({
        mode: "build",
        toolCalls: [],
        workspaceChange: { status: "changed" },
      }),
    ]);
    expect(
      conversationBuildProjectId(s, { urlProjectId: "proj-built", resolvedProjectId: null }),
    ).toBeNull();
    expect(
      conversationBuildProjectId(s, { urlProjectId: null, resolvedProjectId: "proj-built" }),
    ).toBeNull();
  });

  it("returns null with no selection or an unknown conversation", () => {
    const built = [
      message({
        mode: "build",
        toolCalls: [],
        workspaceChange: { status: "changed" },
      }),
    ];
    expect(
      conversationBuildProjectId(state(built, { selectedConversationId: null }), NO_CURRENT),
    ).toBeNull();
    expect(
      conversationBuildProjectId(state(built, { selectedConversationId: "conv-other" }), NO_CURRENT),
    ).toBeNull();
  });

  it("ignores build evidence in a different conversation", () => {
    const s = state([], {
      messagesByConversationId: {
        "conv-1": [message(null)],
        "conv-2": [
          message({
            mode: "build",
            toolCalls: [],
            workspaceChange: { status: "changed" },
          }),
        ],
      },
    });
    expect(conversationBuildProjectId(s, NO_CURRENT)).toBeNull();
  });
});
