import { describe, it, expect } from "vitest";
import { classifyStudioNewProjectRequest } from "./new-project-guard";

/**
 * The new-project guard's decision contract (incident 2026-12-05: a
 * create-new-project request inside the "Benchmark Roofing Test Dec 5"
 * chat produced build approval cards against Benchmark). The route
 * acts on exactly these three outcomes — create the named project,
 * stop and ask, or leave the turn completely untouched.
 */
describe("classifyStudioNewProjectRequest", () => {
  it("creates when the request names the project (quoted)", () => {
    expect(
      classifyStudioNewProjectRequest(
        'Create a new project called "QA Disposable Roofing Dec 5" and build a roofing website in it',
      ),
    ).toEqual({ kind: "create", name: "QA Disposable Roofing Dec 5" });
  });

  it("creates when the request names the project (unquoted, cut at the conjunction)", () => {
    expect(
      classifyStudioNewProjectRequest(
        "Start a new project named Roofing QA and build a site in it",
      ),
    ).toEqual({ kind: "create", name: "Roofing QA" });
  });

  it("creates for a polite command form with a quoted name", () => {
    expect(
      classifyStudioNewProjectRequest(
        'Please create a new project called "Sterling" for a client',
      ),
    ).toEqual({ kind: "create", name: "Sterling" });
  });

  it("asks when an explicit new-project request carries no name", () => {
    expect(
      classifyStudioNewProjectRequest(
        "Create a new project and build a disposable roofing site in it",
      ),
    ).toEqual({ kind: "ask" });
    expect(
      classifyStudioNewProjectRequest("Make a new project for my bakery site"),
    ).toEqual({ kind: "ask" });
  });

  it("ignores discussion and questions about creating projects", () => {
    expect(classifyStudioNewProjectRequest("How do I create a new project?")).toEqual({
      kind: "none",
    });
    expect(
      classifyStudioNewProjectRequest("Should I create a new project for this site?"),
    ).toEqual({ kind: "none" });
    expect(
      classifyStudioNewProjectRequest("Can I create a new project with a custom domain?"),
    ).toEqual({ kind: "none" });
  });

  it("ignores work framed on the current project", () => {
    expect(classifyStudioNewProjectRequest("Add a new page to this project")).toEqual({
      kind: "none",
    });
    expect(classifyStudioNewProjectRequest("Create a new component for my app")).toEqual({
      kind: "none",
    });
    expect(classifyStudioNewProjectRequest("Fix the header in my project")).toEqual({
      kind: "none",
    });
  });

  it("ignores new-deliverable phrasing with no project ask", () => {
    // The dashboard composer owns deliverable-first creation; in an
    // open project's chat this stays ordinary in-project work.
    expect(classifyStudioNewProjectRequest("Build a new website for my bakery")).toEqual({
      kind: "none",
    });
    expect(classifyStudioNewProjectRequest("build a landing page")).toEqual({
      kind: "none",
    });
  });

  it("ignores empty and ordinary messages", () => {
    expect(classifyStudioNewProjectRequest("")).toEqual({ kind: "none" });
    expect(classifyStudioNewProjectRequest("hello there")).toEqual({ kind: "none" });
  });
});
