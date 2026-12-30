import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  debitKeys: [] as string[],
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        const id = String(row.id);
        if (db.rows.has(id)) return { error: { code: "23505", message: "duplicate key" } };
        db.rows.set(id, row);
        return { error: null };
      },
    }),
    rpc: async (_name: string, args: Record<string, unknown>) => {
      db.debitKeys.push(String(args.p_idempotency_key));
      return { data: [{ success: true, remaining: 90 }], error: null };
    },
  }),
}));
vi.mock("../litt-code.js", () => ({
  streamModelForRemoteClient: async (_m: unknown, _t: unknown, onEvent: (e: unknown) => void) => {
    onEvent({ type: "meta", provider: "openrouter", model: "test-model" });
    onEvent({ type: "done", model: "test-model", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  },
}));
vi.mock("../command-registry.js", () => ({ redactSecrets: (s: string) => s }));

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

import { getBillingClient, type BillingIdentity } from "../billing";
import { handleModelRequest, type ModelRequestPayload } from "../model-relay";

const identity: BillingIdentity = { internalUserId: "user-1", clerkId: "clerk-1", planId: "creator" };
const usage = { identity, runId: "run-1", provider: "openrouter", model: "m", promptTokens: 10, completionTokens: 5, totalTokens: 15 };

describe("terminal-server usage billing keys", () => {
  beforeEach(() => {
    db.rows.clear();
    db.debitKeys = [];
  });

  it("records a retried run once and reports the replay", async () => {
    const client = getBillingClient();
    expect(await client.recordUsage(usage)).toMatchObject({ debited: true, replayed: false });
    expect(await client.recordUsage(usage)).toMatchObject({ debited: true, replayed: true });
    expect(db.rows.size).toBe(1);
  });

  it("records different runs separately", async () => {
    const client = getBillingClient();
    await client.recordUsage(usage);
    await client.recordUsage({ ...usage, runId: "run-2" });
    expect(db.rows.size).toBe(2);
  });

  it("bills each relayed model call under its own server-issued key", async () => {
    vi.spyOn(getBillingClient(), "authorize").mockResolvedValue({ ok: true, identity, billingExempt: false });
    const payload = { requestId: "same-id", model: "test-model", messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequestPayload;
    const events: unknown[] = [];
    for (let i = 0; i < 2; i++) await handleModelRequest("clerk-1", payload, (e) => events.push(e), new Map());

    expect(new Set(db.debitKeys).size).toBe(2);
    expect(db.debitKeys.join()).not.toContain("same-id");
    expect(db.rows.size).toBe(2);
    // The client still sees its own correlation ID.
    expect(events.every((e) => (e as { requestId: string }).requestId === "same-id")).toBe(true);
  });
});
