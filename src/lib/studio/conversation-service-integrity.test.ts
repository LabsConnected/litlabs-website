// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Conversation integrity — false-success and dedupe-race contract.
 *
 * The actor-scoped RPCs report "no row matched" WITHOUT an error:
 * brain_update_conversation returns an empty set (data null after
 * maybeSingle) and brain_update_message returns a row count of 0.
 * Callers that only check `error` report success for writes that
 * never landed — an archive that archived nothing, a completion
 * writeback onto a message that no longer matches, a project rebind
 * that left the conversation on the old project while the run
 * proceeded on the new one. These tests pin: no row = false.
 *
 * Dedupe: insertMessage check-then-insert races a concurrent send
 * with the same client_request_id; the unique index rejects the
 * loser with 23505. That is a duplicate, not a failure — the caller
 * must get the winner's row with duplicate=true.
 */

type RpcResult = { data: unknown; error: { code?: string; message: string } | null };

const rpcHandlers = new Map<string, Array<() => RpcResult>>();
let directUpdateRows: Array<Record<string, unknown>> = [];
let directInsertError: { code: string; message: string } | null = null;
const directSelectRows: Array<Record<string, unknown>> = [];

function queueRpc(fn: string, ...results: RpcResult[]) {
  rpcHandlers.set(fn, results.map((r) => () => r));
}

function makeDb() {
  return {
    rpc(fn: string) {
      const queue = rpcHandlers.get(fn);
      if (!queue || queue.length === 0) {
        // Pre-migration DB: function missing → handled=false → direct path.
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: `Could not find the function public.${fn}` },
        });
      }
      return Promise.resolve(queue.length > 1 ? queue.shift()!() : queue[0]());
    },
    from: () => {
      let mode: "select" | "insert" | "update" | null = null;
      const chain: Record<string, unknown> = {
        select() { mode = mode ?? "select"; return chain; },
        insert() { mode = "insert"; return chain; },
        update() { mode = "update"; return chain; },
        eq() { return chain; },
        is() { return chain; },
        order() { return chain; },
        limit() {
          return Promise.resolve({ data: directSelectRows, error: null });
        },
        single() {
          if (mode === "insert" && directInsertError) {
            return Promise.resolve({ data: null, error: directInsertError });
          }
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve: (value: { data: unknown; error: null }) => void) {
          resolve({ data: mode === "update" ? directUpdateRows : directSelectRows, error: null });
        },
      };
      return chain;
    },
  };
}

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: makeDb(),
}));

vi.mock("@/lib/studio/project-resolver", () => ({
  resolveProject: vi.fn(),
}));

import {
  archiveConversation,
  insertMessage,
  listMessages,
  touchStreamingMessage,
  updateConversationFields,
  updateMessageStatus,
} from "./conversation-service";

const MESSAGE_ROW = {
  id: "msg-winner",
  conversation_id: "conv-1",
  owner_id: "user-1",
  project_id: "proj-1",
  role: "user",
  agent_slug: null,
  agent_mode: null,
  agent_instance_id: null,
  content: "same request",
  status: "completed",
  parent_message_id: null,
  regeneration_of_message_id: null,
  client_request_id: "req-race-1",
  sources: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

beforeEach(() => {
  rpcHandlers.clear();
  directUpdateRows = [];
  directInsertError = null;
  directSelectRows.length = 0;
});

describe("false success — RPC no-row results", () => {
  it("updateMessageStatus is false when brain_update_message updates 0 rows", async () => {
    queueRpc("brain_update_message", { data: 0, error: null });
    await expect(updateMessageStatus("msg-1", "user-1", "completed", "done")).resolves.toBe(false);
  });

  it("updateMessageStatus is true when 1 row updates", async () => {
    queueRpc("brain_update_message", { data: 1, error: null });
    await expect(updateMessageStatus("msg-1", "user-1", "completed", "done")).resolves.toBe(true);
  });

  it("touchStreamingMessage is false when the heartbeat matches no streaming row", async () => {
    queueRpc("brain_update_message", { data: 0, error: null });
    await expect(touchStreamingMessage("msg-1", "user-1")).resolves.toBe(false);
  });

  it("archiveConversation is false when no conversation row matches", async () => {
    queueRpc("brain_update_conversation", { data: null, error: null });
    await expect(archiveConversation("conv-1", "user-1")).resolves.toBe(false);
  });

  it("updateConversationFields is false on revision mismatch (empty set, no error)", async () => {
    queueRpc("brain_update_conversation", { data: null, error: null });
    await expect(
      updateConversationFields({ rpc: makeDb().rpc }, "conv-1", "user-1", { project_id: "proj-2" }),
    ).resolves.toBe(false);
  });

  it("updateConversationFields is true when a row comes back", async () => {
    queueRpc("brain_update_conversation", { data: { id: "conv-1" }, error: null });
    await expect(
      updateConversationFields({ rpc: makeDb().rpc }, "conv-1", "user-1", { project_id: "proj-2" }),
    ).resolves.toBe(true);
  });
});

describe("false success — direct fallback path", () => {
  it("updateMessageStatus is false when the update matches no rows", async () => {
    directUpdateRows = [];
    await expect(updateMessageStatus("msg-1", "user-1", "completed", "done")).resolves.toBe(false);
  });

  it("updateMessageStatus is true when the update returns the row", async () => {
    directUpdateRows = [{ id: "msg-1" }];
    await expect(updateMessageStatus("msg-1", "user-1", "completed", "done")).resolves.toBe(true);
  });

  it("archiveConversation is false when the update matches no rows", async () => {
    directUpdateRows = [];
    await expect(archiveConversation("conv-1", "user-1")).resolves.toBe(false);
  });
});

describe("dedupe race — unique violation resolves to the winner", () => {
  it("RPC insert 23505 returns duplicate=true with the existing row", async () => {
    queueRpc(
      "brain_get_message_by_client_request",
      { data: null, error: null },
      { data: MESSAGE_ROW, error: null },
    );
    queueRpc("brain_insert_message", {
      data: null,
      error: { code: "23505", message: "duplicate key value violates unique constraint" },
    });
    const result = await insertMessage({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "proj-1",
      role: "user",
      content: "same request",
      status: "completed",
      clientRequestId: "req-race-1",
    });
    expect(result.duplicate).toBe(true);
    expect(result.message?.id).toBe("msg-winner");
    expect(result.error).toBeUndefined();
  });

  it("direct insert 23505 returns duplicate=true with the existing row", async () => {
    directInsertError = { code: "23505", message: "duplicate key value violates unique constraint" };
    // Pre-check select sees nothing (winner not yet visible); the
    // post-violation re-check sees the winner.
    let limitCalls = 0;
    const originalLength = directSelectRows.length;
    void originalLength;
    const resultPromise = insertMessage({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "proj-1",
      role: "user",
      content: "same request",
      status: "completed",
      clientRequestId: "req-race-1",
    });
    // The fake's limit() reads directSelectRows at call time; seed the
    // winner after the pre-check has run.
    queueMicrotask(() => {
      limitCalls++;
      directSelectRows.push(MESSAGE_ROW);
    });
    const result = await resultPromise;
    expect(limitCalls).toBeGreaterThan(0);
    expect(result.duplicate).toBe(true);
    expect(result.message?.id).toBe("msg-winner");
  });

  it("a non-duplicate insert error still fails plainly", async () => {
    queueRpc("brain_get_message_by_client_request", { data: null, error: null });
    queueRpc("brain_insert_message", {
      data: null,
      error: { code: "42501", message: "cross-tenant write denied" },
    });
    const result = await insertMessage({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "proj-1",
      role: "user",
      content: "nope",
      status: "completed",
      clientRequestId: "req-denied",
    });
    expect(result.duplicate).toBe(false);
    expect(result.message).toBeNull();
    expect(result.error).toContain("cross-tenant");
  });
});

describe("stored sources integrity", () => {
  it("dedupes stored sources, drops non-http urls, caps at five", async () => {
    queueRpc("brain_list_messages", {
      data: [
        {
          ...MESSAGE_ROW,
          id: "msg-src",
          role: "assistant",
          sources: [
            { title: "Official", url: "https://www.bestbuy.com/store/muskegon" },
            { title: "Official dupe", url: "https://www.bestbuy.com/store/muskegon/?utm_source=chat" },
            { title: "Script", url: "javascript:alert(1)" },
            { title: "Two", url: "https://example.org/2" },
            { title: "Three", url: "https://example.org/3" },
            { title: "Four", url: "https://example.org/4" },
            { title: "Five", url: "https://example.org/5" },
            { title: "Six", url: "https://example.org/6" },
          ],
        },
      ],
      error: null,
    });
    const listed = await listMessages("conv-1", "user-1");
    expect(listed[0].sources?.map((s) => s.title)).toEqual([
      "Official",
      "Two",
      "Three",
      "Four",
      "Five",
    ]);
  });
});
