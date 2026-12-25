import { describe, expect, it } from "vitest";
import { initialWorkspaceMode, workspaceReducer } from "./workspace-controller";
describe("workspace controller", () => { it("defaults chat only", () => { expect(initialWorkspaceMode).toBe("CHAT_ONLY"); expect(workspaceReducer("CHAT_ONLY",{type:"OPEN_TOOL"})).toBe("CHAT_WITH_TOOL"); expect(workspaceReducer("CHAT_WITH_TOOL",{type:"FOCUS_TOOL"})).toBe("TOOL_FOCUS"); expect(workspaceReducer("TOOL_FOCUS",{type:"ESCAPE"})).toBe("CHAT_ONLY"); expect(workspaceReducer("CHAT_WITH_TOOL",{type:"RESTORE"})).toBe("CHAT_ONLY"); }); });
