/**
 * Mission-lane risk badges — a read-only command must not be labelled
 * [WRITE].
 *
 * The gateway classifies every unknown executable as elevated /
 * arbitrary_code, and the approval card rendered that as [WRITE] even for
 * `systeminfo`. The badge now asks the SAME read-only allowlist the
 * machine lane refuses on. The approval itself is untouched: the human is
 * still asked, and anything not provably read-only still reads as
 * WRITE/DELETE/SYSTEM.
 */

import { describe, it, expect } from "vitest";
import { riskBadge } from "../ink/runtime-state.js";
import { ApprovalBridge } from "../ink/approval-bridge.js";
import type { ExecutionRequest } from "@litt/agent-core";

const request = (toolId: string, inputs: Record<string, unknown>): ExecutionRequest => ({
  toolId,
  inputs,
  cwd: process.cwd(),
  mode: "act",
  identity: {
    tenantId: "t",
    userId: "u",
    actorId: "u",
    trusted: false,
    interaction: "interactive",
  },
});

describe("riskBadge — read-only commands are labelled READ", () => {
  it("labels a proven read-only elevated command READ", () => {
    expect(riskBadge("elevated", "arbitrary_code", true)).toBe("READ");
  });

  it("keeps the elevated label when the command is not proven read-only", () => {
    expect(riskBadge("elevated", "arbitrary_code", false)).toBe("WRITE");
    expect(riskBadge("elevated")).toBe("WRITE");
  });

  it("never downgrades a dangerous command, even if flagged read-only", () => {
    expect(riskBadge("dangerous", "destructive", true)).toBe("DELETE");
    expect(riskBadge("dangerous", null, true)).toBe("SYSTEM");
  });
});

describe("ApprovalBridge — readOnly is derived from the exact command", () => {
  it("marks a provably read-only project.run request", async () => {
    const bridge = new ApprovalBridge();
    void bridge.request(request("project.run", { command: "systeminfo", args: [] }), {
      level: "elevated",
      capability: "arbitrary_code",
    } as never);
    expect(bridge.pending?.readOnly).toBe(true);
    // Still a human decision — the bridge is waiting, not auto-approving.
    expect(bridge.pending?.risk).toBe("elevated");
    bridge.cancel();
  });

  it("does not mark a mutating command read-only", () => {
    const bridge = new ApprovalBridge();
    void bridge.request(request("project.run", { command: "sc", args: ["stop", "sshd"] }), {
      level: "elevated",
      capability: "arbitrary_code",
    } as never);
    expect(bridge.pending?.readOnly).toBe(false);
    bridge.cancel();
  });

  it("does not mark a write approval read-only", () => {
    const bridge = new ApprovalBridge();
    void bridge.request(request("project.write_file", { path: "a.txt", content: "x" }), null);
    expect(bridge.pending?.readOnly).toBe(false);
    bridge.cancel();
  });

  it("does not mark a command with no executable read-only", () => {
    const bridge = new ApprovalBridge();
    void bridge.request(request("project.run", { args: ["--version"] }), null);
    expect(bridge.pending?.readOnly).toBe(false);
    bridge.cancel();
  });
});
