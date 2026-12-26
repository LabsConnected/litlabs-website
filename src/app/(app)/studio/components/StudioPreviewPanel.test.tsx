import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import StudioPreviewPanel from "./StudioPreviewPanel";
import { useExecutionStore } from "../stores/useExecutionStore";

const { mockGetToken } = vi.hoisted(() => ({ mockGetToken: vi.fn().mockResolvedValue("test-token") }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken: mockGetToken }),
}));

type WorkspaceStatePayload = { scaffolded?: boolean; touched?: boolean; starterContent?: boolean };

/** Legacy tests keep working: the project already carries real content. */
const DEFAULT_WORKSPACE_STATE: WorkspaceStatePayload = { scaffolded: false, touched: true, starterContent: false };

/**
 * Routes /workspace-state to a workspace-truth payload and everything else
 * (the /preview GET/POST/DELETE calls) to the caller's implementation, so a
 * test can control content truth independently of preview runtime state.
 * Pass a Promise as `workspaceState` to model a deliberately delayed resolve.
 */
function mockFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
  workspaceState: WorkspaceStatePayload | Response | Promise<Response> = DEFAULT_WORKSPACE_STATE,
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).includes("/workspace-state")) {
      if (workspaceState instanceof Promise) return workspaceState;
      if (workspaceState instanceof Response) return workspaceState;
      return jsonResponse(workspaceState);
    }
    return impl(input as RequestInfo, init);
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("StudioPreviewPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Reset the execution store between tests so previewPreparing doesn't leak.
    act(() => useExecutionStore.getState().reset());
  });

  it("explains how to start when no project is selected", () => {
    render(<StudioPreviewPanel projectId={null} projectName={null} repositoryName={null} branch={null} workspaceStatus={null} />);

    expect(screen.getByText("Select a project")).toBeInTheDocument();
    expect(screen.getByText("Choose an existing project or start a blank project to launch a preview.")).toBeInTheDocument();
    expect(screen.queryByText("Preparing your preview automatically…")).toBeNull();
  });

  it("does not claim readiness before the preview API reports a URL", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null }));
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);

    // not_started auto-starts, but the POST also returns not_started here,
    // so we should NOT see a ready iframe.
    await waitFor(() => {
      expect(screen.queryByTitle("Demo preview")).toBeNull();
    });
  });

  it("renders a preview only after the endpoint reports ready", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName="owner/repo" branch="main" workspaceStatus="ready" />);

    await waitFor(() => {
      expect(screen.getByTitle("Demo preview")).toBeTruthy();
      expect(screen.getByRole("button", { name: /open/i })).toBeTruthy();
    });
  });

  it("maximize fills the container in Board scope and the viewport by default (walk fix, 2026-12-18)", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    const board = render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" maximizeScope="container" />);
    await waitFor(() => expect(screen.getByTitle("Demo preview")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /maximize preview/i }));
    const boardRoot = board.container.querySelector('[data-testid="studio-preview-panel"]');
    expect(boardRoot?.className).toContain("absolute inset-0");
    expect(boardRoot?.className).not.toContain("fixed inset-0");
    board.unmount();

    mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    const pip = render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);
    await waitFor(() => expect(screen.getByTitle("Demo preview")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /maximize preview/i }));
    const pipRoot = pip.container.querySelector('[data-testid="studio-preview-panel"]');
    expect(pipRoot?.className).toContain("fixed inset-0");
  });

  it("keeps the selected project's preview when the previous status body arrives late", async () => {
    const aBody = deferred<unknown>();
    const aJson = vi.fn(() => aBody.promise);
    const aResponse = jsonResponse(null);
    aResponse.json = aJson;
    const aUrl = "/preview-fixture/project-a";
    const bUrl = "/preview-fixture/project-b";
    mockFetch((input) => {
      const url = String(input);
      if (url === "/api/studio-projects/project-a/preview") return aResponse;
      if (url === "/api/studio-projects/project-b/preview") {
        return jsonResponse({ runtimeStatus: "ready", previewUrl: bUrl });
      }
      return new Response(null, { status: 200 });
    });
    const view = (id: string, name: string) => <StudioPreviewPanel projectId={id} projectName={name} repositoryName={null} branch="main" workspaceStatus="ready" />;
    const { rerender } = render(view("project-a", "Project A"));
    await waitFor(() => expect(aJson).toHaveBeenCalled());
    rerender(view("project-b", "Project B"));
    await waitFor(() => expect(screen.getByTitle("Project B preview").getAttribute("src")).toContain(bUrl));
    await act(async () => { aBody.resolve({ runtimeStatus: "ready", previewUrl: aUrl }); });
    expect(screen.getByTitle("Project B preview").getAttribute("src")).toContain(bUrl);
  });

  it("does not clear the next project when a delayed Stop finishes", async () => {
    const stop = deferred<Response>();
    const stopRequest = vi.fn(() => stop.promise);
    mockFetch((input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") return stopRequest();
      return jsonResponse({ runtimeStatus: "ready", previewUrl: url.includes("project-a") ? "/fixture/a" : "/fixture/b" });
    });
    const view = (id: string, name: string) => <StudioPreviewPanel projectId={id} projectName={name} repositoryName={null} branch="main" workspaceStatus="ready" />;
    const { rerender } = render(view("project-a", "Project A"));
    await waitFor(() => expect(screen.getByTitle("Project A preview")).toBeTruthy());
    fireEvent.click(screen.getByTitle("Stop preview runtime"));
    await waitFor(() => expect(stopRequest).toHaveBeenCalledOnce());
    rerender(view("project-b", "Project B"));
    await waitFor(() => expect(screen.getByTitle("Project B preview").getAttribute("src")).toContain("/fixture/b"));
    await act(async () => { stop.resolve(jsonResponse({ runtimeStatus: "not_started" })); });
    expect(screen.getByTitle("Project B preview").getAttribute("src")).toContain("/fixture/b");
  });

  it("auto-starts preview when status is not_started (no manual button click required)", async () => {
    let postCalled = false;
    mockFetch((_input, init) => {
      if (init?.method === "POST") {
        postCalled = true;
        return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
      }
      // GET — return not_started so auto-start triggers
      return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

    await waitFor(() => expect(postCalled).toBe(true), { timeout: 3000 });
  });

  it("does not auto-start when preview is already ready", async () => {
    let postCalled = false;
    mockFetch((_input, init) => {
      if (init?.method === "POST") {
        postCalled = true;
        return jsonResponse({ runtimeStatus: "ready", previewUrl: "/proxy", runtimeError: null });
      }
      return jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName="owner/repo" branch="main" workspaceStatus="ready" />);

    await waitFor(() => {
      expect(screen.getByTitle("Demo preview")).toBeTruthy();
    });
    // Give auto-start a moment to (not) fire
    await new Promise((r) => setTimeout(r, 100));
    expect(postCalled).toBe(false);
  });

  it("preview start occurs only once (single-flight guard)", async () => {
    let postCount = 0;
    mockFetch((_input, init) => {
      if (init?.method === "POST") {
        postCount++;
        return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
      }
      return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

    // Wait for auto-start
    await waitFor(() => expect(postCount).toBe(1), { timeout: 3000 });
    // Wait a bit more — no duplicate should fire
    await new Promise((r) => setTimeout(r, 200));
    expect(postCount).toBe(1);
  });

  it("starting → ready loads the preview iframe", async () => {
    let callCount = 0;
    mockFetch((_input, init) => {
      if (init?.method === "POST") {
        return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
      }
      // GET — return starting first, then ready
      callCount++;
      if (callCount <= 1) {
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }
      return jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName="owner/repo" branch="main" workspaceStatus="ready" />);

    await waitFor(() => {
      expect(screen.getByTitle("Demo preview")).toBeTruthy();
    }, { timeout: 5000 });
  });

  it("stops at plain asleep state when the preview probe returns slept 503", async () => {
    let probeCalls = 0;
    mockFetch((input) => {
      const url = String(input);
      if (url.includes("/api/preview/project-1/index.html")) {
        probeCalls++;
        return jsonResponse(
          {
            error: "Preview service is asleep right now. Your files are safe. Tap Retry to check again.",
            code: "PREVIEW_SERVICE_SLEEPING",
          },
          503,
        );
      }
      return jsonResponse({
        runtimeStatus: "ready",
        previewUrl: "/api/preview/project-1/index.html",
        runtimeError: null,
      });
    });
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);
    await waitFor(() => {
      expect(screen.getByText("Preview service is asleep")).toBeTruthy();
    });
    expect(screen.queryByTitle("Demo preview")).toBeNull();
    expect(probeCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    expect(probeCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(probeCalls).toBe(2));
    await waitFor(() => {
      expect(screen.getByText("Preview service is asleep")).toBeTruthy();
    });
  });

  it("reports unreachable runtime honestly (not generic 'Preview unavailable')", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "unreachable", previewUrl: null, runtimeError: "Terminal server connection refused" }));

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="ready" />);

    await waitFor(() => {
      expect(screen.getByText("Preview service is not answering")).toBeTruthy();
    });
    // The truthful error reason must be visible
    await waitFor(() => {
      expect(screen.getByText(/preview service is not answering/)).toBeTruthy();
    });
  });

  it("failed startup exposes the actual reason", async () => {
    mockFetch((_input, init) => {
      if (init?.method === "POST") {
        return jsonResponse({ runtimeStatus: "failed", runtimeError: "Port 3000 already in use" }, 500);
      }
      return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

    await waitFor(() => {
      expect(screen.getByText(/Port 3000 already in use/)).toBeTruthy();
    }, { timeout: 3000 });
  });

  it("shows a Stop button when preview is ready and calls DELETE on click", async () => {
    const fetchMock = mockFetch(async (_input, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") {
        return jsonResponse({ runtimeStatus: "stopped" });
      }
      // GET — return ready state
      return jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName="owner/repo" branch="main" workspaceStatus="ready" />);

    // Wait for ready state
    await waitFor(() => {
      expect(screen.getByTitle("Demo preview")).toBeTruthy();
    });

    // Stop button should be visible
    const stopBtn = screen.getByTestId("preview-stop");
    expect(stopBtn).toBeTruthy();

    // Click stop
    fireEvent.click(stopBtn);

    // Should have called DELETE
    await waitFor(() => {
      const deleteCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("does not show a Stop button when preview is not ready", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "unreachable", previewUrl: null, runtimeError: null }));
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="ready" />);

    await screen.findByText("Preview service is not answering");
    expect(screen.queryByTestId("preview-stop")).toBeNull();
  });

  it("captures a preview element as context for the next request", async () => {
    mockFetch(async () => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    const onSelectionChange = vi.fn();
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" onSelectionChange={onSelectionChange} />);

    const iframe = (await screen.findByTitle("Demo preview")) as HTMLIFrameElement;
    const frameDocument = document;
    Object.defineProperty(iframe, "contentDocument", { configurable: true, value: frameDocument });
    const nav = frameDocument.createElement("nav");
    nav.setAttribute("aria-label", "Navigation");
    frameDocument.body.appendChild(nav);

    fireEvent.load(iframe);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(nav);
    nav.remove();

    await waitFor(() => {
      expect(onSelectionChange).toHaveBeenCalledWith(expect.objectContaining({ label: "Navigation", tagName: "nav" }));
      expect(screen.getByTestId("preview-selection")).toHaveTextContent("Selected: Navigation");
    });
  });

  it("signals previewPreparing to the execution store during preparation", async () => {
    let resolvePost: (value: Response) => void = () => {};
    const postPromise = new Promise<Response>((r) => { resolvePost = r; });
    mockFetch((_input, init) => {
      if (init?.method === "POST") return postPromise;
      return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
    });

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

    // While POST is in flight, the store should report previewPreparing=true
    await waitFor(() => expect(useExecutionStore.getState().previewPreparing).toBe(true), { timeout: 3000 });

    // Resolve the POST
    resolvePost(jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null }));

    // After POST completes, previewPreparing should be false
    await waitFor(() => expect(useExecutionStore.getState().previewPreparing).toBe(false), { timeout: 3000 });
  });

  it("surfaces auth config error truthfully (not generic 'Preview unavailable')", async () => {
    mockFetch(() => jsonResponse({
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: "Dev server booted but returned a 500 with an authentication configuration error. The Clerk secret key or publishable key is invalid, stale, or mismatched.",
      runtimeErrorCode: "preview_auth_config_error",
    }));

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="ready" />);

    // Must show "Authentication configuration error", NOT "Preview failed to start"
    await waitFor(() => {
      expect(screen.getByText("Authentication configuration error")).toBeTruthy();
    });
    // Must NOT show the generic label
    expect(screen.queryByText("Preview failed to start")).toBeNull();
    // Must show the truthful error reason
    await waitFor(() => {
      expect(screen.getByText(/Clerk secret key or publishable key is invalid/)).toBeTruthy();
    });
  });

  it("surfaces clerk config error truthfully (not generic 'Preview unavailable')", async () => {
    mockFetch(() => jsonResponse({
      runtimeStatus: "failed",
      previewUrl: null,
      runtimeError: "CLERK_SECRET_KEY contains a publishable key (pk_*) instead of a secret key (sk_*).",
      runtimeErrorCode: "preview_clerk_config_error",
    }));

    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="ready" />);

    await waitFor(() => {
      expect(screen.getByText("Authentication configuration error")).toBeTruthy();
    });
    expect(screen.queryByText("Preview failed to start")).toBeNull();
    await waitFor(() => {
      expect(screen.getByText(/publishable key/)).toBeTruthy();
    });
  });

  describe("project secrets wiring (regression: must stay mounted)", () => {
    it("toolbar key toggle opens and closes the secrets editor", async () => {
      mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);

      await screen.findByTitle("Demo preview");

      // Panel starts hidden.
      expect(screen.queryByTestId("studio-secrets-panel")).toBeNull();

      fireEvent.click(screen.getByTestId("preview-secrets-toggle"));
      await waitFor(() => {
        expect(screen.getByTestId("preview-secrets-section")).toBeTruthy();
        expect(screen.getByTestId("studio-secrets-panel")).toBeTruthy();
      });

      // Toggling again closes it.
      fireEvent.click(screen.getByTestId("preview-secrets-toggle"));
      await waitFor(() => {
        expect(screen.queryByTestId("studio-secrets-panel")).toBeNull();
      });
    });

    it("auth-config failure CTA opens the secrets editor", async () => {
      mockFetch(() => jsonResponse({
        runtimeStatus: "failed",
        previewUrl: null,
        runtimeError: "CLERK_SECRET_KEY is missing.",
        runtimeErrorCode: "preview_clerk_config_error",
      }));
      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="ready" />);

      const cta = await screen.findByTestId("preview-add-keys");
      fireEvent.click(cta);

      await waitFor(() => {
        expect(screen.getByTestId("studio-secrets-panel")).toBeTruthy();
      });
    });
  });

  it("narrow toolbar: no hidden scroll strip — secondary actions move into a labeled More menu (live defect 2026-12-25)", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);

    const toolbar = await screen.findByTestId("preview-toolbar");
    // The old overflow-x-auto + no-scrollbar strip crowded/truncated
    // the title and hid actions off-screen with no affordance.
    expect(toolbar.className).not.toContain("overflow-x-auto");
    expect(toolbar.className).not.toContain("no-scrollbar");
    // Panel is the container-query context; below 680px panel width
    // every secondary inline action hides and the More button shows.
    expect(screen.getByTestId("studio-preview-panel").className).toContain("@container");
    for (const testid of ["preview-select", "preview-restart", "preview-stop", "preview-copy-url", "publish-button", "preview-export", "preview-secrets-toggle"]) {
      const btn = toolbar.querySelector(`[data-testid="${testid}"]`);
      expect(btn, testid).toBeTruthy();
      expect(btn!.className).toContain("@max-[679px]:hidden");
    }
    // Primary row stays: refresh + maximize never hide.
    for (const testid of ["preview-refresh", "preview-maximize"]) {
      const btn = toolbar.querySelector(`[data-testid="${testid}"]`);
      expect(btn!.className).not.toContain("@max-[679px]:hidden");
    }
    const more = screen.getByTestId("preview-toolbar-more");
    expect(more.className).toContain("@min-[680px]:hidden");
    // Menu carries the same actions, labeled; choosing one runs it
    // (secrets editor opens) and closes the menu.
    expect(screen.queryByTestId("preview-toolbar-menu")).toBeNull();
    fireEvent.click(more);
    const menu = screen.getByTestId("preview-toolbar-menu");
    for (const label of ["Copy preview URL", "Publish site", "Export project ZIP", "Project secrets"]) {
      expect(menu).toHaveTextContent(label);
    }
    fireEvent.click(screen.getByTestId("preview-menu-secrets"));
    await waitFor(() => {
      expect(screen.getByTestId("preview-secrets-section")).toBeTruthy();
    });
    expect(screen.queryByTestId("preview-toolbar-menu")).toBeNull();
    // Backdrop dismisses without running anything.
    fireEvent.click(more);
    expect(screen.getByTestId("preview-toolbar-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("preview-toolbar-menu-backdrop"));
    expect(screen.queryByTestId("preview-toolbar-menu")).toBeNull();
  });

  it("320px row + Escape ownership: device selector leaves the row, menu owns Escape from the More button (PR #1376 review)", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
    render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);
    await screen.findByTestId("preview-toolbar");
    // At 320px the inline device selector (~114px) crowded the row
    // and clipped More; below 420px panel width it hides and the
    // modes move into the menu. Menu itself can never exceed panel.
    expect(screen.getByTestId("preview-device-selector").className).toContain("@max-[420px]:hidden");
    const more = screen.getByTestId("preview-toolbar-more");
    // Panel-based height cap: a 420px-tall Board panel inside a tall
    // viewport — a viewport (100dvh) cap overflowed the panel and
    // BoardPanel's overflow clip made the last actions unreachable.
    // Stub the panel/toolbar geometry: panel bottom 420, toolbar
    // bottom 46 → cap = 420 − 46 − 14 = 360px, scrolling inside.
    const panel = screen.getByTestId("studio-preview-panel");
    const toolbarEl = screen.getByTestId("preview-toolbar");
    let panelBottom = 420;
    panel.getBoundingClientRect = () => ({ bottom: panelBottom, height: panelBottom, top: 0, left: 0, right: 400, width: 400, x: 0, y: 0 }) as unknown as DOMRect;
    toolbarEl.getBoundingClientRect = () => ({ bottom: 46, height: 46, top: 0, left: 0, right: 400, width: 400, x: 0, y: 0 }) as unknown as DOMRect;
    more.focus();
    fireEvent.click(more);
    const menu = screen.getByTestId("preview-toolbar-menu");
    expect(menu.className).toContain("max-w-[calc(100%-16px)]");
    expect(menu.style.maxHeight).toBe("360px");
    expect(menu.className).not.toContain("100dvh");
    expect(menu.className).toContain("overflow-y-auto");
    expect(menu.className).toContain("overscroll-contain");
    expect(menu.className).not.toContain("overflow-hidden");
    // Tall panel: the cap stops at 28rem (448px), never the full
    // panel height.
    fireEvent.click(more);
    panelBottom = 1000;
    fireEvent.click(more);
    expect(screen.getByTestId("preview-toolbar-menu").style.maxHeight).toBe("448px");
    fireEvent.click(more);
    panelBottom = 420;
    fireEvent.click(more);
    for (const mode of ["desktop", "tablet", "mobile"]) {
      const item = screen.getByTestId(`preview-menu-device-${mode}`);
      expect(item.className).toContain("hidden");
      expect(item.className).toContain("@max-[420px]:flex");
    }
    fireEvent.click(screen.getByTestId("preview-menu-device-mobile"));
    expect(screen.queryByTestId("preview-toolbar-menu")).toBeNull();
    fireEvent.click(more);
    expect(screen.getByTestId("preview-menu-device-mobile").getAttribute("aria-checked")).toBe("true");
    // Escape with focus on More (where a click leaves it) closes the
    // menu and returns focus — previously it dead-ended: the Board
    // handler deferred to the open menu and the menu never saw it.
    more.focus();
    fireEvent.keyDown(more, { key: "Escape" });
    expect(screen.queryByTestId("preview-toolbar-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  describe("workspace content truth gate (preview must not auto-start early)", () => {
    it("does not auto-start while workspace truth is still unresolved", async () => {
      let postCount = 0;
      mockFetch((_input, init) => {
        if (init?.method === "POST") {
          postCount++;
          return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
        }
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }, deferred<Response>().promise);

      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

      // Workspace truth has NOT resolved. The preview GET says not_started,
      // which is the auto-start trigger — so a POST here is the race.
      await waitFor(() => {
        expect(screen.getByText("Preview not started")).toBeTruthy();
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(postCount).toBe(0);
    });

    it("does not auto-start for an untouched workspace, and shows the empty state", async () => {
      let postCount = 0;
      mockFetch((_input, init) => {
        if (init?.method === "POST") {
          postCount++;
          return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
        }
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }, { scaffolded: true, touched: false, starterContent: true });

      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

      await waitFor(() => {
        expect(screen.getByText("No preview yet")).toBeTruthy();
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(postCount).toBe(0);
      expect(screen.queryByTitle("Demo preview")).toBeNull();
    });

    it("auto-starts once workspace truth resolves as content-bearing", async () => {
      let postCount = 0;
      mockFetch((_input, init) => {
        if (init?.method === "POST") {
          postCount++;
          return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
        }
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }, { scaffolded: false, touched: true, starterContent: false });

      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

      await waitFor(() => expect(postCount).toBe(1), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 200));
      expect(postCount).toBe(1);
    });

    it("does not duplicate the start when workspace truth resolves late and refreshes", async () => {
      const gate = deferred<Response>();
      let postCount = 0;
      const fetchMock = mockFetch((_input, init) => {
        if (init?.method === "POST") {
          postCount++;
          return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
        }
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }, gate.promise);

      const { rerender } = render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

      await waitFor(() => expect(screen.getByText("Preview not started")).toBeTruthy());
      expect(postCount).toBe(0);

      // Content truth lands AFTER the not_started status is already on screen.
      gate.resolve(jsonResponse({ scaffolded: false, touched: true, starterContent: false }));

      await waitFor(() => expect(postCount).toBe(1), { timeout: 3000 });

      // A refresh (status re-fetch) must not launch a second runtime.
      fetchMock.mockClear();
      rerender(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" refreshKey={1} />);
      await new Promise((r) => setTimeout(r, 250));
      expect(postCount).toBe(1);
    });

    it("fails safe when the workspace-state lookup errors — no auto-start", async () => {
      let postCount = 0;
      mockFetch((_input, init) => {
        if (init?.method === "POST") {
          postCount++;
          return jsonResponse({ runtimeStatus: "starting", previewUrl: null, runtimeError: null });
        }
        return jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null });
      }, jsonResponse({ error: "boom", scaffolded: false, touched: false, starterContent: false }, 500));

      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch={null} workspaceStatus="not_prepared" />);

      await waitFor(() => {
        expect(screen.getByText("No preview yet")).toBeTruthy();
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(postCount).toBe(0);
    });
  });

  describe("welcome-screen bridge (litt-welcome postMessage)", () => {
    async function renderReadyPreview() {
      mockFetch(() => jsonResponse({ runtimeStatus: "ready", previewUrl: "/api/studio-projects/project-1/preview/proxy", runtimeError: null }));
      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);
      return (await screen.findByTitle("Demo preview")) as HTMLIFrameElement;
    }

    function listenForAskLitt() {
      const seen: Array<{ prompt?: string }> = [];
      const handler = (e: Event) => {
        seen.push(((e as CustomEvent).detail ?? {}) as { prompt?: string });
      };
      window.addEventListener("studio:ask-litt", handler);
      return {
        seen,
        stop: () => window.removeEventListener("studio:ask-litt", handler),
      };
    }

    it("turns a starter-prompt from the preview iframe into studio:ask-litt with the prompt", async () => {
      const iframe = await renderReadyPreview();
      const { seen, stop } = listenForAskLitt();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: { source: "litt-welcome", type: "starter-prompt", prompt: "Build me a modern website for my business." },
          }),
        );
        expect(seen).toHaveLength(1);
        expect(seen[0].prompt).toBe("Build me a modern website for my business.");
      } finally {
        stop();
      }
    });

    it("turns the welcome CTA from the preview iframe into studio:ask-litt with no prompt", async () => {
      const iframe = await renderReadyPreview();
      const { seen, stop } = listenForAskLitt();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: { source: "litt-welcome", type: "welcome-cta" },
          }),
        );
        expect(seen).toHaveLength(1);
        expect(seen[0].prompt).toBeUndefined();
      } finally {
        stop();
      }
    });

    it("ignores messages that do not come from the preview iframe", async () => {
      await renderReadyPreview();
      const { seen, stop } = listenForAskLitt();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window,
            data: { source: "litt-welcome", type: "starter-prompt", prompt: "evil prompt" },
          }),
        );
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "litt-welcome", type: "welcome-cta" },
          }),
        );
        expect(seen).toHaveLength(0);
      } finally {
        stop();
      }
    });

    it("ignores malformed litt-welcome payloads", async () => {
      const iframe = await renderReadyPreview();
      const { seen, stop } = listenForAskLitt();
      try {
        for (const data of [
          { source: "litt-welcome", type: "starter-prompt", prompt: 42 },
          { source: "litt-welcome", type: "starter-prompt", prompt: "   " },
          { source: "litt-welcome", type: "unknown-type" },
          { source: "something-else", type: "starter-prompt", prompt: "hi" },
          null,
        ]) {
          window.dispatchEvent(new MessageEvent("message", { source: iframe.contentWindow, data }));
        }
        expect(seen).toHaveLength(0);
      } finally {
        stop();
      }
    });
  });

  it("Static View Publish routes through the canonical deploy request (ACC-03 item 4)", async () => {
    mockFetch(() => jsonResponse({ runtimeStatus: "not_started", previewUrl: null, runtimeError: null }));
    const seen: unknown[] = [];
    const handler = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener("studio:request-deploy", handler);
    try {
      render(<StudioPreviewPanel projectId="project-1" projectName="Demo" repositoryName={null} branch="main" workspaceStatus="ready" />);
      const button = await screen.findByRole("button", { name: "Publish site" });
      fireEvent.click(button);
      // The SAME action the Deploy panel uses — one publish path, no
      // second implementation hidden in the toolbar. ACC-05 item 4:
      // Publish is an explicit publish ACTION, so it carries
      // autoSend — the canonical path must SEND the deploy request,
      // not only draft it in the composer (Run 1 on 8935b2a9: the
      // draft-only dispatch left the click reading as a no-op).
      expect(seen).toEqual([{ target: "litt", autoSend: true }]);
    } finally {
      window.removeEventListener("studio:request-deploy", handler);
    }
  });
});
