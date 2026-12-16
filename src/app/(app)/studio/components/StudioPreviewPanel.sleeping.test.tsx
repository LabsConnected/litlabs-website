import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import StudioPreviewPanel from "./StudioPreviewPanel";
import { useExecutionStore } from "../stores/useExecutionStore";

const { mockGetToken } = vi.hoisted(() => ({
  mockGetToken: vi.fn().mockResolvedValue("test-token"),
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken: mockGetToken }),
}));

const HAS_CONTENT = { scaffolded: false, touched: true, starterContent: false };
const RAW_SLEPT =
  '{"status":"error","code":404,"message":"Application not found","request_id":"_Spweab6SFyFNH4q0_TJvA"}';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("StudioPreviewPanel — slept preview service", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    act(() => useExecutionStore.getState().reset());
  });

  it("shows plain asleep copy with Retry and never raw Railway JSON", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workspace-state")) return jsonResponse(HAS_CONTENT);
      if (url.includes("/preview")) {
        return jsonResponse({
          runtimeStatus: "failed",
          previewUrl: null,
          runtimeError: RAW_SLEPT,
          runtimeErrorCode: null,
          framework: "nextjs",
        });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <StudioPreviewPanel
        projectId="project-1"
        projectName="LabsConnected/litlabs-website"
        repositoryName="LabsConnected/litlabs-website"
        branch="main"
        workspaceStatus="ready"
        sourceKind="github"
        sourceStatus="ready"
      />,
    );

    expect(await screen.findByText("Preview service is asleep")).toBeInTheDocument();
    expect(screen.getByText(/Your files are safe\. Tap Retry/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Application not found");
    expect(document.body.textContent).not.toContain("request_id");
    expect(screen.queryByText("Preview failed to start")).toBeNull();

    const retry = screen.getByTestId("preview-prepare");
    expect(retry).toHaveTextContent("Retry");
    const callsBefore = fetchMock.mock.calls.length;
    fireEvent.click(retry);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));
    const retryCalls = fetchMock.mock.calls.slice(callsBefore);
    expect(
      retryCalls.every(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === "GET"),
    ).toBe(true);
  });
});
