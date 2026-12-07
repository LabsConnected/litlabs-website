import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import LeadsTool from "./LeadsTool";
import type { BusinessLeadInboxItem } from "@/lib/business-operations/types";

/**
 * LeadsTool — the Studio Leads inbox.
 *
 * The tool renders exactly what GET /api/business/leads returns for the
 * signed-in owner: a newest-first list (name, contact, service, source
 * site, received time, New badge on fresh submissions) and a detail
 * view with the full message and every submitted field. Tenant
 * isolation itself is proven at the endpoint and data layers
 * (route.test.ts, lead-inbox.test.ts); here the fetch is stubbed.
 */

function makeLead(overrides: Partial<BusinessLeadInboxItem>): BusinessLeadInboxItem {
  return {
    id: "lead_1",
    owner_id: "owner_a",
    name: "QA Delivery Test",
    email: "qa-test@example.com",
    phone: "616-555-0142",
    source: "site_form",
    status: "new",
    notes: null,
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
    created_at: "2026-12-05T18:39:00.000Z",
    updated_at: "2026-12-05T18:39:00.000Z",
    serviceRequested: "Free Roof Inspection",
    siteName: "QA Test Roofing",
    sitePage: "/",
    formName: "Quote form",
    ...overrides,
  };
}

function stubFetch(body: unknown, ok = true, status = 200) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok,
      status,
      json: async () => body,
    })),
  );
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("LeadsTool", () => {
  it("renders the owner's leads with contact, service, source site and New badge", async () => {
    stubFetch({ ok: true, data: [makeLead({})] });
    render(<LeadsTool />);

    const row = await screen.findByTestId("lead-row-lead_1");
    expect(row).toHaveTextContent("QA Delivery Test");
    expect(row).toHaveTextContent("qa-test@example.com");
    expect(row).toHaveTextContent("616-555-0142");
    expect(row).toHaveTextContent("Free Roof Inspection");
    expect(row).toHaveTextContent("QA Test Roofing");
    expect(row).toHaveTextContent("New");
    expect(screen.getByText("1 new")).toBeInTheDocument();
  });

  it("opens the detail view with the full message and every submitted field", async () => {
    stubFetch({ ok: true, data: [makeLead({})] });
    render(<LeadsTool />);

    fireEvent.click(await screen.findByTestId("lead-row-lead_1"));

    const detail = await screen.findByTestId("lead-detail");
    expect(detail).toHaveTextContent("Staging form delivery verification Dec 5");
    expect(detail).toHaveTextContent("All submitted fields");
    expect(detail).toHaveTextContent("service:");
    expect(detail).toHaveTextContent("Free Roof Inspection");
    expect(detail).toHaveTextContent("Quote form");
  });

  it("shows the plain empty state when the owner has no leads", async () => {
    stubFetch({ ok: true, data: [] });
    render(<LeadsTool />);

    const empty = await screen.findByTestId("leads-empty");
    expect(empty).toHaveTextContent("No leads yet.");
    expect(empty).toHaveTextContent(/submits a form on one of your published sites/);
  });

  it("shows an error state with a retry when the load fails", async () => {
    stubFetch({ ok: false, error: "Service temporarily unavailable" }, false, 503);
    render(<LeadsTool />);

    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
    expect(screen.getByText("Service temporarily unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("does not badge a lead that has moved past new", async () => {
    stubFetch({
      ok: true,
      data: [makeLead({ id: "lead_2", status: "contacted" })],
    });
    render(<LeadsTool />);

    const row = await screen.findByTestId("lead-row-lead_2");
    expect(row).toHaveTextContent("Contacted");
    expect(within(row).queryByText("New")).not.toBeInTheDocument();
    expect(screen.queryByText("1 new")).not.toBeInTheDocument();
  });
});
