import { describe, it, expect } from "vitest";
import { describeProjectState, STALE_PROVISIONING_MS } from "./project-state";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe("describeProjectState — reference derivation (used by /projects)", () => {
  it("fresh provisioning reads as Preparing with no retry", () => {
    const s = describeProjectState(
      { workspaceStatus: "provisioning", runtimeStatus: "stopped", updatedAt: iso(60_000) },
      NOW,
    );
    expect(s.label).toBe("Preparing");
    expect(s.canRetry).toBe(false);
  });

  it("provisioning past the stale window reads as Stalled with retry", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "provisioning",
        runtimeStatus: "stopped",
        updatedAt: iso(STALE_PROVISIONING_MS + 60_000),
      },
      NOW,
    );
    expect(s.label).toBe("Stalled");
    expect(s.detail).toBe(
      "Setup has been stuck for a while. Retry to pick it back up.",
    );
    expect(s.canRetry).toBe(true);
  });

  it("workspace ready + runtime ready reads as Preview ready (not Live)", () => {
    const s = describeProjectState(
      { workspaceStatus: "ready", runtimeStatus: "ready", updatedAt: iso(1000) },
      NOW,
    );
    expect(s.label).toBe("Preview ready");
  });

  it("workspace ready alone reads as Saved (specific state, not a vague Ready)", () => {
    const s = describeProjectState(
      { workspaceStatus: "ready", runtimeStatus: "stopped", updatedAt: iso(1000) },
      NOW,
    );
    expect(s.label).toBe("Saved");
  });

  it("workspace ready with a served preview URL reads as Preview ready even when the runtime never started (static preview)", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        previewUrl: "https://example.com/sites/project/abc",
      },
      NOW,
    );
    expect(s.label).toBe("Preview ready");
    expect(s.detail).toBeNull();
  });

  it("workspace ready with a null preview URL still reads as Saved", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        previewUrl: null,
      },
      NOW,
    );
    expect(s.label).toBe("Saved");
  });

  it("failed workspace carrying HOST_EXECUTION_DISABLED reads as unavailable with NO retry", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "failed",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        workspaceError:
          'Workspace prepare failed (503): {"error":"Execution is unavailable on this deployment.","code":"HOST_EXECUTION_DISABLED"}',
      },
      NOW,
    );
    expect(s.label).toBe("Repo workspace unavailable");
    expect(s.canRetry).toBe(false);
    expect(s.detail).toMatch(/secure sandbox/i);
  });

  it("failed workspace carrying HOST_EXECUTION_DISABLED reads as a retryable Setup failed when the sandbox IS available", () => {
    // Stored-refusal fix (2026-11-14): the stored code records a
    // prepare refused by the pre-sandbox host policy. With sandboxed
    // execution available — the same truth Studio's workspace-state
    // route acts on — the card must not keep presenting the project
    // as permanently unavailable; retry is exactly how the stored
    // error gets cleared.
    const s = describeProjectState(
      {
        workspaceStatus: "failed",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        workspaceError:
          'Workspace prepare failed (503): {"error":"Execution is unavailable on this deployment.","code":"HOST_EXECUTION_DISABLED"}',
        sandboxAvailable: true,
      },
      NOW,
    );
    expect(s.label).toBe("Setup failed");
    expect(s.canRetry).toBe(true);
    // The serialized refusal payload is not user-facing copy.
    expect(s.detail).toBe(
      "Workspace setup failed before it finished. Your project is safe.",
    );
    expect(s.detail).not.toMatch(/HOST_EXECUTION_DISABLED/);
  });

  it("failed workspace carrying HOST_EXECUTION_DISABLED stays unavailable when the sandbox probe says no", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "error",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        workspaceError:
          'Workspace prepare failed (503): {"error":"Execution is unavailable on this deployment.","code":"HOST_EXECUTION_DISABLED"}',
        sandboxAvailable: false,
      },
      NOW,
    );
    expect(s.label).toBe("Repo workspace unavailable");
    expect(s.canRetry).toBe(false);
  });

  it("sandbox availability does not soften an ordinary setup failure's detail", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "failed",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        workspaceError: "Provisioning timed out",
        sandboxAvailable: true,
      },
      NOW,
    );
    expect(s.label).toBe("Setup failed");
    expect(s.detail).toContain("Provisioning timed out");
    expect(s.canRetry).toBe(true);
  });

  it("failed workspace reads as Setup failed with retry", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "failed",
        runtimeStatus: "stopped",
        updatedAt: iso(1000),
        workspaceError: "Provisioning timed out",
      },
      NOW,
    );
    expect(s.label).toBe("Setup failed");
    expect(s.detail).toContain("Provisioning timed out");
    expect(s.canRetry).toBe(true);
  });

  it("internal provisioning diagnostics never render raw on the card", () => {
    // Studio journey QA (2026-12-18): a card showed the raw internal
    // error "Workspace not provisioned". The stored workspaceError is
    // a provisioning-layer diagnostic; the card must show the plain
    // honest state with Retry setup as the next step instead.
    for (const workspaceError of [
      "Workspace not provisioned",
      "Workspace not ready (current: not_prepared)",
      "Workspace root missing",
      "Project has no valid source for workspace provisioning",
      "Workspace provisioning did not settle",
    ]) {
      const s = describeProjectState(
        {
          workspaceStatus: "failed",
          runtimeStatus: "stopped",
          updatedAt: iso(1000),
          workspaceError,
        },
        NOW,
      );
      expect(s.label).toBe("Setup failed");
      expect(s.detail).toBe(
        "Workspace setup failed before it finished. Your project is safe.",
      );
      expect(s.detail).not.toContain(workspaceError);
      expect(s.canRetry).toBe(true);
    }
  });

  it("the walk's raw runtime refusal never renders on the card (walk fix, 2026-12-18)", () => {
    // Larry's screenshot, 2026-12-18 16:58 ET: the litlabs-website
    // card printed this stored runtimeError verbatim, JSON and all.
    const raw =
      'Preview start failed (503): {"error":"Host execution is disabled in production (preview.start); a verified sandbox is required","code":"HOST_EXECUTION_DISABLED"}';
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "failed",
        updatedAt: iso(1000),
        runtimeError: raw,
      },
      NOW,
    );
    expect(s.label).toBe("Repo workspace unavailable");
    expect(s.detail).not.toContain("HOST_EXECUTION_DISABLED");
    expect(s.detail).not.toContain("503");
    expect(s.detail).not.toContain("{");
    expect(s.detail).not.toContain(raw);
    expect(s.canRetry).toBe(false);
  });

  it("a stale runtime HOST_EXECUTION_DISABLED verdict reads as plain Preview failed when the sandbox IS available", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "failed",
        updatedAt: iso(1000),
        runtimeError:
          'Preview start failed (503): {"error":"Host execution is disabled in production","code":"HOST_EXECUTION_DISABLED"}',
        sandboxAvailable: true,
      },
      NOW,
    );
    expect(s.label).toBe("Preview failed");
    expect(s.detail).toBe(
      "The preview failed to start. Your files are safe — open the project to try again.",
    );
  });

  it("any runtime error embedding JSON, a machine code, or a status number falls back to plain words", () => {
    for (const runtimeError of [
      'Preview start failed (503): {"error":"boom"}',
      "Preview start failed: WORKSPACE_NOT_PROVISIONED",
      "Preview start failed with status 502 from the host",
      "Preview start failed: Workspace not provisioned",
    ]) {
      const s = describeProjectState(
        {
          workspaceStatus: "ready",
          runtimeStatus: "failed",
          updatedAt: iso(1000),
          runtimeError,
        },
        NOW,
      );
      expect(s.label).toBe("Preview failed");
      expect(s.detail).toBe(
        "The preview failed to start. Your files are safe — open the project to try again.",
      );
      expect(s.detail).not.toContain(runtimeError);
    }
  });

  it("failed runtime reads as Preview failed", () => {
    const s = describeProjectState(
      { workspaceStatus: "ready", runtimeStatus: "failed", updatedAt: iso(1000) },
      NOW,
    );
    expect(s.label).toBe("Preview failed");
  });

  it("slept-service runtime 404 reads as Preview asleep without raw JSON or request id", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "failed",
        updatedAt: iso(1000),
        runtimeError:
          'Preview start failed (404): {"status":"error","code":404,"message":"Application not found","request_id":"HWG-example"}',
      },
      NOW,
    );
    expect(s.label).toBe("Preview asleep");
    expect(s.detail).toBe(
      "Preview service is asleep right now. Your files are safe. Tap Retry to check again.",
    );
    expect(s.previewAsleep).toBe(true);
    expect(s.canRetry).toBe(false);
    expect(s.detail).not.toMatch(/Application not found|request_id|HWG-example|\{/);
  });

  it("other raw provider payloads do not leak request ids into card detail", () => {
    const s = describeProjectState(
      {
        workspaceStatus: "ready",
        runtimeStatus: "failed",
        updatedAt: iso(1000),
        runtimeError: '{"message":"boom","request_id":"secret-id"}',
      },
      NOW,
    );
    expect(s.label).toBe("Preview failed");
    expect(s.detail).not.toMatch(/request_id|secret-id|\{/);
  });
});
