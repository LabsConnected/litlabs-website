/**
 * P0 regression — read-only verifier truth + mission finalization.
 */
import { describe, it, expect } from "vitest";
import {
  MissionVerificationGate,
  createMissionEvidenceTracker,
  isSynthesisStep,
  uncoveredMissionSteps,
} from "../lib/mission-verification.js";
import { finalizeMissionRun } from "../lib/mission-finalize.js";
import { RuntimeStore } from "@litt/agent-core";
import type { VerificationResult } from "@litt/agent-core";

const MUTATING = new Set(["project.edit_file", "project.write_file", "project.run"]);

function baseResult(over: Partial<VerificationResult>): VerificationResult {
  return {
    proven: false, status: "failed", checks: [], totalDurationMs: 1,
    message: "", runId: "r", ranChecks: [], skippedChecks: [], ...over,
  };
}

function makeGate(tracker: ReturnType<typeof createMissionEvidenceTracker>, store: RuntimeStore) {
  return new MissionVerificationGate({
    fullGate: { verify: async () => baseResult({ message: "full gate" }) },
    store,
    isReadOnly: tracker.isReadOnly,
    hasSuccessfulEvidence: tracker.hasSuccessfulEvidence,
    hasSuccessfulEvidenceType: tracker.hasSuccessfulEvidenceType,
    hasFailedEvidence: tracker.hasFailedEvidence,
    evidenceTypeState: tracker.evidenceTypeState,
    uncoveredStepTitles: () => uncoveredMissionSteps(store.getMission()),
    evidenceSummary: tracker.summary,
    failedSummary: tracker.failedSummary,
  });
}

describe("read-only evidence gate", () => {
  it("proves when investigation steps have evidence and report is synthesis", async () => {
    const store = new RuntimeStore({});
    const mission = await store.createMission({ goal: "inspect", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Inspect repository baseline", allowedActionScope: ["inspect"] });
    await store.addMissionStep({ title: "Report findings and recommendations", allowedActionScope: ["report"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.status", {});
    tracker.recordToolResult("project.status", true, "ok", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "repository_status", source: "project.status", summary: "ok", success: true, metadata: {} });
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(true);
    expect(mission).toBeTruthy();
  });

  it("mission E replay: only project.status + narration → uncovered steps, not proven", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "audit", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Inspect CLI architecture and model routing", allowedActionScope: ["inspect"] });
    await store.addMissionStep({ title: "Analyze Ollama response times", allowedActionScope: ["investigate"] });
    await store.addMissionStep({ title: "Report optimizations", allowedActionScope: ["report"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.status", {});
    tracker.recordToolResult("project.status", true, "ok", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "repository_status", source: "project.status", summary: "ok", success: true, metadata: {} });
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(false);
    expect(result.uncoveredSteps).toEqual(["Analyze Ollama response times"]);
    expect(result.message).toContain("Steps without evidence");
  });

  it("successful project.check produces typecheck_result", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "check", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Typecheck", allowedActionScope: ["check"], requiredEvidence: ["typecheck_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.check", {});
    tracker.recordToolResult("project.check", true, "0 errors", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "typecheck_result", source: "project.check", summary: "0 errors", success: true, metadata: {} });
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(true);
  });

  it("failed typecheck evidence → failedEvidence + 'Required check failed'", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "check", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Typecheck", allowedActionScope: ["check"], requiredEvidence: ["typecheck_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.check", {});
    tracker.recordToolResult("project.check", false, "3 errors", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "typecheck_result", source: "project.check", summary: "3 errors", success: false, metadata: {} });
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(false);
    expect(result.failedEvidence).toEqual(["typecheck_result"]);
    expect(result.message).toContain("Required check failed: typecheck_result");
  });

  it("never-attempted required evidence → missingEvidence", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "check", mode: "act", projectRoot: "/tmp/x" });
    await store.addMissionStep({ title: "Typecheck", allowedActionScope: ["check"], requiredEvidence: ["typecheck_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.status", {});
    tracker.recordToolResult("project.status", true, "ok", null);
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(false);
    expect(result.missingEvidence).toEqual(["typecheck_result"]);
    expect(result.message).toContain("Missing required evidence: typecheck_result");
  });

  it("unrecovered objective failure blocks proven; recovered failure does not", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "inspect", mode: "act", projectRoot: "/tmp/x" });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.read_file", { path: "a" });
    tracker.recordToolResult("project.read_file", false, "nope", null);
    tracker.recordToolCall("project.status", {});
    tracker.recordToolResult("project.status", true, "ok", null);
    let result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(false);

    // same tool fails then succeeds → recovered
    const tracker2 = createMissionEvidenceTracker(MUTATING);
    tracker2.recordToolCall("project.read_file", { path: "a" });
    tracker2.recordToolResult("project.read_file", false, "nope", null);
    tracker2.recordToolCall("project.read_file", { path: "a" });
    tracker2.recordToolResult("project.read_file", true, "ok", null);
    result = await makeGate(tracker2, store).verify();
    expect(result.proven).toBe(true);
  });

  it("health-requested mission with declared check evidence uses the evidence gate, not the full gate", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "Run an authorized typecheck and report the result", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run typecheck", allowedActionScope: ["check"], requiredEvidence: ["typecheck_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.check", {});
    tracker.recordToolResult("project.check", true, "0 errors", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "typecheck_result", source: "project.check", summary: "0 errors", success: true, metadata: {} });
    let fullGateCalls = 0;
    const gate = new MissionVerificationGate({
      fullGate: { verify: async () => { fullGateCalls++; return baseResult({ message: "full gate ran" }); } },
      store,
      isReadOnly: tracker.isReadOnly,
      hasSuccessfulEvidence: tracker.hasSuccessfulEvidence,
      hasSuccessfulEvidenceType: tracker.hasSuccessfulEvidenceType,
      hasFailedEvidence: tracker.hasFailedEvidence,
      evidenceTypeState: tracker.evidenceTypeState,
      uncoveredStepTitles: () => uncoveredMissionSteps(store.getMission()),
      evidenceSummary: tracker.summary,
      failedSummary: tracker.failedSummary,
      healthRequested: () => true, // the user asked to run a check
    });
    const result = await gate.verify();
    expect(fullGateCalls).toBe(0);
    expect(result.proven).toBe(true);
  });

  it("health-requested mission with a failing check reports the record's own message", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "Run the typecheck", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run typecheck", allowedActionScope: ["check"], requiredEvidence: ["typecheck_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.check", {});
    tracker.recordToolResult("project.check", false, "error TS2322: type mismatch", s1?.id);
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(false);
    expect(result.message).toContain("Required check failed: typecheck_result — project.check: error TS2322");
  });

  it("verification_result is ignored as a step contract", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "inspect", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Inspect", allowedActionScope: ["inspect"] });
    await store.addMissionStep({ title: "Verify", allowedActionScope: ["verify"], requiredEvidence: ["verification_result"] });
    const tracker = createMissionEvidenceTracker(MUTATING);
    tracker.recordToolCall("project.status", {});
    tracker.recordToolResult("project.status", true, "ok", s1?.id);
    await store.addMissionEvidence({ stepId: s1?.id ?? null, type: "repository_status", source: "project.status", summary: "ok", success: true, metadata: {} });
    const result = await makeGate(tracker, store).verify();
    expect(result.proven).toBe(true);
  });
});

describe("synthesis-step coverage", () => {
  it("report/verify steps are exempt; investigation steps are not", () => {
    expect(isSynthesisStep({ title: "Report findings", allowedActionScope: ["report"] })).toBe(true);
    expect(isSynthesisStep({ title: "Verify the result", allowedActionScope: [] })).toBe(true);
    expect(isSynthesisStep({ title: "Investigate failures", allowedActionScope: ["investigate"] })).toBe(false);
    const uncovered = uncoveredMissionSteps({
      steps: [
        { id: "a", title: "Inspect baseline", allowedActionScope: ["inspect"] },
        { id: "b", title: "Report findings", allowedActionScope: ["report"] },
      ],
      evidence: [{ stepId: "a", success: true }],
    });
    expect(uncovered).toEqual([]);
  });
});

describe("finalizeMissionRun", () => {
  it("cancelled termination → mission cancelled, verification not judged", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const out = await finalizeMissionRun({
      store,
      termination: "cancelled",
      verification: baseResult({ proven: true, status: "proven", message: "fake proven" }),
      readOnly: true,
    });
    expect(out.outcome).toBe("cancelled");
    expect(store.getMission()?.status).toBe("cancelled");
  });

  it("unproven → working steps failed, pending left pending, mission failed", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Work", allowedActionScope: ["investigate"] });
    await store.addMissionStep({ title: "Later", allowedActionScope: ["report"] });
    if (s1) await store.updateMissionStepStatus(s1.id, "working").catch(() => {});
    const out = await finalizeMissionRun({
      store,
      termination: "verification_failed",
      verification: baseResult({ message: "Missing required evidence: typecheck_result" }),
      readOnly: true,
    });
    expect(out.outcome).toBe("failed");
    const mission = store.getMission();
    expect(mission?.status).toBe("failed");
    expect(mission?.steps.find((s) => s.id === s1?.id)?.status).toBe("failed");
    expect(mission?.steps.filter((s) => s.status === "pending").length).toBeGreaterThan(0);
  });

  it("never marks a step passed without evidence on the failed path", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Work", allowedActionScope: ["investigate"] });
    if (s1) await store.updateMissionStepStatus(s1.id, "working").catch(() => {});
    await finalizeMissionRun({ store, termination: "max_rounds", verification: null, readOnly: true });
    expect(store.getMission()?.steps.every((s) => s.status !== "passed")).toBe(true);
  });

  it("mutating mission + proven + trailing verify step working w/o contract → complete (live stuck-verifying repro)", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "build app", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Inspect repository baseline", allowedActionScope: [] });
    const s2 = await store.addMissionStep({ title: "Run tests", allowedActionScope: [], requiredEvidence: ["test_result"] });
    const s3 = await store.addMissionStep({ title: "Verify production readiness", allowedActionScope: [] });
    for (const s of [s1, s2]) {
      if (!s) continue;
      // pending → working → passed (pending→passed is not a legal transition)
      await store.updateMissionStepStatus(s.id, "working").catch(() => {});
      await store.updateMissionStepStatus(s.id, "passed", { verificationPassed: true, verificationEvidence: "evidence" }).catch(() => {});
    }
    // Drive the mission to "verifying" with s3 as the live step — the
    // exact state the stuck production mission was in.
    if (s3) await store.setCurrentStep(s3.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    const out = await finalizeMissionRun({
      store,
      termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED - all checks passed" }),
      readOnly: false, // mutating mission — the live bug path
    });
    expect(out.outcome).toBe("complete");
    const mission = store.getMission();
    expect(mission?.status).toBe("complete");
    expect(mission?.steps.find((s) => s.id === s3?.id)?.status).toBe("passed");
  });

  it("mutating mission + proven + NON-synthesis step still working → failed honestly, never fake-complete", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Apply approved repairs", allowedActionScope: ["edit"] });
    const s2 = await store.addMissionStep({ title: "Verify production readiness", allowedActionScope: [] });
    if (s2) await store.setCurrentStep(s2.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    if (s1) await store.updateMissionStepStatus(s1.id, "working").catch(() => {});
    const out = await finalizeMissionRun({
      store,
      termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED" }),
      readOnly: false,
    });
    expect(out.outcome).toBe("failed");
    expect(out.summary).toContain("steps incomplete");
    const mission = store.getMission();
    expect(mission?.status).toBe("failed");
    // The synthesis step was legitimately passed; the mutating step was NOT.
    expect(mission?.steps.find((s) => s.id === s2?.id)?.status).toBe("passed");
    expect(mission?.steps.find((s) => s.id === s1?.id)?.status).toBe("failed");
  });

  it("single goal-step worked + proven → complete (live false-negative repro: notes.txt written, tests PASS, reported failed)", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "update notes.txt", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Update notes.txt so it contains v2 then run tests", allowedActionScope: ["act"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    // The write_file success attributed to the step — exactly what the
    // live mission recorded (command_result, source write_file).
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "write_file",
      summary: "Wrote 18 bytes to notes.txt", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED - all checks passed" }),
      readOnly: false,
    });
    expect(out.outcome).toBe("complete");
    const mission = store.getMission();
    expect(mission?.status).toBe("complete");
    expect(mission?.steps[0]?.status).toBe("passed");
  });

  it("worked step with UNMET requiredEvidence contract still blocks completion", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run tests and build", allowedActionScope: ["act"], requiredEvidence: ["test_result", "build_result"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    // Only command_result evidence — the contracted types never arrived
    // (model used project.run instead of project.test/project.build).
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "run",
      summary: "npm test - exit 0", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED" }),
      readOnly: false,
    });
    expect(out.outcome).toBe("failed");
    expect(store.getMission()?.status).toBe("failed");
    expect(store.getMission()?.steps[0]?.status).not.toBe("passed");
  });

  it("working step with NO attributed evidence never passes — honest fail", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Do the mutation", allowedActionScope: ["act"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    // Evidence exists but attributed to NO step (stepId null) — the
    // working step itself produced nothing.
    await store.addMissionEvidence({
      stepId: null, type: "command_result", source: "status",
      summary: "ok", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED" }),
      readOnly: false,
    });
    expect(out.outcome).toBe("failed");
    expect(store.getMission()?.steps[0]?.status).not.toBe("passed");
  });

  it("pending contract-less tail step passes when gate proved and sibling worked", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Apply the change", allowedActionScope: ["act"] });
    const s2 = await store.addMissionStep({ title: "Wrap up notes", allowedActionScope: [] });
    if (!s1 || !s2) throw new Error("no steps");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "write_file",
      summary: "wrote", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED" }),
      readOnly: false,
    });
    expect(out.outcome).toBe("complete");
    const steps = store.getMission()?.steps ?? [];
    expect(steps.find((s) => s.id === s1.id)?.status).toBe("passed");
    expect(steps.find((s) => s.id === s2.id)?.status).toBe("passed");
  });

  it("synthesis step with its own evidence contract is never auto-passed", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    // "Verify deployment" is synthesis-titled BUT carries a contract —
    // it must not be auto-passed by finalize.
    const s1 = await store.addMissionStep({
      title: "Verify deployment",
      allowedActionScope: ["verify"],
      requiredEvidence: ["verification_result"],
    });
    if (s1) await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    const out = await finalizeMissionRun({
      store,
      termination: "complete",
      verification: baseResult({ proven: true, status: "proven", message: "VERIFIED" }),
      readOnly: false,
    });
    // completeMission tolerates a WORKING verify-contract step, so this
    // may still complete — but the step must not be marked "passed"
    // without its own evidence having arrived.
    const step = store.getMission()?.steps.find((s) => s.id === s1?.id);
    expect(step?.status).not.toBe("passed");
    expect(["complete", "failed"]).toContain(out.outcome);
  });

  it("gate-proven test/build checks satisfy the contract when model used project.run", async () => {
    // Live repro mission_1794262955495: model ran `npm test`/`npm run
    // build` via project.run (command_result only), gate verified all
    // checks — mission must complete, not fail on evidence-type trivia.
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run tests and build", allowedActionScope: ["act"], requiredEvidence: ["test_result", "build_result"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "run",
      summary: "npm test - exit 0", success: true, metadata: {},
    });
    const check = (id: "typecheck" | "test" | "build", success: boolean) => ({
      id, status: success ? "success" as const : "failed" as const, success,
      exitCode: success ? 0 : 1, message: "", durationMs: 1,
      runId: "r", toolCallId: "t",
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({
        proven: true, status: "proven", message: "VERIFIED",
        checks: [check("test", true), check("build", true)],
        ranChecks: ["test", "build"],
      }),
      readOnly: false,
    });
    expect(out.outcome).toBe("complete");
    expect(store.getMission()?.status).toBe("complete");
    expect(store.getMission()?.steps[0]?.status).toBe("passed");
  });

  it("skipped gate checks do NOT satisfy evidence contracts", async () => {
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run tests", allowedActionScope: ["act"], requiredEvidence: ["test_result"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "run",
      summary: "ok", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({
        proven: true, status: "proven", message: "VERIFIED",
        // test check SKIPPED (no test script) — proves nothing.
        checks: [{
          id: "test", status: "skipped" as const, success: false,
          exitCode: null, message: "no test script", durationMs: 0,
          skippedReason: "not configured", runId: "r", toolCallId: "t",
        }],
        skippedChecks: ["test"],
      }),
      readOnly: false,
    });
    expect(out.outcome).toBe("failed");
    expect(store.getMission()?.steps[0]?.status).not.toBe("passed");
  });

  it("synthesis-TITLED step with a met evidence contract + worked evidence passes (live false-FAILED repro)", async () => {
    // Live repro (cockpit-run2, real Ollama): the planner folded the
    // whole request into ONE step whose title contains "summary" —
    // isSynthesisStep() matches it, markSynthesisStepsPassed skips it
    // (has requiredEvidence), and markWorkedMissionStepsPassed skipped
    // EVERY synthesis step → the worked, evidenced, gate-proven step
    // stayed "working", completeMission refused, mission reported
    // FAILED despite tests passing and NOTES.md being written.
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({
      title: "run the tests, then create a file called NOTES.md with a one-line summary of the test results",
      allowedActionScope: ["act"],
      requiredEvidence: ["test_result"],
    });
    if (!s1) throw new Error("no step");
    expect(isSynthesisStep({ title: s1.title, allowedActionScope: s1.allowedActionScope })).toBe(true);
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    await store.addMissionEvidence({
      stepId: s1.id, type: "test_result", source: "test",
      summary: "npm run test — exit 0 (1202ms)", success: true, metadata: {},
    });
    await store.addMissionEvidence({
      stepId: s1.id, type: "command_result", source: "write_file",
      summary: "Wrote 28 bytes to NOTES.md", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({
        proven: true, status: "proven", message: "VERIFIED - all checks passed",
        checks: [{
          id: "test", status: "success" as const, success: true,
          exitCode: 0, message: "", durationMs: 1, runId: "r", toolCallId: "t",
        }],
        ranChecks: ["test"],
      }),
      readOnly: false,
    });
    expect(out.outcome).toBe("complete");
    const mission = store.getMission();
    expect(mission?.status).toBe("complete");
    expect(mission?.steps[0]?.status).toBe("passed");
  });

  it("gate-proven contract still requires the step to have done work", async () => {
    // Contract satisfied by the gate, but the step itself produced no
    // attributed evidence — it must NOT pass (worked-evidence bar).
    const store = new RuntimeStore({});
    await store.createMission({ goal: "x", mode: "act", projectRoot: "/tmp/x" });
    const s1 = await store.addMissionStep({ title: "Run tests", allowedActionScope: ["act"], requiredEvidence: ["test_result"] });
    if (!s1) throw new Error("no step");
    await store.setCurrentStep(s1.id).catch(() => {});
    await store.setMissionVerifying().catch(() => {});
    // Evidence attributed to NO step.
    await store.addMissionEvidence({
      stepId: null, type: "command_result", source: "status",
      summary: "ok", success: true, metadata: {},
    });
    const out = await finalizeMissionRun({
      store, termination: "complete",
      verification: baseResult({
        proven: true, status: "proven", message: "VERIFIED",
        checks: [{
          id: "test", status: "success" as const, success: true,
          exitCode: 0, message: "", durationMs: 1, runId: "r", toolCallId: "t",
        }],
        ranChecks: ["test"],
      }),
      readOnly: false,
    });
    expect(out.outcome).toBe("failed");
    expect(store.getMission()?.steps[0]?.status).not.toBe("passed");
  });
});
