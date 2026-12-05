/**
 * Lead tenant isolation — createLead / listLeads / updateLead.
 *
 * The platform form backend stores every generated-site submission in
 * `business_leads` under the site owner's id (resolved server-side
 * from the deployment record, never from a client claim). These tests
 * prove the isolation at the operations layer: the Supabase stub below
 * honours `.eq()` filters the way PostgREST does, so if any lead query
 * dropped its owner filter, another tenant's rows would leak into the
 * result and the test would fail.
 *
 * Run: npx vitest run src/lib/business-operations/leads-isolation.test.ts
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

interface LeadRow {
  id: string;
  owner_id: string;
  name: string;
  email: string | null;
  status: string;
  [key: string]: unknown;
}

const { table } = vi.hoisted(() => ({ table: { rows: [] as LeadRow[] } }));

vi.mock("@/lib/supabase", () => {
  class FakeQuery {
    private filters: Array<[string, unknown]> = [];
    private patch: Record<string, unknown> | null = null;
    private insertRow: Record<string, unknown> | null = null;

    insert(row: Record<string, unknown>) {
      this.insertRow = row;
      return this;
    }
    update(patch: Record<string, unknown>) {
      this.patch = patch;
      return this;
    }
    select() {
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push([col, val]);
      return this;
    }
    order() {
      return this;
    }
    range() {
      return this;
    }
    private matches(row: LeadRow): boolean {
      return this.filters.every(([col, val]) => row[col] === val);
    }
    async single() {
      if (this.insertRow) {
        const stored = {
          id: `lead_${table.rows.length + 1}`,
          status: "new",
          ...this.insertRow,
        } as LeadRow;
        table.rows.push(stored);
        return { data: stored, error: null };
      }
      return { data: null, error: null };
    }
    async maybeSingle() {
      const row = table.rows.find((r) => this.matches(r));
      if (!row) return { data: null, error: null };
      if (this.patch) Object.assign(row, this.patch);
      return { data: row, error: null };
    }
    // listLeads awaits the query builder directly.
    then(onFulfilled: (v: { data: LeadRow[]; error: null }) => unknown) {
      return Promise.resolve({
        data: table.rows.filter((r) => this.matches(r)),
        error: null,
      }).then(onFulfilled);
    }
  }
  return {
    supabaseAdmin: {
      from: () => new FakeQuery(),
    },
  };
});

import { createLead, listLeads, updateLead } from "./operations";

const OWNER_A = "owner_a";
const OWNER_B = "owner_b";

beforeEach(() => {
  table.rows = [
    { id: "lead_a1", owner_id: OWNER_A, name: "Ann", email: "ann@example.com", status: "new" },
    { id: "lead_b1", owner_id: OWNER_B, name: "Bob", email: "bob@example.com", status: "new" },
  ];
});

describe("lead tenant isolation", () => {
  it("createLead stamps the resolved owner id on the stored row", async () => {
    const res = await createLead(OWNER_A, {
      name: "New Lead",
      email: "lead@example.com",
      source: "site_form",
    });
    expect(res.ok).toBe(true);
    const stored = table.rows.find((r) => r.name === "New Lead");
    expect(stored?.owner_id).toBe(OWNER_A);
  });

  it("listLeads returns only the requesting owner's leads", async () => {
    const res = await listLeads(OWNER_A);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    const rows = res.data ?? [];
    expect(rows.map((r) => r.id)).toEqual(["lead_a1"]);
    expect(rows.some((r) => r.owner_id === OWNER_B)).toBe(false);
  });

  it("listLeads for the other owner returns only their leads", async () => {
    const res = await listLeads(OWNER_B);
    if (!res.ok) throw new Error(res.error);
    const rows = res.data ?? [];
    expect(rows.map((r) => r.id)).toEqual(["lead_b1"]);
  });

  it("updateLead cannot touch another owner's lead", async () => {
    const res = await updateLead(OWNER_B, "lead_a1", { status: "converted" });
    expect(res.ok).toBe(false);
    expect(table.rows.find((r) => r.id === "lead_a1")?.status).toBe("new");
  });
});
