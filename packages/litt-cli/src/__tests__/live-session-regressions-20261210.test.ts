/**
 * Live-session regressions (2026-12-10).
 *
 * Each test pins one defect observed in Larry's real Windows/Android
 * session, using the exact prompt from that session:
 *
 *   1. "Read package.json verbatim"           → deterministic read, verbatim
 *   2. "List directories inside packages"     → deterministic directory list
 *   3. verification wording                   → no doubled verdict text
 *   4. footer                                 → no permanent "Act" label
 */
import { describe, it, expect } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import React from "react";
import { Writable } from "node:stream";
import { render } from "ink";
import { RuntimeStore } from "@litt/agent-core";
import type { VerificationResult } from "@litt/agent-core";
import { classifyIntent } from "../lib/intent.js";
import { isVerbatimReadRequest, matchReadTools } from "../lib/read-lane.js";
import { planDirectOps } from "../lib/direct-ops.js";
import { formatDeterministicReadAnswer, type ReadToolResult } from "../lib/read-lane.js";
import { verifyRepositoryFileRead } from "../lib/file-read-evidence.js";
import { finalizeMissionRun } from "../lib/mission-finalize.js";
import { StatusBar } from "../ink/status-bar.js";

const ROOT = path.join(os.tmpdir(), "litt-live-regressions");

// ─── 1. Verbatim file reading ────────────────────────────────────────

describe("\"Read package.json verbatim\"", () => {
  it("is classified READ and resolves to project.read_file", () => {
    expect(classifyIntent("Read package.json verbatim")).toBe("read");
    const m = matchReadTools("Read package.json verbatim");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(1);
    expect(m!.calls[0]).toMatchObject({
      toolId: "project.read_file",
      args: { path: "package.json" },
    });
    // A verbatim request is never a synthesis request — summarizing it is
    // the reported failure.
    expect(m!.needsSynthesis).toBe(false);
    expect(isVerbatimReadRequest("Read package.json verbatim")).toBe(true);
  });

  it("is planned deterministically (no model round trip)", () => {
    const ops = planDirectOps("Read package.json verbatim");
    expect(ops).toMatchObject([
      { kind: "tool", toolId: "project.read_file", args: { path: "package.json" } },
    ]);
  });

  it("\"full contents\" resolves to the file, never a phrase as the path", () => {
    const ops = planDirectOps("Read the full contents of package.json");
    expect(ops).toMatchObject([{ toolId: "project.read_file", args: { path: "package.json" } }]);
    const m = matchReadTools("Read the full contents of package.json");
    expect(m?.calls[0]).toMatchObject({ toolId: "project.read_file", args: { path: "package.json" } });
  });

  it("a model summary is replaced by the file's real bytes", () => {
    const content = '{\n  "name": "example",\n  "version": "1.0.0"\n}';
    const verdict = verifyRepositoryFileRead({
      question: "Read package.json verbatim",
      answer: "This is a Node project named example, version 1.0.0.",
      evidence: [{ path: "package.json", content }],
      root: ROOT,
      readOnly: true,
      verbatim: true,
    });
    expect(verdict.replaced).toBe(true);
    expect(verdict.verified).toBe(true);
    expect(verdict.content).toBe(content);
  });
});

// ─── 2. Directory listing ────────────────────────────────────────────

describe("\"List directories inside packages\"", () => {
  it("routes to a bounded read of that directory, not a repo search", () => {
    expect(classifyIntent("List directories inside packages")).toBe("read");
    const m = matchReadTools("List directories inside packages");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(1);
    expect(m!.calls[0]).toMatchObject({
      toolId: "project.list_files",
      args: { path: "packages" },
      dirsOnly: true,
    });
    expect(m!.needsSynthesis).toBe(false);
  });

  it("the direct planner resolves the same path (never \"side packages\")", () => {
    expect(planDirectOps("List directories inside packages")).toMatchObject([
      { toolId: "project.list_files", args: { path: "packages" } },
    ]);
    expect(planDirectOps("List the directories inside the packages folder")).toMatchObject([
      { toolId: "project.list_files", args: { path: "packages" } },
    ]);
  });

  it("prints directory names, not file entries", () => {
    const result: ReadToolResult = {
      toolId: "project.list_files",
      label: "List packages",
      ms: 2,
      dirsOnly: true,
      result: {
        status: "success",
        success: true,
        message: "4 entries",
        data: {
          path: "packages",
          files: [
            { name: "litt-cli", type: "dir" },
            { name: "litt-agent-core", type: "dir" },
            { name: "package.json", type: "file" },
            { name: "README.md", type: "file" },
          ],
        },
      } as never,
    };
    const answer = formatDeterministicReadAnswer([result])!;
    expect(answer).toContain("Subdirectories in `packages` (2)");
    expect(answer).toContain("litt-cli/");
    expect(answer).toContain("litt-agent-core/");
    expect(answer).not.toContain("package.json");
  });
});

// ─── 3. Verification wording ─────────────────────────────────────────

function proven(message: string): VerificationResult {
  return {
    proven: true,
    status: "proven",
    checks: [],
    totalDurationMs: 1,
    message,
    runId: "r",
    ranChecks: ["evidence"],
    skippedChecks: [],
  };
}

describe("verification messages are stated once", () => {
  it("inspection verdict is not doubled", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "inspect", mode: "act", projectRoot: ROOT });
    const step = await store.addMissionStep({ title: "Inspect repository baseline", allowedActionScope: ["inspect"] });
    // The real controller starts the step and sets the verifying phase
    // before finalize.
    await store.setCurrentStep(step!.id).catch(() => {});
    await store.setMissionVerifying();
    const out = await finalizeMissionRun({
      store,
      termination: "complete",
      verification: proven("REQUESTED TASK VERIFIED — Evidence collected: git status succeeded"),
      readOnly: true,
    });
    expect(out.outcome).toBe("complete");
    expect(out.summary).toBe("Inspection verified — git status succeeded");
    expect(out.summary).not.toContain("REQUESTED TASK VERIFIED");
  });

  it("failure reason does not repeat its own verdict", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "inspect", mode: "act", projectRoot: ROOT });
    await store.addMissionStep({ title: "Inspect repository baseline", allowedActionScope: ["inspect"] });
    const out = await finalizeMissionRun({
      store,
      termination: "failed",
      verification: {
        proven: false,
        status: "failed",
        checks: [],
        totalDurationMs: 1,
        message: "No successful tool evidence was collected",
        runId: "r",
        ranChecks: [],
        skippedChecks: [],
      },
      readOnly: true,
    });
    expect(out.outcome).toBe("failed");
    expect(out.summary).toBe("No successful tool evidence was collected");
    expect(out.summary).not.toMatch(/Verification not proven:\s*Verification/i);
  });
});

// ─── 4. Footer ───────────────────────────────────────────────────────

class Capture extends Writable {
  columns = 100;
  rows = 30;
  isTTY = true;
  out = "";
  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
    this.out += chunk.toString();
    cb();
  }
}

async function renderBar(mode: "plan" | "act"): Promise<string> {
  const out = new Capture();
  const inst = render(
    React.createElement(StatusBar, {
      project: "demo",
      branch: "main",
      localRuntime: "ready",
      holoState: "IDLE" as never,
      brain: "LiTT Auto",
      activeModel: null,
      activeProvider: null,
      mode,
      isProcessing: false,
      busySince: null,
      approvalSince: null,
      approvalAccumMs: 0,
      approvalCount: 0,
      missionState: null,
      gitModified: 0,
      gitUntracked: 0,
    }),
    { stdout: out as unknown as NodeJS.WriteStream, patchConsole: false },
  );
  await new Promise((r) => setTimeout(r, 60));
  const bytes = out.out;
  inst.unmount();
  return bytes;
}

describe("footer has no permanent mode label", () => {
  it("act mode does not print a standing \"Act\" badge", async () => {
    const bytes = await renderBar("act");
    expect(bytes).not.toContain("Act · ask before changes");
    expect(bytes).not.toMatch(/\bAct\b/);
    // Permission controls stay discoverable.
    expect(bytes).toContain("Tab · mode");
  });

  it("plan mode states the restriction it actually grants", async () => {
    const bytes = await renderBar("plan");
    expect(bytes).toContain("Plan · read-only");
  });
});
