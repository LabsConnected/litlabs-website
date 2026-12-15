/**
 * Leads inbox read model — derivation + tenant isolation.
 *
 * listLeadsInbox feeds GET /api/business/leads and the Studio Leads
 * tool. These tests prove:
 *  - the inbox returns only the requesting owner's leads (the UI's
 *    data path inherits listLeads' owner_id filter);
 *  - the service-requested and site fields are derived from the
 *    submission metadata the form backend records server-side;
 *  - site-name resolution is fail-closed across tenants: a deployment
 *    or project owned by someone else NEVER surfaces its name in
 *    another owner's inbox.
 *
 * The Supabase stub honours `.eq()` filters the way PostgREST does, so
 * a dropped owner filter anywhere in the chain leaks rows and fails.
 *
 * Run: npx vitest run src/lib/business-operations/lead-inbox.test.ts
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

interface Row {
  [key: string]: unknown;
}

const { db } = vi.hoisted(() => ({
  db: {
    leads: [] as Row[],
    studioProjects: [] as Row[],
    projects: [] as Row[],
    deployments: new Map<string, Row>(),
  },
}));

vi.mock("@/lib/supabase", () => {
  class FakeQuery {
    private filters: Array<[string, unknown]> = [];
    private sort: { col: string; ascending: boolean } | null = null;

    constructor(private rows: Row[]) {}

    select() {
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push([col, val]);
      return this;
    }
    order(col: string, opts?: { ascending?: boolean }) {
      this.sort = { col, ascending: opts?.ascending ?? true };
      return this;
    }
    range() {
      return this;
    }
    private matches(row: Row): boolean {
      return this.filters.every(([col, val]) => row[col] === val);
    }
    async maybeSingle() {
      return { data: this.rows.find((r) => this.matches(r)) ?? null, error: null };
    }
    then(onFulfilled: (v: { data: Row[]; error: null }) => unknown) {
      let rows = this.rows.filter((r) => this.matches(r));
      if (this.sort) {
        const { col, ascending } = this.sort;
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      return Promise.resolve({ data: rows, error: null }).then(onFulfilled);
    }
  }
  return {
    supabaseAdmin: {
      from: (table: string) =>
        new FakeQuery(
          table === "business_leads"
            ? db.leads
            : table === "studio_projects"
              ? db.studioProjects
              : db.projects,
        ),
    },
  };
});

vi.mock("@/lib/deployments/deployment-store", () => ({
  supabaseDeploymentStore: {
    findById: async (id: string) => db.deployments.get(id) ?? null,
  },
}));

import { listLeadsInbox, leadServiceRequested } from "./lead-inbox";

const OWNER_A = "owner_a";
const OWNER_B = "owner_b";

function leadRow(overrides: Row): Row {
  return {
    id: "lead_x",
    owner_id: OWNER_A,
    name: "QA Delivery Test",
    email: "qa-test@example.com",
    phone: "616-555-0142",
    source: "site_form",
    status: "new",
    notes: null,
    metadata: {},
    created_at: "2026-12-05T18:39:00.000Z",
    updated_at: "2026-12-05T18:39:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  db.leads = [
    leadRow({
      id: "lead_a1",
      owner_id: OWNER_A,
      metadata: {
        deploymentId: "dep_a",
        formName: "Quote form",
        page: "/",
        fields: {
          name: "QA Delivery Test",
          email: "qa-test@example.com",
          phone: "616-555-0142",
          service: "Free Roof Inspection",
          message: "Staging form delivery verification Dec 5",
        },
      },
    }),
    leadRow({
      id: "lead_b1",
      owner_id: OWNER_B,
      name: "Bob",
      metadata: {
        deploymentId: "dep_b",
        fields: { service: "Gutter Cleaning" },
      },
    }),
  ];
  db.deployments = new Map([
    ["dep_a", { id: "dep_a", userId: OWNER_A, projectId: "proj_a" }],
    ["dep_b", { id: "dep_b", userId: OWNER_B, projectId: "proj_b" }],
  ]);
  db.studioProjects = [
    { id: "proj_a", user_id: OWNER_A, name: "QA Test Roofing" },
    { id: "proj_b", user_id: OWNER_B, name: "Bob's Roofing" },
  ];
  db.projects = [];
});

describe("listLeadsInbox tenant isolation", () => {
  it("returns only the requesting owner's leads", async () => {
    const res = await listLeadsInbox(OWNER_A);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    const items = res.data ?? [];
    expect(items.map((l) => l.id)).toEqual(["lead_a1"]);
    expect(items.some((l) => l.owner_id === OWNER_B)).toBe(false);
  });

  it("returns only the other owner's leads for the other owner", async () => {
    const res = await listLeadsInbox(OWNER_B);
    if (!res.ok) throw new Error(res.error);
    const items = res.data ?? [];
    expect(items.map((l) => l.id)).toEqual(["lead_b1"]);
    expect(items[0].siteName).toBe("Bob's Roofing");
  });

  it("never resolves another tenant's project name (deployment owned by B on A's lead)", async () => {
    // Corrupt/provenance-mismatched row: A's lead pointing at B's
    // deployment. The name must fail closed to null — B's project name
    // must not appear anywhere in A's inbox payload.
    db.leads = [
      leadRow({
        id: "lead_a_cross",
        owner_id: OWNER_A,
        metadata: { deploymentId: "dep_b", fields: { service: "Roof Repair" } },
      }),
    ];
    const res = await listLeadsInbox(OWNER_A);
    if (!res.ok) throw new Error(res.error);
    const items = res.data ?? [];
    expect(items).toHaveLength(1);
    expect(items[0].siteName).toBeNull();
    expect(JSON.stringify(items)).not.toContain("Bob's Roofing");
  });

  it("never resolves a project owned by another tenant even when the deployment is A's", async () => {
    db.deployments.set("dep_a", {
      id: "dep_a",
      userId: OWNER_A,
      projectId: "proj_b",
    });
    const res = await listLeadsInbox(OWNER_A);
    if (!res.ok) throw new Error(res.error);
    expect((res.data ?? [])[0].siteName).toBeNull();
  });
});

describe("listLeadsInbox derivation", () => {
  it("derives service, site name, page and form name from submission metadata", async () => {
    const res = await listLeadsInbox(OWNER_A);
    if (!res.ok) throw new Error(res.error);
    const item = (res.data ?? [])[0];
    expect(item.serviceRequested).toBe("Free Roof Inspection");
    expect(item.siteName).toBe("QA Test Roofing");
    expect(item.sitePage).toBe("/");
    expect(item.formName).toBe("Quote form");
  });

  it("leaves display fields null for a lead with no submission metadata", async () => {
    db.leads = [leadRow({ id: "lead_plain", owner_id: OWNER_A, metadata: {} })];
    const res = await listLeadsInbox(OWNER_A);
    if (!res.ok) throw new Error(res.error);
    const item = (res.data ?? [])[0];
    expect(item.serviceRequested).toBeNull();
    expect(item.siteName).toBeNull();
    expect(item.sitePage).toBeNull();
    expect(item.formName).toBeNull();
  });

  it("orders newest first", async () => {
    db.leads = [
      leadRow({ id: "lead_old", owner_id: OWNER_A, created_at: "2026-12-01T10:00:00.000Z" }),
      leadRow({ id: "lead_new", owner_id: OWNER_A, created_at: "2026-12-05T10:00:00.000Z" }),
    ];
    const res = await listLeadsInbox(OWNER_A);
    if (!res.ok) throw new Error(res.error);
    expect((res.data ?? []).map((l) => l.id)).toEqual(["lead_new", "lead_old"]);
  });
});

describe("leadServiceRequested", () => {
  it("finds the service under common field-key spellings", () => {
    expect(
      leadServiceRequested({ metadata: { fields: { service: "Roof Repair" } } }),
    ).toBe("Roof Repair");
    expect(
      leadServiceRequested({
        metadata: { fields: { "Service Requested": "New Roof" } },
      }),
    ).toBe("New Roof");
    expect(
      leadServiceRequested({
        metadata: { fields: { service_needed: "Gutters" } },
      }),
    ).toBe("Gutters");
  });

  it("returns null when no service-like field was submitted", () => {
    expect(
      leadServiceRequested({ metadata: { fields: { message: "Hello" } } }),
    ).toBeNull();
    expect(leadServiceRequested({ metadata: {} })).toBeNull();
  });
});
