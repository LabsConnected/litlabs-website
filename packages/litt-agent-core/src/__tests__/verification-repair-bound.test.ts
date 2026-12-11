/**
 * Verification-repair loop is BOUNDED.
 *
 * The defect class: the model says it is done, the VerificationGate runs
 * the real checks, they fail, and the loop feeds the failure back for a
 * repair. A model that answers every failure with another "Done." used to
 * repeat that forever until maxRounds — re-running typecheck/test/build
 * every round for zero progress.
 *
 * Contract: the repair budget (default 3, mirroring the mission
 * RetryBudget.repairAttempts) is honoured, the gate runs at most
 * budget + 1 times, and the run ends `verification_failed` with the real
 * failed checks — never "complete", never a silent max_rounds.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop, type VerificationGateLike } from "../agent-loop.js";
import { createDefaultRegistry } from "../tools.js";
import { NodeShellExecutor } from "../shell.js";
import type {
  ChatMessage,
  ModelProfile,
  ModelProvider,
  ModelResult,
  ModelStreamEvent,
} from "../types.js";
import type { VerificationResult } from "../verification-gate.js";

/** A model that always claims completion and never calls a tool. */
function alwaysDoneModel(): ModelProvider {
  return {
    async stream(
      _messages: ChatMessage[],
      emit: (event: ModelStreamEvent) => void,
    ): Promise<ModelResult> {
      emit({ type: "meta", provider: "mock", model: "mock-model", profile: "fast" });
      emit({ type: "delta", text: "Done." });
      emit({
        type: "done",
        model: "mock-model",
        usage: { total_tokens: 1 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 2 },
      });
      return {
        content: "Done.",
        model: "mock-model",
        provider: "mock",
        usage: { total_tokens: 1 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 2 },
        profile: "fast" as ModelProfile,
      };
    },
    async health(): Promise<number> {
      return 100;
    },
  };
}

/** A gate that never proves, counting how many times it was consulted. */
function neverProvingGate(counter: { calls: number }): VerificationGateLike {
  return {
    async verify(): Promise<VerificationResult> {
      counter.calls += 1;
      return {
        proven: false,
        status: "failed",
        checks: [
          {
            id: "typecheck",
            status: "failed",
            success: false,
            exitCode: 1,
            message: "src/a.ts(1,1): error TS2322",
            durationMs: 1,
            runId: "verify_bound",
            toolCallId: "",
          },
        ],
        totalDurationMs: 1,
        message: "Typecheck failed: 1 error",
        runId: "verify_bound",
        ranChecks: ["typecheck"],
        skippedChecks: [],
      };
    },
  };
}

function options(gate: VerificationGateLike, maxVerificationRepairs?: number) {
  return {
    model: alwaysDoneModel(),
    tools: createDefaultRegistry(),
    shell: new NodeShellExecutor(process.cwd()),
    cwd: process.cwd(),
    maxRounds: 10,
    verificationGate: gate,
    ...(maxVerificationRepairs === undefined ? {} : { maxVerificationRepairs }),
  };
}

describe("verification repair loop — bounded", () => {
  it("stops after the default budget with verification_failed and the real checks", async () => {
    const counter = { calls: 0 };
    const result = await runAgentLoop("verify the typecheck", options(neverProvingGate(counter)));

    assert.equal(result.termination, "verification_failed");
    assert.equal(result.verification?.proven, false);
    // One initial verification plus three repair attempts.
    assert.equal(counter.calls, 4, `gate ran ${counter.calls} times`);
    assert.match(result.content, /NOT PROVEN after 3 repair attempts/);
    assert.match(result.content, /typecheck: failed/);
    assert.match(result.content, /TS2322/);
    assert.doesNotMatch(result.content, /^complete/i);
  });

  it("honours a custom budget and names it", async () => {
    const counter = { calls: 0 };
    const result = await runAgentLoop(
      "verify the typecheck",
      options(neverProvingGate(counter), 1),
    );

    assert.equal(result.termination, "verification_failed");
    assert.equal(counter.calls, 2, `gate ran ${counter.calls} times`);
    assert.match(result.content, /NOT PROVEN after 1 repair attempt/);
  });

  it("never reports complete when the gate did not prove the run", async () => {
    const counter = { calls: 0 };
    const result = await runAgentLoop(
      "verify the typecheck",
      options(neverProvingGate(counter), 0),
    );
    assert.notEqual(result.termination, "complete");
    assert.equal(result.verification?.proven, false);
  });
});
