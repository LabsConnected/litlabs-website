import { describe, expect, it } from "vitest";
import {
  classifyIntent,
  mergeLastActive,
  resolveProject,
  restoreIndicatorDismissalKey,
  shouldShowRestoreIndicator,
  validateRestoreContext,
  type ResolvableProject,
} from "./project-resolution";

const projects: ResolvableProject[] = [
  { id: "p1", name: "AAA Roofing", slug: "aaa-roofing" },
  { id: "p2", name: "AAA Plumbing", slug: "aaa-plumbing" },
  { id: "sys", name: "Global LiTT", isSystem: true },
  { id: "p3", name: "LabsConnected/litlabs-website" },
];

describe("classifyIntent", () => {
  it("classifies chat, build, and edit", () => {
    expect(classifyIntent("are you working yet")).toBe("none");
    expect(classifyIntent("build me a site for a bakery")).toBe("new");
    expect(classifyIntent("fix the header")).toBe("existing");
  });
});

describe("resolveProject", () => {
  it("plain chat needs no project even with last-active set", () => {
    const r = resolveProject({
      message: "what can you do?",
      projects,
      lastActive: { projectId: "p1", conversationId: "c1", workspaceTool: "chat", deviceId: "d", updatedAt: "2026-12-16T00:00:00Z" },
    });
    expect(r.outcome).toBe("none");
    expect(r.projectId).toBeNull();
  });

  it("new build mints clean and never inherits restore", () => {
    const r = resolveProject({
      message: "build a website for a dog groomer",
      projects,
      onScreenProjectId: "p1",
      lastActive: { projectId: "p1", conversationId: null, workspaceTool: null, deviceId: null, updatedAt: null },
    });
    expect(r.outcome).toBe("new");
    expect(r.projectId).toBeNull();
  });

  it("named project wins and is stated before writes", () => {
    const r = resolveProject({ message: "fix the header on AAA Roofing", projects, onScreenProjectId: "p3" });
    expect(r.outcome).toBe("existing");
    expect(r.projectId).toBe("p1");
    expect(r.targetStatement).toContain("AAA Roofing");
    expect(r.wrongProjectRisk).toBe(false);
  });

  it("explicit target naming another project flags wrong-project risk", () => {
    const r = resolveProject({
      message: "fix the header on AAA Roofing",
      projects,
      explicitProjectId: "p3",
    });
    expect(r.projectId).toBe("p3");
    expect(r.wrongProjectRisk).toBe(true);
    expect(r.namedProjectId).toBe("p1");
  });

  it("ambiguous similar names ask once with candidates", () => {
    const r = resolveProject({ message: "fix the AAA header", projects });
    expect(r.outcome).toBe("ambiguous");
    expect(r.candidates.map((c) => c.id)).toEqual(expect.arrayContaining(["p1", "p2"]));
  });

  it("existing work falls back conversation → on-screen → last-active", () => {
    const base = { message: "fix the header", projects };
    expect(resolveProject({ ...base, conversationProjectId: "p2", onScreenProjectId: "p1" }).projectId).toBe("p2");
    expect(resolveProject({ ...base, onScreenProjectId: "p1" }).source).toBe("on_screen");
    const r = resolveProject({
      ...base,
      lastActive: { projectId: "p3", conversationId: null, workspaceTool: null, deviceId: null, updatedAt: null },
    });
    expect(r.projectId).toBe("p3");
    expect(r.source).toBe("last_active");
  });

  it("foreign or stale ids never resolve", () => {
    const r = resolveProject({
      message: "fix the header",
      projects,
      explicitProjectId: "someone-elses",
      conversationProjectId: "gone",
      lastActive: { projectId: "gone", conversationId: null, workspaceTool: null, deviceId: null, updatedAt: null },
    });
    expect(r.projectId).not.toBe("someone-elses");
    expect(r.outcome).toBe("ambiguous");
  });

  it("system/generic rows never match by name", () => {
    const r = resolveProject({ message: "fix Global LiTT please", projects });
    expect(r.projectId).not.toBe("sys");
  });
});

describe("restore context", () => {
  it("validates ownership and rejects system/stale", () => {
    const ctx = { projectId: "p1", conversationId: "c1", workspaceTool: "code", deviceId: "phone", updatedAt: "2026-12-16T00:00:00Z" };
    expect(validateRestoreContext(ctx, projects)?.projectName).toBe("AAA Roofing");
    expect(validateRestoreContext({ ...ctx, projectId: "sys" }, projects)).toBeNull();
    expect(validateRestoreContext({ ...ctx, projectId: "gone" }, projects)).toBeNull();
    expect(validateRestoreContext(null, projects)).toBeNull();
  });

  it("starting something new naturally mints clean, zero contamination", () => {
    for (const message of [
      "start something new",
      "let's start fresh",
      "build it from scratch",
      "new idea: a bakery site",
    ]) {
      const r = resolveProject({
        message,
        projects,
        conversationProjectId: "p1",
        onScreenProjectId: "p1",
        lastActive: { projectId: "p1", conversationId: "c1", workspaceTool: "code", deviceId: "d", updatedAt: "2026-12-16T00:00:00Z" },
      });
      expect(r.outcome).toBe("new");
      expect(r.projectId).toBeNull();
      expect(r.projectName).toBeNull();
      expect(r.targetStatement).toBeNull();
      expect(r.candidates).toEqual([]);
    }
  });

  it("remembered indicator is dismissible per project, session only", () => {
    expect(restoreIndicatorDismissalKey("p1")).toContain("p1");
    expect(shouldShowRestoreIndicator({ projectId: "p1" }, null)).toBe(true);
    expect(shouldShowRestoreIndicator({ projectId: "p1" }, "p1")).toBe(false);
    // A different remembered project still shows after dismissing p1.
    expect(shouldShowRestoreIndicator({ projectId: "p2" }, "p1")).toBe(true);
    expect(shouldShowRestoreIndicator(null, null)).toBe(false);
  });

  it("merge is last-writer-wins", () => {
    const a = { projectId: "p1", conversationId: null, workspaceTool: null, deviceId: "pc", updatedAt: "2026-12-16T10:00:00Z" };
    const b = { ...a, projectId: "p2", deviceId: "phone", updatedAt: "2026-12-16T11:00:00Z" };
    expect(mergeLastActive(a, b).projectId).toBe("p2");
    expect(mergeLastActive(b, a).projectId).toBe("p2");
  });
});
