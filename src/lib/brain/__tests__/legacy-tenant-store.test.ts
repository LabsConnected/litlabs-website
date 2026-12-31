import { describe, it, expect, vi } from "vitest";
import {
  callLegacyRpc,
  legacyListMemories,
  legacyGetMemory,
  legacyListKnowledge,
  legacyListConversations,
  legacyListMessages,
  legacyGetConversation,
  legacyGetMessage,
  legacyUpdateConversation,
} from "../legacy-tenant-store";
import { KnowledgeService } from "@/lib/litt-intelligence/knowledge-service";
import { updateConversationFields } from "@/lib/studio/conversation-service";

const MISSING = { code: "PGRST202", message: "Could not find the function public.brain_list_memories in the schema cache" };
const DENIED = { code: "42501", message: "permission denied for function brain_list_memories" };

describe("legacy RPC fallback contract", () => {
  it("returns handled=false only for a genuinely missing RPC (compatibility fallback)", async () => {
    for (const error of [MISSING, { code: "42883", message: "function does not exist" }]) {
      const client = { rpc: vi.fn().mockResolvedValue({ data: null, error }) };
      const r = await callLegacyRpc(client, "brain_list_memories", { p_actor: "user_a" });
      expect(r.handled).toBe(false);
      expect(r.error).toEqual(error);
    }
  });

  it("returns handled=false when the client has no rpc() or rpc() returns undefined (unit-test fakes)", async () => {
    expect((await callLegacyRpc({}, "brain_list_memories", {})).handled).toBe(false);
    expect((await callLegacyRpc({ rpc: vi.fn().mockResolvedValue(undefined) }, "brain_list_memories", {})).handled).toBe(false);
  });

  it("fails closed on authorization errors, even if they look like a missing RPC", async () => {
    for (const error of [
      DENIED,
      { code: "28000", message: "not authorized" },
      { code: "PGRST301", message: "JWT expired" },
      { message: "cross-tenant write denied on memories" },
      { message: "tenant scope required for memories" },
      { code: "PGRST202", message: "permission denied for function" },
    ]) {
      const client = { rpc: vi.fn().mockResolvedValue({ data: null, error }) };
      const r = await callLegacyRpc(client, "brain_list_memories", { p_actor: "user_a" });
      expect(r.handled).toBe(true);
      expect(r.data).toBeNull();
      expect(r.error).toEqual(error);
    }
  });

  it("fails closed when rpc() throws", async () => {
    const client = { rpc: vi.fn().mockRejectedValue(new Error("network down")) };
    const r = await callLegacyRpc(client, "brain_list_memories", { p_actor: "user_a" });
    expect(r.handled).toBe(true);
    expect(r.error?.message).toContain("network down");
  });

  it("handles a successful RPC result and single-row maybeSingle()", async () => {
    const row = { id: "m1", owner_id: "user_a" };
    const single = { maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }) };
    const client = { rpc: vi.fn().mockReturnValue(single) };
    const r = await callLegacyRpc(client, "brain_get_memory", { p_actor: "user_a", p_id: "m1" }, { single: true });
    expect(r).toEqual({ handled: true, data: row, error: null });
  });
});

describe("legacy wrappers pass actor and scope filters", () => {
  it("scopes memory list by actor, project, scope, query, superseded flag and limit", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    await legacyListMemories({ rpc }, "user_a", {
      projectId: "11111111-1111-1111-1111-111111111111",
      scope: "profile",
      query: "alpha",
      includeSuperseded: true,
      limit: 7,
    });
    expect(rpc).toHaveBeenCalledWith("brain_list_memories", expect.objectContaining({
      p_actor: "user_a",
      p_project_id: "11111111-1111-1111-1111-111111111111",
      p_scope: "profile",
      p_query: "alpha",
      p_include_superseded: true,
      p_limit: 7,
    }));
  });

  it("scopes memory get and knowledge list by actor and filters", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    await legacyGetMemory({ rpc }, "user_b", "m1");
    await legacyListKnowledge({ rpc }, "user_b", {
      projectId: "proj_k",
      category: "decision",
      verificationStatus: "verified",
      excludeSuperseded: true,
      limit: 15,
    });
    expect(rpc).toHaveBeenNthCalledWith(1, "brain_get_memory", { p_actor: "user_b", p_id: "m1" });
    expect(rpc).toHaveBeenNthCalledWith(2, "brain_list_knowledge", expect.objectContaining({
      p_actor: "user_b",
      p_project_id: "proj_k",
      p_category: "decision",
      p_verification_status: "verified",
      p_limit: 15,
    }));
  });

  it("scopes conversation and message reads by actor", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    const conv = "22222222-2222-2222-2222-222222222222";
    await legacyListConversations({ rpc }, "user_a", { projectId: conv, limit: 25 });
    await legacyGetConversation({ rpc }, "user_a", conv);
    await legacyListMessages({ rpc }, "user_a", conv, 50);
    await legacyGetMessage({ rpc }, "user_a", "msg-1");
    expect(rpc).toHaveBeenNthCalledWith(1, "brain_list_conversations", expect.objectContaining({
      p_actor: "user_a", p_project_id: conv, p_limit: 25,
    }));
    expect(rpc).toHaveBeenNthCalledWith(2, "brain_get_conversation", { p_actor: "user_a", p_id: conv });
    expect(rpc).toHaveBeenNthCalledWith(3, "brain_list_messages", expect.objectContaining({
      p_actor: "user_a", p_conversation_id: conv, p_limit: 50,
    }));
    expect(rpc).toHaveBeenNthCalledWith(4, "brain_get_message", { p_actor: "user_a", p_id: "msg-1" });
  });

  it("sends expected revision and actor on conversation update", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    await legacyUpdateConversation({ rpc }, "user_a", "conv-1", { title: "x", revision: 3 }, { expectedRevision: 2 });
    expect(rpc).toHaveBeenCalledWith("brain_update_conversation", expect.objectContaining({
      p_actor: "user_a",
      p_id: "conv-1",
      p_patch: { title: "x", revision: 3 },
      p_expected_revision: 2,
    }));
  });
});

describe("service paths fail closed on authorization errors and fall back only when RPC is missing", () => {
  it("KnowledgeService.search fails closed on tenant denial and never touches the table", async () => {
    const from = vi.fn();
    const client = { rpc: vi.fn().mockResolvedValue({ data: null, error: DENIED }), from };
    const svc = new KnowledgeService(client as any);
    await expect(svc.search("user_b", "proj_k")).rejects.toThrow(/permission denied/);
    expect(from).not.toHaveBeenCalled();
  });

  it("KnowledgeService.get returns null on tenant denial without a direct fallback", async () => {
    const from = vi.fn();
    const client = { rpc: vi.fn().mockResolvedValue({ data: null, error: DENIED }), from };
    const svc = new KnowledgeService(client as any);
    await expect(svc.get("k-a1", "user_b")).resolves.toBeNull();
    expect(from).not.toHaveBeenCalled();
  });

  it("KnowledgeService.search falls back to the owner-filtered table read when the RPC is missing", async () => {
    const calls: string[] = [];
    const chain: any = {
      select: () => chain,
      eq: (col: string, val: string) => { calls.push(`eq:${col}=${val}`); return chain; },
      neq: (col: string, val: string) => { calls.push(`neq:${col}=${val}`); return chain; },
      order: () => chain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };
    const from = vi.fn(() => chain);
    const client = { rpc: vi.fn().mockResolvedValue({ data: null, error: MISSING }), from };
    const svc = new KnowledgeService(client as any);
    await expect(svc.search("user_a", "proj_k")).resolves.toEqual([]);
    expect(from).toHaveBeenCalledWith("project_knowledge");
    expect(calls).toContain("eq:owner_id=user_a");
    expect(calls).toContain("eq:project_id=proj_k");
  });

  it("updateConversationFields fails closed on tenant denial and never calls from()", async () => {
    const from = vi.fn();
    const client = { rpc: vi.fn().mockResolvedValue({ data: null, error: DENIED }), from };
    const ok = await updateConversationFields(client, "conv-1", "user_b", { title: "hack" });
    expect(ok).toBe(false);
    expect(from).not.toHaveBeenCalled();
  });

  it("updateConversationFields falls back with owner and revision filters when the RPC is missing", async () => {
    const eqs: string[] = [];
    const chain: any = {
      update: () => chain,
      eq: (col: string, val: unknown) => { eqs.push(`${col}=${val}`); return chain; },
      // PostgREST .update().select("id") returns updated rows; the
      // service requires a row back (no row = false success).
      select: () => chain,
      then: (resolve: (value: { data: Array<{ id: string }>; error: null }) => unknown) =>
        resolve({ data: [{ id: "conv-1" }], error: null }),
    };
    const from = vi.fn(() => chain);
    const client = { rpc: vi.fn().mockResolvedValue({ data: null, error: MISSING }), from };
    const ok = await updateConversationFields(client, "conv-1", "user_a", { title: "ok" }, { expectedRevision: 2 });
    expect(ok).toBe(true);
    expect(from).toHaveBeenCalledWith("studio_conversations");
    expect(eqs).toContain("id=conv-1");
    expect(eqs).toContain("owner_id=user_a");
    expect(eqs).toContain("revision=2");
  });
});
