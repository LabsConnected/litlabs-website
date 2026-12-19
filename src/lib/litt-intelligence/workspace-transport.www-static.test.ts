import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
}));
vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "t", expiresAt: Date.now() + 60000 })),
}));
vi.mock("@/lib/terminal-config", () => ({
  requireTerminalBaseUrl: vi.fn(() => {
    throw new Error("terminal not configured");
  }),
}));
vi.mock("@/lib/missions/workspace-checkpoint", () => ({
  createWorkspaceCheckpoint: vi.fn(),
}));

const store = new Map<string, string>();
vi.mock("@/lib/studio/www-static-workspace", () => {
  class WwwStaticFileError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  const notFound = () => new WwwStaticFileError("File not found", 404);
  return {
    WwwStaticFileError,
    isWwwStaticWorkspaceId: vi.fn(
      (id: unknown) => typeof id === "string" && id.startsWith("www-static-"),
    ),
    listWwwStaticFiles: vi.fn(async (_p: string, dir: string) => {
      const prefix = dir === "." ? "" : `${dir}/`;
      const names = new Set<string>();
      for (const key of store.keys()) {
        if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/")) {
          names.add(key.slice(prefix.length));
        }
      }
      return { entries: [...names].map((name) => ({ name, type: "file" })), workspaceId: "www-static-p1" };
    }),
    listAllWwwStaticPaths: vi.fn(async () => [...store.keys()]),
    readWwwStaticFile: vi.fn(async (_p: string, path: string) => {
      const content = store.get(path);
      if (content === undefined) throw notFound();
      return { content, size: content.length, encoding: "utf-8", workspaceId: "www-static-p1" };
    }),
    writeWwwStaticFile: vi.fn(async (_p: string, path: string, content: string) => {
      store.set(path, content);
      return { saved: true, workspaceId: "www-static-p1" };
    }),
    deleteWwwStaticPath: vi.fn(async (_p: string, path: string) => {
      if (!store.delete(path)) throw notFound();
      return { deleted: true, workspaceId: "www-static-p1" };
    }),
    mkdirWwwStaticPath: vi.fn(async () => ({ created: true, workspaceId: "www-static-p1" })),
    renameWwwStaticPath: vi.fn(async () => ({ renamed: true, workspaceId: "www-static-p1" })),
  };
});

import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import type { CanonicalProject } from "@/lib/projects/types";

const verifyMock = vi.mocked(verifyProjectWorkspace);

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  verifyMock.mockResolvedValue({
    project: {
      id: "p1",
      userId: "user-1",
      sourceType: "blank",
      templateId: "blank-static",
    } as unknown as CanonicalProject,
    workspaceId: "www-static-p1",
    workspaceRoot: "www-static/p1",
  });
});

describe("createWorkspaceTransport — www static workspace", () => {
  it("serves agent file ops from the www store with the terminal unconfigured", async () => {
    const transport = await createWorkspaceTransport("p1", "user-1");
    expect(transport.fileOpsReachable).toBe(true);
    expect(transport.isStaticWorkspace).toBe(true);

    await transport.writeFile("index.html", "<h1>Bakery</h1>");
    const read = await transport.readFile("index.html");
    expect(read.content).toBe("<h1>Bakery</h1>");

    const listing = await transport.listFiles(".");
    expect(listing.entries).toEqual([{ name: "index.html", type: "file" }]);

    const patch = await transport.applyPatch("index.html", [
      { type: "search_replace", search: "Bakery", replace: "Cafe" },
    ]);
    expect(patch.applied).toBe(true);
    expect((await transport.readFile("index.html")).content).toBe("<h1>Cafe</h1>");

    const search = await transport.searchCode("Cafe");
    expect(search.results).toHaveLength(1);
    expect(search.results[0].file).toBe("index.html");
  });

  it("listFiles strips secret-pattern names even when the store holds them (walk2 D3)", async () => {
    store.set(".env", "SECRET=1");
    store.set(".env.local", "SECRET=2");
    store.set(".env.example", "KEY=");
    store.set("index.html", "<h1>Bakery</h1>");
    const transport = await createWorkspaceTransport("p1", "user-1");
    const listing = await transport.listFiles(".");
    const names = listing.entries.map((e) => e.name);
    expect(names).toContain("index.html");
    expect(names).toContain(".env.example");
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".env.local");
  });

  it("reports exec and git honestly instead of faking them", async () => {
    const transport = await createWorkspaceTransport("p1", "user-1");
    const exec = await transport.exec("npm run build");
    expect(exec.exitCode).toBe(1);
    expect(exec.stderr).toContain("not available");
    await expect(transport.gitStatus()).rejects.toThrow("not available");
    expect(await transport.createCheckpointBeforeMutation("build")).toBeNull();
    expect(transport.lastCheckpointError).toBeNull();
  });

  it("runCheck skips cleanly when a static workspace has no scripts", async () => {
    const transport = await createWorkspaceTransport("p1", "user-1");
    const check = await transport.runCheck("build");
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("skipping");
  });
});
