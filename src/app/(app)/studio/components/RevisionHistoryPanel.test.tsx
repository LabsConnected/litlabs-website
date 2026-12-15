import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import RevisionHistoryPanel from "./RevisionHistoryPanel";

/**
 * Revision history UI — covers the full "make Restore functional" loop:
 * list -> preview (what will change) -> confirm -> restore -> undo.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const CHECKPOINTS = [
  { id: "cp-2", gitSha: "bbbbbbbbbbbb", label: "After adding hero section", description: null, createdAt: "2026-10-23T12:00:00Z" },
  { id: "cp-1", gitSha: "aaaaaaaaaaaa", label: "Initial import", description: null, createdAt: "2026-10-23T10:00:00Z" },
];

let fetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  vi.restoreAllMocks();
  fetchHandler = async (url) => {
    const u = String(url);
    if (u.includes("/checkpoints/diff")) {
      return jsonResponse({ files: [{ path: "index.html", additions: 3, deletions: 1 }], diff: "" });
    }
    if (u.includes("/checkpoints/restore")) {
      return jsonResponse({ restored: true, currentSha: "aaaaaaaaaaaa", preRestoreCheckpoint: { id: "cp-pre", gitSha: "preprepreprep" } });
    }
    if (u.endsWith("/checkpoints")) {
      return jsonResponse({ checkpoints: CHECKPOINTS });
    }
    return jsonResponse({ error: "unhandled: " + u }, 404);
  };
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => fetchHandler(url, init)));
});

describe("RevisionHistoryPanel", () => {
  it("renders nothing without a projectId", () => {
    const { container } = render(<RevisionHistoryPanel projectId={null} />);
    expect(container.firstChild).toBeNull();
  });

  it("lists saved revisions newest-first", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
    const items = screen.getAllByTestId("revision-item");
    expect(items[0]).toHaveTextContent("After adding hero section");
    expect(items[1]).toHaveTextContent("Initial import");
  });

  it("shows exactly what will change before offering to restore", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));

    const items = screen.getAllByTestId("revision-item");
    await act(async () => {
      fireEvent.click(items[1]!); // preview the older revision
    });

    await waitFor(() => expect(screen.getByTestId("revision-preview-files")).toBeInTheDocument());
    expect(screen.getByTestId("revision-preview-files")).toHaveTextContent("index.html");
    expect(screen.getByTestId("restore-button")).toBeInTheDocument();
  });

  it("requires confirmation before actually restoring", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
    await act(async () => fireEvent.click(screen.getAllByTestId("revision-item")[1]!));
    await waitFor(() => expect(screen.getByTestId("restore-button")).toBeInTheDocument());

    const restoreCalls = { count: 0 };
    const originalHandler = fetchHandler;
    fetchHandler = async (url, init) => {
      if (String(url).includes("/checkpoints/restore")) restoreCalls.count++;
      return originalHandler(url, init);
    };

    fireEvent.click(screen.getByTestId("restore-button"));
    expect(screen.getByTestId("restore-confirm")).toBeInTheDocument();
    expect(restoreCalls.count).toBe(0); // clicking "Restore this revision" must not restore by itself

    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm-yes"));
    });
    await waitFor(() => expect(restoreCalls.count).toBe(1));
  });

  it("cancel on the confirmation step does not restore", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
    await act(async () => fireEvent.click(screen.getAllByTestId("revision-item")[1]!));
    await waitFor(() => expect(screen.getByTestId("restore-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("restore-button"));
    fireEvent.click(screen.getByTestId("restore-confirm-no"));
    expect(screen.queryByTestId("restore-confirm")).not.toBeInTheDocument();
  });

  it("shows success and an Undo action pointing at the pre-restore checkpoint", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
    await act(async () => fireEvent.click(screen.getAllByTestId("revision-item")[1]!));
    await waitFor(() => expect(screen.getByTestId("restore-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("restore-button"));

    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm-yes"));
    });
    await waitFor(() => expect(screen.getByTestId("restore-success")).toBeInTheDocument());

    let undoBody: unknown = null;
    fetchHandler = async (url, init) => {
      if (String(url).includes("/checkpoints/restore")) {
        undoBody = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({ restored: true, currentSha: "preprepreprep", preRestoreCheckpoint: { id: "cp-pre-2", gitSha: "zzz" } });
      }
      return jsonResponse({ checkpoints: CHECKPOINTS });
    };

    await act(async () => {
      fireEvent.click(screen.getByTestId("undo-restore"));
    });
    await waitFor(() => expect(undoBody).toEqual({ gitSha: "preprepreprep" }));
  });

  it("dispatches studio:files-changed on a successful restore so open editors refresh", async () => {
    const seen: CustomEvent[] = [];
    const listener = (e: Event) => seen.push(e as CustomEvent);
    window.addEventListener("studio:files-changed", listener);

    try {
      render(<RevisionHistoryPanel projectId="proj-1" />);
      await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
      await act(async () => fireEvent.click(screen.getAllByTestId("revision-item")[1]!));
      await waitFor(() => expect(screen.getByTestId("restore-button")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("restore-button"));
      await act(async () => fireEvent.click(screen.getByTestId("restore-confirm-yes")));
      await waitFor(() => expect(screen.getByTestId("restore-success")).toBeInTheDocument());

      expect(seen).toHaveLength(1);
      expect(seen[0]!.detail).toMatchObject({ projectId: "proj-1" });
    } finally {
      window.removeEventListener("studio:files-changed", listener);
    }
  });

  it("surfaces the recovery checkpoint when restore fails, never claiming silent success", async () => {
    render(<RevisionHistoryPanel projectId="proj-1" />);
    await waitFor(() => expect(screen.getAllByTestId("revision-item")).toHaveLength(2));
    await act(async () => fireEvent.click(screen.getAllByTestId("revision-item")[1]!));
    await waitFor(() => expect(screen.getByTestId("restore-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("restore-button"));

    fetchHandler = async (url) => {
      if (String(url).includes("/checkpoints/restore")) {
        return jsonResponse({ error: "Restore did not verify", preRestoreCheckpoint: { id: "cp-pre", gitSha: "preprepreprep" } }, 502);
      }
      return jsonResponse({ checkpoints: CHECKPOINTS });
    };

    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm-yes"));
    });

    await waitFor(() => expect(screen.getByTestId("restore-error")).toBeInTheDocument());
    expect(screen.getByTestId("restore-error")).toHaveTextContent("Restore did not verify");
    expect(screen.getByTestId("restore-error")).toHaveTextContent("preprep");
  });
});
