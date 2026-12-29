// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Sources channel — persistence contract (Round 2 diagnosis, defect 2,
 * 2026-12-03). The web sources behind a chat answer persist on the
 * message row (jsonb `sources` column) so a reload renders the same
 * Sources list the live turn showed:
 *
 *   POST messages → insertMessage (sources on insert)
 *   → agent finalize → updateMessageStatus (sources on completion)
 *   → GET /messages → listMessages → mapMessage (sources field)
 *
 * The column lands via an additive migration; code must degrade
 * safely before it is applied — a 42703 (undefined column) on the
 * sources write retries WITHOUT sources so the status/content write
 * still lands, exactly like the agent_mode drift fallback.
 */

const storedRows: Record<string, unknown>[] = [];
const updatePayloads: Record<string, unknown>[] = [];
let sourcesColumnMissing = false;

function makeDb() {
  return {
    from: () => {
      const filters: Array<[string, unknown]> = [];
      let mode: "select" | "insert" | "update" | null = null;
      let inserted: Record<string, unknown> | null = null;
      let updateError: { code: string; message: string } | null = null;
      const chain: Record<string, unknown> = {
        select() { mode = mode ?? "select"; return chain; },
        insert(payload: Record<string, unknown>) {
          mode = "insert";
          inserted = {
            id: `msg-${storedRows.length + 1}`,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
            ...payload,
          };
          return chain;
        },
        update(payload: Record<string, unknown>) {
          mode = "update";
          updatePayloads.push(payload);
          updateError =
            sourcesColumnMissing && "sources" in payload
              ? { code: "42703", message: "column studio_conversation_messages.sources does not exist" }
              : null;
          return chain;
        },
        eq(col: string, val: unknown) { filters.push([col, val]); return chain; },
        order() { return chain; },
        limit() {
          if (mode === "insert") {
            return Promise.resolve({ data: inserted ? [inserted] : [], error: null });
          }
          const rows = storedRows.filter((r) => filters.every(([c, v]) => r[c] === v));
          return Promise.resolve({ data: rows, error: null });
        },
        single() {
          if (inserted) {
            storedRows.push(inserted);
            return Promise.resolve({ data: inserted, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        // updateMessageStatus awaits the chain itself; PostgREST
        // .update().select("id") returns the updated rows, and the
        // service now requires a row back (no row = false success).
        then(resolve: (value: { data: Array<{ id: string }> | null; error: typeof updateError }) => void) {
          resolve({ data: updateError ? null : [{ id: "msg-1" }], error: updateError });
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

import { insertMessage, listMessages, updateMessageStatus } from "./conversation-service";

const SOURCES = [
  { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
  { title: "France country profile", url: "https://example.org/france-profile" },
];

describe("message sources persistence", () => {
  beforeEach(() => {
    storedRows.length = 0;
    updatePayloads.length = 0;
    sourcesColumnMissing = false;
  });

  it("persists sources on insert and returns them on list", async () => {
    const { message } = await insertMessage({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "proj-1",
      role: "assistant",
      content: "The capital of France is Paris.",
      status: "completed",
      sources: SOURCES,
    });

    expect(message?.sources).toEqual(SOURCES);

    const listed = await listMessages("conv-1", "user-1");
    expect(listed).toHaveLength(1);
    expect(listed[0].sources).toEqual(SOURCES);
  });

  it("leaves sources null when the insert carries none", async () => {
    const { message } = await insertMessage({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "proj-1",
      role: "user",
      content: "hello",
      status: "completed",
    });

    expect(message?.sources ?? null).toBeNull();
    const listed = await listMessages("conv-1", "user-1");
    expect(listed[0].sources ?? null).toBeNull();
  });

  it("writes sources through updateMessageStatus when provided", async () => {
    const ok = await updateMessageStatus("msg-1", "user-1", "completed", "The capital of France is Paris.", SOURCES);
    expect(ok).toBe(true);
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0].sources).toEqual(SOURCES);
    expect(updatePayloads[0].status).toBe("completed");
    expect(updatePayloads[0].content).toBe("The capital of France is Paris.");
  });

  it("keeps the exact pre-sources update shape when no sources are passed", async () => {
    const ok = await updateMessageStatus("msg-1", "user-1", "completed", "Done.");
    expect(ok).toBe(true);
    expect(updatePayloads).toHaveLength(1);
    expect("sources" in updatePayloads[0]).toBe(false);
  });

  it("retries without sources on a 42703 so the completion write still lands pre-migration", async () => {
    sourcesColumnMissing = true;
    const ok = await updateMessageStatus("msg-1", "user-1", "completed", "The capital of France is Paris.", SOURCES);
    expect(ok).toBe(true);
    expect(updatePayloads).toHaveLength(2);
    expect(updatePayloads[0].sources).toEqual(SOURCES);
    expect("sources" in updatePayloads[1]).toBe(false);
    expect(updatePayloads[1].status).toBe("completed");
    expect(updatePayloads[1].content).toBe("The capital of France is Paris.");
  });

  it("drops malformed stored entries instead of breaking the message list", async () => {
    storedRows.push({
      id: "msg-x",
      conversation_id: "conv-1",
      owner_id: "user-1",
      project_id: "proj-1",
      role: "assistant",
      agent_slug: null,
      agent_mode: null,
      agent_instance_id: null,
      content: "answer",
      status: "completed",
      parent_message_id: null,
      regeneration_of_message_id: null,
      client_request_id: null,
      sources: [
        { title: "Good", url: "https://example.org/good" },
        { title: 42, url: "https://example.org/bad-title" },
        "junk",
        { title: "No URL" },
      ],
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });

    const listed = await listMessages("conv-1", "user-1");
    expect(listed).toHaveLength(1);
    expect(listed[0].sources).toEqual([{ title: "Good", url: "https://example.org/good" }]);
  });
});
