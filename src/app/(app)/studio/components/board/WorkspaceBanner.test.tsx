import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

import WorkspaceBanner from "./WorkspaceBanner";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";

/**
 * Show-once coverage for the hosted-sandbox notice (Larry,
 * 2026-12-19). These tests deliberately use the LITERAL storage key
 * and event name — the persisted contract — rather than importing
 * the new lib, so they run (and fail) against the pre-fix banner:
 * before the fix the dismissal lived in per-mount state, no quiet
 * indicator existed, and no attempt event was heard.
 */
const dismissalKey = (projectId: string) =>
  `litt:host-exec-notice-dismissed:${projectId}`;
const ATTEMPT_EVENT = "studio:host-exec-attempt";

function fireAttempt(projectId: string) {
  // The banner hears a plain window listener; act flushes the
  // state update it schedules (a browser flushes it on its own).
  act(() => {
    window.dispatchEvent(
      new CustomEvent(ATTEMPT_EVENT, { detail: { projectId } }),
    );
  });
}

describe("WorkspaceBanner — sandbox notice show-once", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  it("shows the full notice once for a gated project, with a dismiss", () => {
    render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="failed" hostExecGated />,
    );
    expect(screen.getByTestId("workspace-banner")).toBeInTheDocument();
    expect(
      screen.getByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeInTheDocument();
    expect(screen.getByTestId("workspace-banner-dismiss")).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-banner-quiet")).toBeNull();
  });

  it("dismiss persists: quiet indicator on the same mount and after remount", () => {
    const first = render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="failed" hostExecGated />,
    );
    fireEvent.click(screen.getByTestId("workspace-banner-dismiss"));
    expect(window.localStorage.getItem(dismissalKey("proj-home"))).toBe("1");
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();

    // Reload / panel remount: the full notice does not come back.
    first.unmount();
    render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="failed" hostExecGated />,
    );
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();
  });

  it("a different gated project still gets its own first showing", () => {
    window.localStorage.setItem(dismissalKey("proj-home"), "1");
    render(
      <WorkspaceBanner projectId="proj-other" workspaceStatus="failed" hostExecGated />,
    );
    expect(
      screen.getByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-banner-quiet")).toBeNull();
  });

  it("Why? on the quiet indicator re-opens the explanation; dismiss returns to quiet", () => {
    window.localStorage.setItem(dismissalKey("proj-home"), "1");
    render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="failed" hostExecGated />,
    );
    fireEvent.click(screen.getByTestId("workspace-banner-why"));
    expect(
      screen.getByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workspace-banner-dismiss"));
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();
  });

  it("an attempt in the project resurfaces the full notice once; another project's attempt does not", () => {
    window.localStorage.setItem(dismissalKey("proj-home"), "1");
    render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="failed" hostExecGated />,
    );
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();

    fireAttempt("proj-other");
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();

    fireAttempt("proj-home");
    expect(
      screen.getByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workspace-banner-dismiss"));
    expect(screen.getByTestId("workspace-banner-quiet")).toBeInTheDocument();
  });

  it("gated presentation outranks a stored error status — no futile Reconnect", () => {
    render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="error" hostExecGated />,
    );
    expect(
      screen.getByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-banner-reconnect")).toBeNull();
  });

  it("renders nothing for a gated project whose workspace is ready", () => {
    const { container } = render(
      <WorkspaceBanner projectId="proj-home" workspaceStatus="ready" hostExecGated />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("transient kinds keep the old behavior: in-memory dismissal only, nothing persisted", () => {
    render(<WorkspaceBanner projectId="proj-managed" workspaceStatus="failed" />);
    expect(screen.getByText("Workspace hit an error")).toBeInTheDocument();
    expect(screen.getByTestId("workspace-banner-reconnect")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workspace-banner-dismiss"));
    expect(screen.queryByText("Workspace hit an error")).toBeNull();
    expect(window.localStorage.getItem(dismissalKey("proj-managed"))).toBeNull();
  });
});
