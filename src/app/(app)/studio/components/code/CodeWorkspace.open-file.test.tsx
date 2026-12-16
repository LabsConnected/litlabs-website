import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { STUDIO_EVENT_OPEN_FILE } from "@/lib/canvas/panel-actions";
import { CodeWorkspace } from "./CodeWorkspace";

/**
 * Panel linking (board B3): the Code workspace answers the same
 * studio:open-file event the Files panel dispatches when a file is
 * opened there, surfacing the file as an editor tab through the
 * existing openFile path. Events for other projects are ignored.
 */

const mockGetToken = vi.hoisted(() => vi.fn().mockResolvedValue("test-token"));
vi.mock("@/hooks/useClerkAuth", () => ({
  // Stable getToken identity: a fresh vi.fn() per render changes
  // authHeaders/requestJson/loadDirectory identities every render,
  // retriggering load effects in an unbounded fetch/render loop
  // that OOMs the CI worker (zero tests failed, heap exhausted).
  useClerkAuth: () => ({ getToken: mockGetToken }),
}));

vi.mock("next/dynamic", async () => {
  const React = await import("react");
  return {
    default: (loader: () => Promise<unknown>) => {
      const Lazy = React.lazy(() =>
        loader().then((resolved) => {
          const mod = resolved as Record<string, unknown>;
          const Comp = (
            typeof resolved === "function" ? resolved : (mod.default ?? Object.values(mod)[0])
          ) as React.ComponentType<Record<string, unknown>>;
          return { default: Comp };
        }),
      );
      return function DynamicPassthrough(props: Record<string, unknown>) {
        return React.createElement(
          React.Suspense,
          { fallback: null },
          React.createElement(Lazy, props),
        );
      };
    },
  };
});

vi.mock("@monaco-editor/react", () => ({
  default: () => <div data-testid="monaco-editor" />,
}));
vi.mock("@/lib/monaco/setup", () => ({ configureBundledMonaco: () => {} }));
vi.mock("../StudioPreviewPanel", () => ({
  default: () => <div data-testid="studio-preview-panel" />,
}));
vi.mock("../StudioFilePreview", () => ({
  StudioFilePreview: () => <div data-testid="studio-file-preview" />,
}));

function mockFilesFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/files?path=")) {
      return new Response(
        JSON.stringify({ entries: [{ name: "index.html", type: "file", size: 12 }] }),
        { status: 200 },
      );
    }
    if (url.endsWith("/files") && init?.method === "POST") {
      return new Response(JSON.stringify({ content: "<h1>hi</h1>" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
}

function countReadCalls(fetchMock: ReturnType<typeof mockFilesFetch>, path = "index.html") {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      String(url).endsWith("/files") &&
      typeof init?.body === "string" &&
      init.body.includes('"action":"read"') &&
      init.body.includes(path),
  ).length;
}

describe("CodeWorkspace — studio:open-file linking (B3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("opens the file as an editor tab when the Files panel dispatches open-file", async () => {
    const fetchMock = mockFilesFetch();
    render(
      <CodeWorkspace
        projectId="project-1"
        repositoryName="owner/repo"
        branch="main"
        workspaceStatus="ready"
        writeAccess
      />,
    );

    // The tree loads and index.html auto-opens (never blank
    // "No file open" when the project has files, Larry 2026-12-13).
    await screen.findByText("index.html");
    await waitFor(() => expect(screen.queryByText("No file open")).toBeNull());
    const readsBefore = countReadCalls(fetchMock);
    expect(readsBefore).toBeGreaterThanOrEqual(1);

    fireEvent(
      window,
      new CustomEvent(STUDIO_EVENT_OPEN_FILE, {
        detail: { projectId: "project-1", path: "notes.txt", source: "files-panel" },
      }),
    );

    // The Files-panel event issues a fresh read through openFile.
    await waitFor(() => expect(countReadCalls(fetchMock, "notes.txt")).toBeGreaterThanOrEqual(1));
  });

  it("empty clean-start project: no phantom index auto-open and no 3s files polling loop", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/files?path=")) {
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      render(
        <CodeWorkspace
          projectId="empty-project"
          repositoryName={null}
          branch={null}
          workspaceStatus="ready"
          writeAccess
        />,
      );
      // Flush the initial directory load (microtasks only).
      await act(async () => {});
      await act(async () => {});
      const listCalls = () =>
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/files?path=")).length;
      const settled = listCalls();
      expect(settled).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("No file open")).toBeTruthy();
      // 30s of timers: a settled empty root must not re-poll.
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(listCalls()).toBe(settled);
      expect(countReadCalls(fetchMock as never)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores open-file events for other projects", async () => {
    const fetchMock = mockFilesFetch();
    render(
      <CodeWorkspace
        projectId="project-1"
        repositoryName="owner/repo"
        branch="main"
        workspaceStatus="ready"
        writeAccess
      />,
    );

    // index.html auto-opens on load; settle before counting reads.
    await screen.findByText("index.html");
    await waitFor(() => expect(screen.queryByText("No file open")).toBeNull());
    const readsBefore = countReadCalls(fetchMock);

    fireEvent(
      window,
      new CustomEvent(STUDIO_EVENT_OPEN_FILE, {
        detail: { projectId: "another-project", path: "index.html" },
      }),
    );

    // No new read is issued for another project's event.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("No file open")).toBeNull();
    expect(countReadCalls(fetchMock)).toBe(readsBefore);
  });
});

describe("CodeWorkspace — actual-file auto-open preference", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("opens src/app/page.tsx for a Next.js repo instead of .env.example", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/files?path=.")) {
        return new Response(
          JSON.stringify({
            entries: [
              { name: ".env.example", type: "file", size: 10 },
              { name: "src", type: "folder" },
            ],
            source: "github-fallback",
            readOnly: true,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/files?path=src%2Fapp")) {
        return new Response(
          JSON.stringify({
            entries: [{ name: "page.tsx", type: "file", size: 20 }],
            source: "github-fallback",
            readOnly: true,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/files") && init?.method === "POST") {
        return new Response(JSON.stringify({ content: "export default function Page() {}" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(
      <CodeWorkspace
        projectId="project-1"
        repositoryName="LabsConnected/litlabs-website"
        branch="main"
        workspaceStatus="ready"
        writeAccess
      />,
    );

    await waitFor(() =>
      expect(countReadCalls(fetchMock, "src/app/page.tsx")).toBeGreaterThanOrEqual(1),
    );
    expect(countReadCalls(fetchMock, ".env.example")).toBe(0);
    expect(
      (await screen.findByTestId("code-readonly-fallback-notice")).textContent,
    ).toContain("showing your actual project files read-only");
    await waitFor(() => expect(screen.queryByText("No file open")).toBeNull());
  });
});
