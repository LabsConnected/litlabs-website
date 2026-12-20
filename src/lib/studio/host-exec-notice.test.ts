import { describe, it, expect, beforeEach } from "vitest";
import {
  HOST_EXEC_ATTEMPT_EVENT,
  clearHostExecNoticeDismissal,
  dismissHostExecNotice,
  hostExecNoticeDismissalKey,
  isHostExecNoticeDismissed,
  noteHostExecAttempt,
} from "./host-exec-notice";

describe("host-exec-notice show-once memory", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("keys the dismissal per project", () => {
    expect(hostExecNoticeDismissalKey("proj-a")).toBe(
      "litt:host-exec-notice-dismissed:proj-a",
    );
    expect(hostExecNoticeDismissalKey("proj-b")).not.toBe(
      hostExecNoticeDismissalKey("proj-a"),
    );
  });

  it("defaults to not dismissed and records a dismissal for one project only", () => {
    expect(isHostExecNoticeDismissed("proj-a")).toBe(false);
    dismissHostExecNotice("proj-a");
    expect(isHostExecNoticeDismissed("proj-a")).toBe(true);
    // A different project keeps its own first showing.
    expect(isHostExecNoticeDismissed("proj-b")).toBe(false);
  });

  it("clear hook removes one project's dismissal, or all of them", () => {
    dismissHostExecNotice("proj-a");
    dismissHostExecNotice("proj-b");
    clearHostExecNoticeDismissal("proj-a");
    expect(isHostExecNoticeDismissed("proj-a")).toBe(false);
    expect(isHostExecNoticeDismissed("proj-b")).toBe(true);
    clearHostExecNoticeDismissal();
    expect(isHostExecNoticeDismissed("proj-b")).toBe(false);
  });

  it("noteHostExecAttempt dispatches the attempt event carrying the project id", () => {
    expect(HOST_EXEC_ATTEMPT_EVENT).toBe("studio:host-exec-attempt");
    const seen: unknown[] = [];
    const handler = (event: Event) =>
      seen.push((event as CustomEvent<{ projectId?: unknown }>).detail);
    window.addEventListener(HOST_EXEC_ATTEMPT_EVENT, handler);
    noteHostExecAttempt("proj-a");
    window.removeEventListener(HOST_EXEC_ATTEMPT_EVENT, handler);
    expect(seen).toEqual([{ projectId: "proj-a" }]);
  });
});
