import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleSiteCompose } from "@/lib/litt-intelligence/tool-handlers-v2";
import type { WorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";

/**
 * Rerun #4 defect #2 (2026-12-18): the deterministic compose path
 * built the dog grooming site but the project stayed "New Project" —
 * the brief-based rename can never fire for the standard build brief
 * (it names no business), while the approved plan's title
 * ("Spring Lake Dog Grooming") was in hand at compose time and never
 * used. A still-placeholder project must take the plan's title; a
 * user-named project must never be touched; a naming failure must
 * never fail the compose.
 */

const repoMocks = vi.hoisted(() => ({
  projectName: "New Project",
  renameError: null as Error | null,
  getProject: vi.fn(),
  renameProject: vi.fn(),
}));

vi.mock("@/lib/projects/project-repository", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/projects/project-repository")>();
  return {
    ...original,
    getProject: repoMocks.getProject,
    renameProject: repoMocks.renameProject,
  };
});

const DOG_PLAN = {
  title: "Spring Lake Dog Grooming",
  description: "Dog grooming in Spring Lake, Michigan",
  theme: "warm",
  accentHue: 140,
  hero: {
    heading: "Spring Lake Dog Grooming",
    subheading: "Baths, cuts, and nail trims",
    cta: "Book a visit",
    image: "dog grooming salon",
  },
  sections: [
    {
      kind: "features",
      heading: "Services",
      items: [
        { title: "Full groom", text: "Bath, cut, and nails", icon: "cup" },
        { title: "Bath only", text: "Wash and dry", icon: "leaf" },
      ],
    },
    { kind: "footer", text: "Spring Lake, Michigan" },
  ],
};

/** Minimal WorkspaceTransport backed by a temp dir (same pattern as
 * ai-file-write-path.test.ts). */
function makeTestTransport(root: string): WorkspaceTransport {
  const resolve = (p: string) => {
    if (p.includes("..")) throw new Error("Path traversal rejected");
    return join(root, p.replace(/^\//, ""));
  };
  return {
    projectId: "proj-test",
    userId: "user-test",
    workspaceId: "ws-test",
    workspaceRoot: root,
    fileOpsReachable: true,
    probeReachable: async () => true,
    listFiles: async () => ({ entries: [] }),
    readFile: async (path: string) => {
      const { readFileSync, statSync } = await import("node:fs");
      const full = resolve(path);
      const content = readFileSync(full, "utf-8");
      return { content, size: statSync(full).size };
    },
    readBinaryFile: async () => ({ content: "", size: 0 }),
    writeFile: async (path: string, content: string) => {
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname: d } = await import("node:path");
      const full = resolve(path);
      mkdirSync(d(full), { recursive: true });
      writeFileSync(full, content, "utf-8");
      return { saved: true };
    },
    writeBinaryFile: async () => ({ saved: true }),
    deleteFile: async () => ({ deleted: true }),
    mkdir: async () => {},
    rename: async () => {},
    startPreview: async () => ({ status: "failed" as const, workspaceId: "ws-test", error: "not implemented in test" }),
    getPreviewStatus: async () => ({ status: "failed" as const, workspaceId: "ws-test", logs: [] }),
    stopPreview: async () => ({ status: "stopped" as const, workspaceId: "ws-test" }),
  } as unknown as WorkspaceTransport;
}

describe("handleSiteCompose project naming (rerun #4 defect #2)", () => {
  let root: string;
  let transport: WorkspaceTransport;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "litt-compose-naming-"));
    transport = makeTestTransport(root);
    repoMocks.projectName = "New Project";
    repoMocks.renameError = null;
    repoMocks.getProject.mockReset();
    repoMocks.renameProject.mockReset();
    repoMocks.getProject.mockImplementation(async () => ({
      id: "proj-test",
      name: repoMocks.projectName,
      topicPackId: undefined,
    }));
    repoMocks.renameProject.mockImplementation(
      async (_projectId: string, _userId: string, name: string) => {
        if (repoMocks.renameError) throw repoMocks.renameError;
        repoMocks.projectName = name;
        return { id: "proj-test", name };
      },
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("names a still-placeholder project from the plan title", async () => {
    const result = await handleSiteCompose({ plan: DOG_PLAN }, transport);
    expect(result.success).toBe(true);
    expect(existsSync(join(root, "index.html"))).toBe(true);
    expect(repoMocks.renameProject).toHaveBeenCalledWith(
      "proj-test",
      "user-test",
      "Spring Lake Dog Grooming",
    );
    expect(result.projectName).toBe("Spring Lake Dog Grooming");
  });

  it("never renames a project the user already named", async () => {
    repoMocks.projectName = "Larry's Dogs";
    const result = await handleSiteCompose({ plan: DOG_PLAN }, transport);
    expect(result.success).toBe(true);
    expect(repoMocks.renameProject).not.toHaveBeenCalled();
    expect(result.projectName).toBeUndefined();
  });

  it("a naming failure never fails the compose", async () => {
    repoMocks.renameError = new Error("db unavailable");
    const result = await handleSiteCompose({ plan: DOG_PLAN }, transport);
    expect(result.success).toBe(true);
    expect(existsSync(join(root, "index.html"))).toBe(true);
    expect(result.projectName).toBeUndefined();
  });
});
