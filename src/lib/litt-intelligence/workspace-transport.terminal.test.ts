import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
}));
vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "t", expiresAt: Date.now() + 60000 })),
}));
vi.mock("@/lib/terminal-config", () => ({
  requireTerminalBaseUrl: vi.fn(() => "http://terminal.test"),
}));
vi.mock("@/lib/missions/workspace-checkpoint", () => ({
  createWorkspaceCheckpoint: vi.fn(),
}));

/**
 * Walk2 D3 (2026-12-19): the terminal transport returns the terminal
 * server's /ws-files listing — a separate process the www-static
 * filter cannot cover. Secret-pattern file names must be stripped
 * here too, so no transport can hand one to the Files UI or to the
 * model's context. The committable .env.example family stays.
 */

import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import type { CanonicalProject } from "@/lib/projects/types";

const verifyMock = vi.mocked(verifyProjectWorkspace);

const LISTING = {
  entries: [
    { name: "index.html", type: "file" },
    { name: ".env", type: "file" },
    { name: ".env.production", type: "file" },
    { name: ".env.example", type: "file" },
    { name: "server.key", type: "file" },
    { name: "css", type: "folder" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  verifyMock.mockResolvedValue({
    project: {
      id: "p1",
      userId: "user-1",
      sourceType: "github",
      templateId: null,
    } as unknown as CanonicalProject,
    workspaceId: "ws-p1",
    workspaceRoot: "/workspaces/p1",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ws-files")) {
        return new Response(JSON.stringify(LISTING), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createWorkspaceTransport — terminal transport", () => {
  it("listFiles strips secret-pattern names from the terminal server's listing (walk2 D3)", async () => {
    const transport = await createWorkspaceTransport("p1", "user-1");
    const listing = await transport.listFiles(".");
    const names = listing.entries.map((e) => e.name);
    expect(names).toContain("index.html");
    expect(names).toContain(".env.example");
    expect(names).toContain("css");
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".env.production");
    expect(names).not.toContain("server.key");
  });
});
