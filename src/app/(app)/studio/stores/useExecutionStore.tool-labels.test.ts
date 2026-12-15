import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { toolRegistry } from "@/lib/litt-intelligence/tool-registry";
import {
  GENERIC_TOOL_LABEL,
  customerToolLabel,
  feedSSEEventToExecutionStore,
  isLowLevelTool,
  useExecutionStore,
} from "./useExecutionStore";
import { executionDetailsFor } from "../components/StudioTranscript";
import type { ChatMessage } from "./useStudioAgentStore";

/**
 * FR-078 — raw tool IDs must never render in customer-visible chat
 * progress. The humanization layer used to cover only the underscore
 * canonical IDs; station-action delegate IDs (files.list, code.writeFile,
 * deploy.preview) fell through to `toolId.replace(/_/g, " ")`, which left
 * dotted/camelCase IDs verbatim. These tests pin: an explicit plain-words
 * label for every registered tool ID and every station alias, a generic
 * human fallback for unknown IDs, and the low-level (behind Details)
 * classification for the station read/list tools.
 */

describe("customerToolLabel — every registered tool ID has a human label", () => {
  it("covers every tool in the registry with an explicit label, never the raw ID", () => {
    const tools = toolRegistry.list();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const label = customerToolLabel(tool.id);
      expect(label, `${tool.id} must have an explicit customer label`).not.toBe(GENERIC_TOOL_LABEL);
      expect(label).not.toBe(tool.id);
      expect(label).not.toContain(tool.id);
    }
  });

  it("covers every station-action delegate ID registered in station-control", () => {
    const stationsDir = join(__dirname, "../../../../lib/station-control/stations");
    const aliasIds = new Set<string>();
    for (const file of readdirSync(stationsDir)) {
      if (!file.endsWith(".ts")) continue;
      const source = readFileSync(join(stationsDir, file), "utf8");
      for (const match of source.matchAll(/setDelegateToolId\(\s*"([^"]+)"/g)) {
        aliasIds.add(match[1]);
      }
    }
    expect(aliasIds.size).toBeGreaterThan(0);
    for (const aliasId of aliasIds) {
      const label = customerToolLabel(aliasId);
      expect(label, `${aliasId} must have an explicit customer label`).not.toBe(GENERIC_TOOL_LABEL);
      expect(label).not.toContain(aliasId);
    }
  });

  it("labels the station-action families in plain customer words", () => {
    expect(customerToolLabel("files.list")).toBe("Listed your files");
    expect(customerToolLabel("files.read")).toBe("Read a file");
    expect(customerToolLabel("files.write")).toBe("Wrote a file");
    expect(customerToolLabel("code.readFile")).toBe("Read a file");
    expect(customerToolLabel("code.writeFile")).toBe("Wrote a file");
    expect(customerToolLabel("code.search")).toBe("Searched the code");
    expect(customerToolLabel("deploy.preview")).toBe("Updated the preview");
    expect(customerToolLabel("deploy.status")).toBe("Checked the deployment");
    expect(customerToolLabel("checks.build")).toBe("Built your project");
    expect(customerToolLabel("preview.screenshot")).toBe("Took a preview screenshot");
    expect(customerToolLabel("browser.readDom")).toBe("Looked at the page");
    expect(customerToolLabel("git.branch")).toBe("Checked branches");
  });

  it("keeps the pre-existing underscore canonical labels unchanged", () => {
    expect(customerToolLabel("read_file")).toBe("Reading file");
    expect(customerToolLabel("edit_file")).toBe("Editing file");
    expect(customerToolLabel("list_files")).toBe("Inspecting project files");
    expect(customerToolLabel("search_code")).toBe("Searching code");
    expect(customerToolLabel("create_preview")).toBe("Creating preview");
  });
});

describe("customerToolLabel — unknown IDs fall back to a generic human phrase", () => {
  it("never renders a raw dotted, camelCase, or underscore ID", () => {
    for (const unknown of ["mystery.tool_X", "foo.barBaz", "some_future_tool", ""]) {
      const label = customerToolLabel(unknown);
      expect(label).toBe(GENERIC_TOOL_LABEL);
      if (unknown) expect(label).not.toContain(unknown);
    }
  });
});

describe("isLowLevelTool — station reads hide behind Details like their counterparts", () => {
  it("classifies the read/list family as low level across ID families", () => {
    for (const id of ["read_file", "list_files", "inspect_project_files", "files.list", "files.read", "code.readFile"]) {
      expect(isLowLevelTool(id), id).toBe(true);
    }
  });

  it("keeps mutations and customer-facing actions visible", () => {
    for (const id of ["files.write", "code.writeFile", "deploy.preview", "project.deploy", "edit_file", undefined, ""]) {
      expect(isLowLevelTool(id), String(id)).toBe(false);
    }
  });
});

describe("execution store — streamed tool events carry human summaries", () => {
  beforeEach(() => {
    useExecutionStore.getState().reset();
    useExecutionStore.getState().startRun();
  });

  function lastEvent() {
    const events = useExecutionStore.getState().events;
    return events[events.length - 1];
  }

  it("a station list event shows its label and is low level", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "files.list" });
    expect(lastEvent().summary).toBe("Listed your files");
    expect(lastEvent().lowLevel).toBe(true);
  });

  it("a station read result shows its label and is low level", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "code.readFile", success: true });
    expect(lastEvent().summary).toBe("Read a file");
    expect(lastEvent().lowLevel).toBe(true);
  });

  it("a station write stays visible with its label", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "code.writeFile" });
    expect(lastEvent().summary).toBe("Wrote a file");
    expect(lastEvent().lowLevel).toBeFalsy();
  });

  it("a deploy preview result shows its label, not the raw ID", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "deploy.preview", success: true });
    expect(lastEvent().summary).toBe("Updated the preview");
    expect(lastEvent().lowLevel).toBeFalsy();
  });

  it("an unknown tool ID renders the generic phrase, never the raw ID", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "mystery.tool_X" });
    expect(lastEvent().summary).toBe(GENERIC_TOOL_LABEL);
    expect(lastEvent().summary).not.toContain("mystery.tool_X");
  });

  it("a server summary equal to the tool ID is replaced by the label", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "files.list", summary: "files.list" });
    expect(lastEvent().summary).toBe("Listed your files");
  });

  it("a result whose server summary echoes the tool ID is replaced by the label", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "code.writeFile", summary: "code.writeFile", success: true });
    expect(lastEvent().summary).toBe("Wrote a file");
  });

  it("a real server summary still wins over the label", () => {
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "files.write", summary: "Wrote index.html" });
    expect(lastEvent().summary).toBe("Wrote index.html");
  });
});

describe("StudioTranscript executionDetailsFor — Details records never show raw IDs", () => {
  it("labels summary-less records through customerToolLabel", () => {
    const message = {
      id: "msg-1",
      toolActivity: [
        { toolId: "code.writeFile", success: true },
        { toolId: "deploy.preview", success: true },
        { toolId: "files.list", success: true },
        { toolId: "mystery.tool_X", success: false },
        { toolId: "edit_file", success: true, summary: "Editing index.html" },
      ],
    } as unknown as ChatMessage;

    const details = executionDetailsFor(message);
    expect(details.map((d) => d.summary)).toEqual([
      "Wrote a file",
      "Updated the preview",
      "Listed your files",
      GENERIC_TOOL_LABEL,
      "Editing index.html",
    ]);
    for (const d of details) {
      expect(d.summary).not.toContain("code.writeFile");
      expect(d.summary).not.toContain("deploy.preview");
      expect(d.summary).not.toContain("mystery.tool_X");
    }
  });
});
