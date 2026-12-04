import { describe, it, expect } from "vitest";
import { isCapabilityQuestion, formatCapabilities } from "../lib/capability-answer.js";

describe("isCapabilityQuestion", () => {
  it("matches explicit capability asks", () => {
    for (const q of [
      "what can you do",
      "What can you do?",
      "what do you do",
      "what are your capabilities",
      "what are your features",
      "what tools do you have",
      "what capabilities are available",
      "list your capabilities",
      "show me your features",
      "capabilities",
    ]) {
      expect(isCapabilityQuestion(q.toLowerCase()), q).toBe(true);
    }
  });

  it("does not hijack real requests", () => {
    for (const q of [
      "what can you do to fix this bug",
      "help me fix the login page",
      "what do you think about this approach",
      "list files in src",
      "show me the diff",
      "what is the capital of france",
      "run the tests",
    ]) {
      expect(isCapabilityQuestion(q.toLowerCase()), q).toBe(false);
    }
  });
});

describe("formatCapabilities", () => {
  it("lists only registered tools with truthful read-only flags", () => {
    const text = formatCapabilities("act");
    // Every advertised id is a real registered tool.
    for (const id of [
      "project.status",
      "project.read_file",
      "project.write_file",
      "project.list_files",
      "project.run",
      "web.search",
      "browser.navigate",
    ]) {
      expect(text).toContain(`\`${id}\``);
    }
    // Mutating tools are marked approval-gated; read-only are not.
    expect(text).toContain("`project.write_file` —");
    expect(text).toMatch(/`project\.write_file`[^\n]*approval-gated/);
    expect(text).not.toMatch(/`project\.status`[^\n]*approval-gated/);
    expect(text).toContain("Slash commands");
  });

  it("states PLAN mode restrictions truthfully", () => {
    const plan = formatCapabilities("plan");
    expect(plan).toContain("PLAN mode");
    const act = formatCapabilities("act");
    expect(act).not.toContain("PLAN mode is active");
  });
});
