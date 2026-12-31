import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import {
  approvalRefusal,
  driveApprovalChain,
} from "../scripts/final-acceptance/approval-chain.mjs";

// Regression coverage for the 2026-12-31 golden 0/10 on staging
// (b38bafdb, LITT_ACCEPTANCE_DEPLOY=0, fresh account per run).
// Every run paused on the site.compose build approval and the
// vehicle never approved it: the whole approval chain was gated on
// the deploy leg being requested. Preview/file/export/refresh/
// stale-card/desktop checks then all failed downstream of a product
// that was correctly waiting for the user's tap — the customer
// pilot approved the same gate on the same build and passed.
// Vehicle bug, not product bug.

describe("approvalRefusal", () => {
  it("build approval is approved even when the deploy leg is off", () => {
    expect(
      approvalRefusal("site.compose", { deployRequested: false }),
    ).toBeNull();
    expect(
      approvalRefusal("image.generate", { deployRequested: false }),
    ).toBeNull();
  });

  it("customer deploy tools are refused when deploy is off, approved when on", () => {
    for (const toolId of ["project.deploy", "deploy.preview"]) {
      expect(approvalRefusal(toolId, { deployRequested: false })).toMatch(
        /deploy leg not requested/,
      );
      expect(approvalRefusal(toolId, { deployRequested: true })).toBeNull();
    }
  });

  it("infrastructure self-deploy tools are never approved", () => {
    for (const toolId of ["deploy.execute", "deploy.production"]) {
      expect(approvalRefusal(toolId, { deployRequested: true })).toMatch(
        /infrastructure self-deploy/,
      );
      expect(approvalRefusal(toolId, { deployRequested: false })).toMatch(
        /infrastructure self-deploy/,
      );
    }
  });
});

function fakeTransport(hops: Array<Record<string, unknown>>) {
  const approved: string[] = [];
  let index = 0;
  return {
    approved,
    async postApproval(pausedRunId: string) {
      approved.push(pausedRunId);
      const hop = hops[index++];
      return { status: 202, body: hop };
    },
    async getApprovalStatus() {
      return { ok: false, body: null };
    },
    async wait() {},
  };
}

describe("driveApprovalChain", () => {
  it("deploy off: approves the site.compose build gate and completes", async () => {
    const transport = fakeTransport([
      { runStatus: "completed", runResult: { toolCalls: [] } },
    ]);
    const result = await driveApprovalChain({
      firstPause: { toolId: "site.compose", pausedRunId: "run-1" },
      deployRequested: false,
      ...transport,
    });
    expect(transport.approved).toEqual(["run-1"]);
    expect(result.chainError).toBeNull();
    expect(result.pauseChain).toEqual(["site.compose"]);
  });

  it("deploy off: follows nested build hops but refuses a deploy hop without approving it", async () => {
    const transport = fakeTransport([
      {
        runStatus: "completed",
        runResult: {
          toolCalls: [],
          pendingApproval: {
            toolId: "project.deploy",
            pausedRunId: "run-2",
          },
        },
      },
    ]);
    const result = await driveApprovalChain({
      firstPause: { toolId: "site.compose", pausedRunId: "run-1" },
      deployRequested: false,
      ...transport,
    });
    // Only the build gate was approved; the deploy pause was refused.
    expect(transport.approved).toEqual(["run-1"]);
    expect(result.pauseChain).toEqual(["site.compose", "project.deploy"]);
    expect(result.chainError).toMatch(/deploy leg not requested/);
  });

  it("deploy on: drives build then deploy hops and records deploy approval meta", async () => {
    const transport = fakeTransport([
      {
        runStatus: "completed",
        runResult: {
          toolCalls: [],
          pendingApproval: {
            toolId: "project.deploy",
            pausedRunId: "run-2",
          },
        },
      },
      {
        status: "resolved",
        resolved: true,
        runStatus: "completed",
        runResult: { toolCalls: [] },
      },
    ]);
    const result = await driveApprovalChain({
      firstPause: { toolId: "site.compose", pausedRunId: "run-1" },
      deployRequested: true,
      ...transport,
    });
    expect(transport.approved).toEqual(["run-1", "run-2"]);
    expect(result.chainError).toBeNull();
    expect(result.deployApprovalMeta?.status).toBe(202);
    expect(result.deployApprovalMeta?.body?.resolved).toBe(true);
  });

  it("polls the async approval contract until the resumed run settles", async () => {
    const approved: string[] = [];
    let polls = 0;
    const result = await driveApprovalChain({
      firstPause: { toolId: "site.compose", pausedRunId: "run-1" },
      deployRequested: false,
      async postApproval(pausedRunId: string) {
        approved.push(pausedRunId);
        return { status: 202, body: { runStatus: "processing" } };
      },
      async getApprovalStatus() {
        polls++;
        return polls < 2
          ? { ok: true, body: { runStatus: "processing" } }
          : {
              ok: true,
              body: {
                runStatus: "completed",
                runResult: { toolCalls: [] },
              },
            };
      },
      async wait() {},
    });
    expect(approved).toEqual(["run-1"]);
    expect(polls).toBe(2);
    expect(result.chainError).toBeNull();
  });

  it("an unresumable nested pause is a chain error, not a silent pass", async () => {
    const transport = fakeTransport([
      {
        runStatus: "completed",
        runResult: {
          toolCalls: [],
          pendingApproval: { toolId: "site.compose" },
        },
      },
    ]);
    const result = await driveApprovalChain({
      firstPause: { toolId: "image.generate", pausedRunId: "run-1" },
      deployRequested: false,
      ...transport,
    });
    expect(result.chainError).toMatch(/unresumable/);
  });
});

describe("golden vehicle wiring", () => {
  const script = readFileSync(
    path.resolve(
      __dirname,
      "../scripts/final-acceptance/prod-mobile-golden.mjs",
    ),
    "utf-8",
  );

  it("never gates the build approval chain on the deploy leg", () => {
    expect(script).not.toContain("if (DEPLOY_REQUESTED && firstPause");
    expect(script).not.toMatch(/if \(DEPLOY_REQUESTED\) \{\s*const chainDeadline/);
  });

  it("drives the approval chain before preview verification", () => {
    const chainAt = script.indexOf("driveApprovalChain({");
    const previewAt = script.indexOf('step("preview_iframe_present"');
    expect(chainAt).toBeGreaterThan(-1);
    expect(previewAt).toBeGreaterThan(chainAt);
  });

  it("desktop check falls back to the preview URL when no deploy leg ran", () => {
    expect(script).toContain("verdict.liveDeploymentUrl ||");
    expect(script).toContain("iframeSrc ? new URL(iframeSrc, BASE)");
  });
});
