export type WorkspaceMode = "CHAT_ONLY" | "CHAT_WITH_TOOL" | "TOOL_FOCUS";
export type WorkspaceAction = { type: "OPEN_TOOL" } | { type: "CLOSE_TOOL" } | { type: "FOCUS_TOOL" } | { type: "EXIT_FOCUS" } | { type: "TOGGLE_BOARD" } | { type: "ESCAPE" } | { type: "RESTORE" };
export const initialWorkspaceMode: WorkspaceMode = "CHAT_ONLY";
export function workspaceReducer(mode: WorkspaceMode, action: WorkspaceAction): WorkspaceMode {
  switch (action.type) {
    case "OPEN_TOOL": return "CHAT_WITH_TOOL";
    case "CLOSE_TOOL": case "ESCAPE": case "RESTORE": return "CHAT_ONLY";
    case "FOCUS_TOOL": return "TOOL_FOCUS";
    case "EXIT_FOCUS": return "CHAT_WITH_TOOL";
    case "TOGGLE_BOARD": return mode === "CHAT_ONLY" ? "CHAT_WITH_TOOL" : "CHAT_ONLY";
  }
}
