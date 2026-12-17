import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

// ─── In-memory project_files fake ───────────────────────────────────
// Implements exactly the supabase query shapes www-static-workspace
// uses: select+eq(+order|maybeSingle), insert, upsert, update+eq+eq,
// delete+eq(+eq|in). Awaited chains resolve through `then`.

type Row = Record<string, unknown>;

let rows: Row[] = [];

class FakeQuery {
  private mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private filters: Array<{ col: string; val: unknown }> = [];
  private inFilter: { col: string; vals: unknown[] } | null = null;
  private payload: Row | Row[] | null = null;
  private single = false;

  constructor(private table: string) {}

  select() { return this; }
  order() { return this; }
  insert(payload: Row | Row[]) { this.mode = "insert"; this.payload = payload; return this; }
  upsert(payload: Row | Row[]) { this.mode = "upsert"; this.payload = payload; return this; }
  update(payload: Row) { this.mode = "update"; this.payload = payload; return this; }
  delete() { this.mode = "delete"; return this; }
  eq(col: string, val: unknown) { this.filters.push({ col, val }); return this; }
  in(col: string, vals: unknown[]) { this.inFilter = { col, vals }; return this; }
  maybeSingle() { this.single = true; return this; }

  private matches(row: Row): boolean {
    for (const f of this.filters) if (row[f.col] !== f.val) return false;
    if (this.inFilter && !this.inFilter.vals.includes(row[this.inFilter.col])) return false;
    return true;
  }

  private execute(): { data: unknown; error: null } {
    if (this.table !== "project_files") return { data: null, error: null };
    switch (this.mode) {
      case "select": {
        const found = rows.filter((r) => this.matches(r));
        return { data: this.single ? (found[0] ?? null) : found, error: null };
      }
      case "insert": {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload!];
        rows.push(...items.map((r) => ({ ...r })));
        return { data: null, error: null };
      }
      case "upsert": {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload!];
        for (const item of items) {
          const idx = rows.findIndex(
            (r) => r.project_id === item.project_id && r.path === item.path,
          );
          if (idx >= 0) rows[idx] = { ...rows[idx], ...item };
          else rows.push({ ...item });
        }
        return { data: null, error: null };
      }
      case "update": {
        for (const row of rows) {
          if (this.matches(row)) Object.assign(row, this.payload as Row);
        }
        return { data: null, error: null };
      }
      case "delete": {
        rows = rows.filter((r) => !this.matches(r));
        return { data: null, error: null };
      }
    }
  }

  then(resolve: (v: { data: unknown; error: null }) => void) {
    resolve(this.execute());
  }
}

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => new FakeQuery(table),
  },
}));

import {
  WwwStaticFileError,
  deleteWwwStaticPath,
  isWwwStaticProject,
  isWwwStaticWorkspaceId,
  listWwwStaticFiles,
  mkdirWwwStaticPath,
  readWwwStaticFile,
  renameWwwStaticPath,
  seedWwwStaticWorkspace,
  writeWwwStaticFile,
  wwwStaticWorkspaceId,
} from "@/lib/studio/www-static-workspace";
import type { CanonicalProject } from "@/lib/projects/types";

const project = (overrides: Partial<CanonicalProject> = {}) =>
  ({
    id: "proj-1",
    userId: "user-1",
    sourceType: "blank",
    templateId: "blank-static",
    githubFullName: null,
    ...overrides,
  }) as unknown as CanonicalProject;

beforeEach(() => {
  rows = [];
});

describe("isWwwStaticProject", () => {
  it("accepts managed static-template projects", () => {
    expect(isWwwStaticProject(project())).toBe(true);
    expect(isWwwStaticProject(project({ templateId: "empty-static" }))).toBe(true);
    expect(isWwwStaticProject(project({ templateId: null }))).toBe(true);
    expect(isWwwStaticProject(project({ sourceType: "template" }))).toBe(true);
  });

  it("rejects framework templates and GitHub-bound projects", () => {
    expect(isWwwStaticProject(project({ templateId: "nextjs" }))).toBe(false);
    expect(isWwwStaticProject(project({ templateId: "react-vite" }))).toBe(false);
    expect(isWwwStaticProject(project({ githubFullName: "owner/repo" }))).toBe(false);
    expect(isWwwStaticProject(project({ sourceType: "github" }))).toBe(false);
  });

  it("workspace ids are namespaced", () => {
    expect(wwwStaticWorkspaceId("proj-1")).toBe("www-static-proj-1");
    expect(isWwwStaticWorkspaceId("www-static-proj-1")).toBe(true);
    expect(isWwwStaticWorkspaceId("ws-proj-1")).toBe(false);
    expect(isWwwStaticWorkspaceId(null)).toBe(false);
  });
});

describe("seedWwwStaticWorkspace", () => {
  it("seeds the welcome index.html with the starter marker plus manifest", async () => {
    const seeded = await seedWwwStaticWorkspace(project());
    expect(seeded.workspaceId).toBe("www-static-proj-1");

    const index = await readWwwStaticFile("proj-1", "index.html");
    expect(index.content).toContain("LITT-WELCOME-SCREEN");
    expect(index.workspaceId).toBe("www-static-proj-1");

    const manifest = await readWwwStaticFile("proj-1", ".litt/scaffold.json");
    const parsed = JSON.parse(manifest.content) as { scaffoldFiles: string[] };
    expect(parsed.scaffoldFiles).toEqual(["index.html"]);
  });

  it("adopts existing content instead of reseeding", async () => {
    await writeWwwStaticFile("proj-1", "index.html", "<h1>Real site</h1>");
    await seedWwwStaticWorkspace(project());
    const index = await readWwwStaticFile("proj-1", "index.html");
    expect(index.content).toBe("<h1>Real site</h1>");
  });

  it("seeds nothing for empty-static", async () => {
    await seedWwwStaticWorkspace(project({ templateId: "empty-static" }));
    const listing = await listWwwStaticFiles("proj-1", ".");
    expect(listing.entries).toEqual([]);
  });
});

describe("listWwwStaticFiles", () => {
  it("hides the .litt system dir and reports folders", async () => {
    await seedWwwStaticWorkspace(project());
    await writeWwwStaticFile("proj-1", "css/site.css", "body{}");
    const listing = await listWwwStaticFiles("proj-1", ".");
    expect(listing.entries).toEqual(
      expect.arrayContaining([
        { name: "index.html", type: "file" },
        { name: "css", type: "folder" },
      ]),
    );
    expect(listing.entries.find((e) => e.name === ".litt")).toBeUndefined();

    const css = await listWwwStaticFiles("proj-1", "css");
    expect(css.entries).toEqual([{ name: "site.css", type: "file" }]);
  });

  it("404s a missing directory like the terminal does", async () => {
    await seedWwwStaticWorkspace(project());
    await expect(listWwwStaticFiles("proj-1", "nope")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("writeWwwStaticFile + scaffold replacement", () => {
  it("replaces untouched scaffolding wholesale on first build write", async () => {
    await seedWwwStaticWorkspace(project());
    const result = await writeWwwStaticFile("proj-1", "index.html", "<h1>Bakery</h1>");
    expect(result.saved).toBe(true);
    expect(result.scaffold?.acted).toBe(true);
    // Manifest consumed — the workspace is no longer scaffolding.
    await expect(readWwwStaticFile("proj-1", ".litt/scaffold.json")).rejects.toMatchObject({
      status: 404,
    });
    const index = await readWwwStaticFile("proj-1", "index.html");
    expect(index.content).toBe("<h1>Bakery</h1>");
  });

  it("consumes the scaffold flag without deleting files on a non-scaffold first write", async () => {
    await seedWwwStaticWorkspace(project());
    const result = await writeWwwStaticFile("proj-1", "about.html", "<p>About</p>");
    expect(result.scaffold).toBeUndefined();
    const index = await readWwwStaticFile("proj-1", "index.html");
    expect(index.content).toContain("LITT-WELCOME-SCREEN");
    await expect(readWwwStaticFile("proj-1", ".litt/scaffold.json")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("enforces the CAS revision check with the terminal's conflict shape", async () => {
    await writeWwwStaticFile("proj-1", "a.txt", "one");
    const read = await readWwwStaticFile("proj-1", "a.txt");
    expect(read.size).toBe(3);
    const err = await writeWwwStaticFile("proj-1", "a.txt", "two", "utf-8", "deadbeef").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WwwStaticFileError);
    expect(err).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect((err as WwwStaticFileError).currentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("round-trips binary content through base64", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    await writeWwwStaticFile("proj-1", "img/logo.png", bytes.toString("base64"), "base64");
    const back = await readWwwStaticFile("proj-1", "img/logo.png", "base64");
    expect(Buffer.from(back.content, "base64")).toEqual(bytes);
    expect(back.size).toBe(bytes.length);
  });

  it("rejects path traversal", async () => {
    await expect(writeWwwStaticFile("proj-1", "../evil.txt", "x")).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe("mkdir / rename / delete", () => {
  it("mkdir creates a listable folder and conflicts on repeat", async () => {
    await mkdirWwwStaticPath("proj-1", "assets");
    const listing = await listWwwStaticFiles("proj-1", ".");
    expect(listing.entries).toContainEqual({ name: "assets", type: "folder" });
    await expect(mkdirWwwStaticPath("proj-1", "assets")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("rename moves a folder tree and delete removes it", async () => {
    await writeWwwStaticFile("proj-1", "old/a.html", "a");
    await writeWwwStaticFile("proj-1", "old/b.html", "b");
    await renameWwwStaticPath("proj-1", "old", "new");
    const listing = await listWwwStaticFiles("proj-1", "new");
    expect(listing.entries).toHaveLength(2);
    await deleteWwwStaticPath("proj-1", "new");
    await expect(listWwwStaticFiles("proj-1", "new")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("delete of a missing path 404s", async () => {
    await expect(deleteWwwStaticPath("proj-1", "ghost.txt")).rejects.toMatchObject({
      status: 404,
    });
  });
});
