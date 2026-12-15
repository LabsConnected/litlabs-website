import "@testing-library/jest-dom";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import ProjectFilePicker from "./ProjectFilePicker";

/**
 * ProjectFilePicker — the "Choose project file" picker behind the
 * chat attach menu. The files API it reads is the workspace files
 * route, which verifies project ownership server-side on every
 * request; these tests pin the client half of that contract: the
 * picker only ever requests the bound project's endpoints, lists
 * only what that project's listing returns, and attaches a pick by
 * materializing the file's bytes through the same route's read —
 * never by trusting a client-supplied path into another project.
 */

const fetchMock = vi.fn();

vi.mock("@/lib/fetch-auth", () => ({
  useAuthedFetch: () => fetchMock,
}));

function jsonResponse(payload: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

// jsdom's Blob lacks .arrayBuffer()/.text() here — read via FileReader.
function readFileBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

const ROOT_LISTING = {
  entries: [
    { name: "index.html", type: "file", size: 1200 },
    { name: "assets", type: "folder" },
    { name: "hero.png", type: "file", size: 2048 },
  ],
};

const ASSETS_LISTING = {
  entries: [{ name: "logo.svg", type: "file", size: 300 }],
};

function defaultFetchImpl(url: string, init?: RequestInit) {
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { path?: string };
    if (body.path === "hero.png") {
      const bytes = new Uint8Array([137, 80, 78, 71]);
      return Promise.resolve(
        jsonResponse({
          content: Buffer.from(bytes).toString("base64"),
          encoding: "base64",
          size: bytes.length,
        }),
      );
    }
    if (body.path === "index.html") {
      return Promise.resolve(
        jsonResponse({ content: "<html>hi</html>", encoding: "utf-8", size: 15 }),
      );
    }
    return Promise.resolve(jsonResponse({ error: "File not found" }, false, 404));
  }
  if (url.includes("path=assets")) return Promise.resolve(jsonResponse(ASSETS_LISTING));
  return Promise.resolve(jsonResponse(ROOT_LISTING));
}

const defaultProps = {
  open: true,
  projectId: "proj-a",
  projectName: "Benchmark Roofing",
  onClose: vi.fn(),
  onAttachFile: vi.fn(),
  anchorRect: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(defaultFetchImpl);
});

describe("ProjectFilePicker", () => {
  it("names the bound project in the header and lists its root files", async () => {
    render(<ProjectFilePicker {...defaultProps} />);
    expect(screen.getByTestId("project-file-picker-project")).toHaveTextContent(
      "Benchmark Roofing",
    );
    expect(await screen.findByText("index.html")).toBeTruthy();
    expect(screen.getByText("hero.png")).toBeTruthy();
    expect(screen.getByText("assets")).toBeTruthy();
    // The one and only listing request went to the bound project's endpoint.
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual(["/api/studio-projects/proj-a/files?path=."]);
  });

  it("navigates into a folder and back", async () => {
    render(<ProjectFilePicker {...defaultProps} />);
    fireEvent.click(await screen.findByText("assets"));
    expect(await screen.findByText("logo.svg")).toBeTruthy();
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain(
      "/api/studio-projects/proj-a/files?path=assets",
    );
    fireEvent.click(screen.getByText("Back"));
    expect(await screen.findByText("hero.png")).toBeTruthy();
  });

  it("shows a plain empty state for an empty project", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ entries: [] })));
    render(<ProjectFilePicker {...defaultProps} />);
    expect(await screen.findByTestId("project-file-picker-empty")).toHaveTextContent(
      "No files in this project yet.",
    );
  });

  it("says plainly when the chat has no project — and fetches nothing", async () => {
    render(<ProjectFilePicker {...defaultProps} projectId={null} projectName={null} />);
    expect(screen.getByTestId("project-file-picker-no-project")).toHaveTextContent(
      "isn't tied to a project yet",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("attaches a picked image through the read path with its real bytes", async () => {
    const onAttachFile = vi.fn();
    const onClose = vi.fn();
    render(<ProjectFilePicker {...defaultProps} onAttachFile={onAttachFile} onClose={onClose} />);
    fireEvent.click(await screen.findByText("hero.png"));
    await waitFor(() => expect(onAttachFile).toHaveBeenCalledTimes(1));
    const file = onAttachFile.mock.calls[0][0] as File;
    expect(file.name).toBe("hero.png");
    expect(file.type).toBe("image/png");
    expect([...(await readFileBytes(file))]).toEqual([137, 80, 78, 71]);
    // The read went to the bound project's files route, base64 requested.
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === "POST");
    expect(String(post?.[0])).toBe("/api/studio-projects/proj-a/files");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      action: "read",
      path: "hero.png",
      encoding: "base64",
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("attaches a text file from a utf-8 read", async () => {
    const onAttachFile = vi.fn();
    render(<ProjectFilePicker {...defaultProps} onAttachFile={onAttachFile} />);
    fireEvent.click(await screen.findByText("index.html"));
    await waitFor(() => expect(onAttachFile).toHaveBeenCalledTimes(1));
    const file = onAttachFile.mock.calls[0][0] as File;
    expect(file.name).toBe("index.html");
    expect(await readFileText(file)).toBe("<html>hi</html>");
  });

  it("keeps the picker open with a plain error when the read fails", async () => {
    const onAttachFile = vi.fn();
    const onClose = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(jsonResponse({ error: "File not found" }, false, 404));
      }
      return defaultFetchImpl(url, init);
    });
    render(<ProjectFilePicker {...defaultProps} onAttachFile={onAttachFile} onClose={onClose} />);
    fireEvent.click(await screen.findByText("hero.png"));
    expect(await screen.findByTestId("project-file-picker-error")).toHaveTextContent(
      "File not found",
    );
    expect(onAttachFile).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("project-file-picker")).toBeTruthy();
  });

  it("refuses an oversized file in plain words without reading it", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          entries: [{ name: "huge.mp4", type: "file", size: 2 * 1024 * 1024 * 1024 }],
        }),
      ),
    );
    const onAttachFile = vi.fn();
    render(<ProjectFilePicker {...defaultProps} onAttachFile={onAttachFile} />);
    fireEvent.click(await screen.findByText("huge.mp4"));
    expect(await screen.findByTestId("project-file-picker-error")).toHaveTextContent(
      "too large to attach",
    );
    expect(onAttachFile).not.toHaveBeenCalled();
    // No read was even attempted.
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === "POST")).toBe(false);
  });

  it("isolation: only the bound project's files can list or attach", async () => {
    // The stub behaves like the ownership-verified route: each
    // project's endpoint returns ONLY that project's files.
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith("/api/studio-projects/proj-b/")) {
        return Promise.resolve(
          jsonResponse({ entries: [{ name: "secret-b.txt", type: "file", size: 5 }] }),
        );
      }
      return defaultFetchImpl(url, init);
    });
    render(<ProjectFilePicker {...defaultProps} />);
    expect(await screen.findByText("hero.png")).toBeTruthy();
    // Another project's file never renders…
    expect(screen.queryByText("secret-b.txt")).toBeNull();
    // …and no request ever left for another project's endpoints.
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain("/api/studio-projects/proj-a/");
      expect(String(call[0])).not.toContain("proj-b");
    }
  });

  it("shows the server's error when the listing itself fails", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ error: "Workspace not found" }, false, 404)),
    );
    render(<ProjectFilePicker {...defaultProps} />);
    expect(await screen.findByTestId("project-file-picker-error")).toHaveTextContent(
      "Workspace not found",
    );
  });
});
