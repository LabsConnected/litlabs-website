// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Verdict persistence (builder bounded package item 4): mapMessage
 * must surface a stored tool_activity jsonb column as toolActivity,
 * sanitized — and degrade to null when the additive column is
 * absent or malformed, so the messages GET read-back from the
 * action run's durable build_result events owns the verdict.
 */

const storedRows: Record<string, unknown>[] = [];

function makeDb() {
  return {
    from: () => {
      const filters: Array<[string, unknown]> = [];
      const chain: Record<string, unknown> = {
        select() { return chain; },
        eq(col: string, val: unknown) { filters.push([col, val]); return chain; },
        order() { return chain; },
        limit() {
          const rows = storedRows.filter((r) => filters.every(([c, v]) => r[c] === v));
          return Promise.resolve({ data: rows, error: null });
        },
      };
      return chain;
    },
  };
}

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: makeDb(),
}));

import { listMessages } from "./conversation-service";

function row(extra: Record<string, unknown>) {
  return {
    id: "m2",
    conversation_id: "conv-1",
    owner_id: "user-1",
    project_id: "proj-1",
    role: "assistant",
    agent_slug: "litt",
    agent_mode: "builder",
    agent_instance_id: null,
    content: "Done.",
    status: "completed",
    parent_message_id: null,
    regeneration_of_message_id: null,
    client_request_id: null,
    created_at: "2026-12-24T21:14:02.000Z",
    updated_at: "2026-12-24T21:16:00.000Z",
    ...extra,
  };
}

describe("listMessages toolActivity mapping", () => {
  beforeEach(() => {
    storedRows.length = 0;
  });

  it("maps stored tool_activity verdicts through", async () => {
    storedRows.push(
      row({
        tool_activity: [
          { toolId: "Completeness", success: false, summary: "Completeness: failed" },
          { toolId: "Layout", success: true, summary: "Layout: passed" },
        ],
      }),
    );
    const messages = await listMessages("conv-1", "user-1");
    expect(messages[0].toolActivity).toEqual([
      { toolId: "Completeness", success: false, summary: "Completeness: failed" },
      { toolId: "Layout", success: true, summary: "Layout: passed" },
    ]);
  });

  it("degrades to null when the column is absent (pre-migration row)", async () => {
    storedRows.push(row({}));
    const messages = await listMessages("conv-1", "user-1");
    expect(messages[0].toolActivity).toBeNull();
  });

  it("drops malformed records instead of faking a verdict", async () => {
    storedRows.push(
      row({
        tool_activity: [
          { toolId: "Completeness", success: "no", summary: "Completeness: failed" },
          { success: false, summary: "no tool" },
          "garbage",
          null,
        ],
      }),
    );
    const messages = await listMessages("conv-1", "user-1");
    expect(messages[0].toolActivity).toEqual([
      { toolId: "Completeness", summary: "Completeness: failed" },
    ]);
  });
});
