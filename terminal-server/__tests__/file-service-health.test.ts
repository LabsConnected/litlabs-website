import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFileServiceHealthProbe, probeFileServiceHealth } from "../workspace/file-service-health";

const configured = { authConfigured: true, internalServiceConfigured: true, workspaceRoot: "fixture" };
describe("terminal file-service readiness", () => {
  it("checks a real configured directory and fails closed for file/missing paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "litt-file-readiness-"));
    try {
      const root = join(directory, "workspace");
      const ordinaryFile = join(directory, "file");
      await mkdir(root);
      await writeFile(ordinaryFile, "fixture");
      expect(await probeFileServiceHealth({ ...configured, workspaceRoot: root }))
        .toEqual({ readiness: "ready", reason: null });
      for (const workspaceRoot of [ordinaryFile, join(directory, "missing")]) {
        expect(await probeFileServiceHealth({ ...configured, workspaceRoot }))
          .toEqual({ readiness: "not_ready", reason: "workspace_unavailable" });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([{ authConfigured: false }, { internalServiceConfigured: false }, { workspaceRoot: "" }])("rejects incomplete configuration", async (override) => {
    const inspect = vi.fn();
    expect(await createFileServiceHealthProbe(inspect)({ ...configured, ...override }))
      .toEqual({ readiness: "not_ready", reason: "service_not_configured" });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("bounds and coalesces a stalled filesystem probe", async () => {
    const inspect = vi.fn(() => new Promise<never>(() => {}));
    const probe = createFileServiceHealthProbe(inspect, 5);
    expect(await Promise.all([probe(configured), probe(configured), probe(configured)]))
      .toEqual(Array(3).fill({ readiness: "not_ready", reason: "workspace_unavailable" }));
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(await probe(configured)).toEqual({ readiness: "not_ready", reason: "workspace_unavailable" });
    expect(inspect).toHaveBeenCalledTimes(1);
  });
});
