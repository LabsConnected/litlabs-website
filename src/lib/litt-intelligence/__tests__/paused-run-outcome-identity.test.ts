// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase", () => ({ supabaseAdmin: null }));
vi.mock("@/lib/studio/logger", () => ({ studioLog: vi.fn() }));
vi.mock("@/lib/action-runtime", () => ({
  getActionRun: vi.fn(), listActionEvents: vi.fn(),
  isTerminalActionRunStatus: (status: string) => ["completed", "failed", "cancelled"].includes(status),
}));
import { getActionRun, listActionEvents } from "@/lib/action-runtime";
import { studioLog } from "@/lib/studio/logger";
import { getRunOutcomeForPausedRun, type PausedRunRecord } from "../paused-run-store";
describe("approval outcome identity", () => {
  beforeEach(() => vi.clearAllMocks());
  it("returns the requested gate's handoff instead of a newer gate outcome", async () => {
    vi.mocked(getActionRun).mockResolvedValue({ status: "waiting_for_user" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "approval.required", payload: { pausedRunId: "gate-1", result: { pendingApproval: { pausedRunId: "gate-2" } } } },
      { type: "approval.required", payload: { pausedRunId: "gate-2", result: { pendingApproval: { pausedRunId: "gate-3" } } } },
    ] as never);
    const result = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(result.runResult?.pendingApproval?.pausedRunId).toBe("gate-2");
  });
  it("a terminal-failed claim with a non-terminal action_run reports failed, never processing forever", async () => {
    // Production hang (2026-11-14): the executor died / its canonical
    // settle failed, the claim was retired as failed (reaper or claim
    // release), but the action_run never reached a terminal status and
    // carries no outcome event. Deriving "processing" from the
    // action_run alone wedged the gate: pollers polled a dead run,
    // repeat approvals returned 202-processing, and the controlled
    // retry (which requires a failed outcome) was unreachable. A failed
    // claim is fenced — no executor can write again — so the row's
    // recorded failure is the gate's only outcome.
    vi.mocked(getActionRun).mockResolvedValue({
      status: "working",
      startedAt: "2026-11-14T20:00:00.000Z",
      completedAt: null,
      failureMessage: null,
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([] as never);
    const result = await getRunOutcomeForPausedRun(
      {
        id: "gate-1",
        actionRunId: "run",
        runStatus: "failed",
        runError: "Execution lost (worker may have restarted)",
        runCompletedAt: "2026-11-14T20:02:00.000Z",
      } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("failed");
    expect(result.runError).toContain("Execution lost");
    expect(studioLog).toHaveBeenCalledWith(
      "paused_run:outcome_claim_divergence",
      expect.objectContaining({ gateId: "gate-1", actionRunStatus: "working" }),
    );
  });

  it("a live processing claim with a non-terminal action_run still reports processing", async () => {
    vi.mocked(getActionRun).mockResolvedValue({
      status: "working",
      startedAt: "2026-11-14T20:00:00.000Z",
      completedAt: null,
      failureMessage: null,
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([] as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "processing", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("processing");
    expect(result.runError).toBeNull();
  });

  it("does not attribute a later gate's terminal result to a still-processing gate", async () => {
    vi.mocked(getActionRun).mockResolvedValue({ status: "working" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([{ type: "run.completed", payload: { pausedRunId: "another", result: { finalText: "different operation" } } }] as never);
    const result = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(result.runStatus).toBe("processing");
    expect(result.runResult).toBeNull();
  });

  it("a pendingApproval handoff without a persisted pausedRunId is failed, never completed", async () => {
    // Production defect (golden run 41963302209): the derived outcome
    // reported "completed" with a pendingApproval whose pausedRunId was
    // never persisted — a dead card the client could never action.
    vi.mocked(getActionRun).mockResolvedValue({ status: "waiting_for_user" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { id: "evt-9", sequence: "9", type: "approval.required", payload: { pausedRunId: "gate-1", result: { pendingApproval: { toolId: "files.write" } } } },
    ] as never);
    const result = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(result.runStatus).toBe("failed");
    expect(result.runResult).toBeNull();
    expect(result.runError).toContain("approval gate was not persisted");
    // Diagnostics: malformed classification names the exact event + gate.
    expect(studioLog).toHaveBeenCalledWith(
      "paused_run:approval_handoff_derived",
      expect.objectContaining({
        gateId: "gate-1",
        eventId: "evt-9",
        eventSequence: "9",
        eventSource: "action_events",
        hasPausedRunId: false,
        hasToolId: true,
        status: "malformed",
      }),
    );
  });

  it("a pendingApproval handoff with neither toolId nor pausedRunId is failed", async () => {
    vi.mocked(getActionRun).mockResolvedValue({ status: "waiting_for_user" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "approval.required", payload: { pausedRunId: "gate-1", result: { pendingApproval: { reason: "Approval required" } } } },
    ] as never);
    const result = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(result.runStatus).toBe("failed");
  });

  it("a valid nested handoff (toolId + persisted pausedRunId) still completes", async () => {
    vi.mocked(getActionRun).mockResolvedValue({ status: "waiting_for_user" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      {
        type: "approval.required",
        payload: {
          pausedRunId: "gate-1",
          result: { pendingApproval: { toolId: "files.write", pausedRunId: "gate-2", reason: "Mutation requires approval" } },
        },
      },
    ] as never);
    const result = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(result.runStatus).toBe("completed");
    expect(result.runResult?.pendingApproval?.pausedRunId).toBe("gate-2");
    // Diagnostics: a legitimate handoff is classified resumable, not malformed.
    expect(studioLog).toHaveBeenCalledWith(
      "paused_run:approval_handoff_derived",
      expect.objectContaining({
        gateId: "gate-1",
        eventSource: "action_events",
        nestedPausedRunId: "gate-2",
        hasPausedRunId: true,
        hasToolId: true,
        status: "resumable",
      }),
    );
  });

  it("a repeated pause chain resolves each gate's own handoff", async () => {
    // gate-1 paused → resumed → paused on gate-2 → resumed → completed.
    // Each gate's GET must see ITS handoff, not a sibling's.
    vi.mocked(getActionRun).mockResolvedValue({ status: "completed" } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "approval.required", payload: { pausedRunId: "gate-1", result: { pendingApproval: { toolId: "files.write", pausedRunId: "gate-2" } } } },
      { type: "approval.required", payload: { pausedRunId: "gate-2", result: { pendingApproval: { toolId: "files.mkdir", pausedRunId: "gate-3" } } } },
      { type: "run.completed", payload: { pausedRunId: "gate-3", result: { finalText: "done" } } },
    ] as never);
    const g1 = await getRunOutcomeForPausedRun({ id: "gate-1", actionRunId: "run" } as PausedRunRecord, "owner");
    const g2 = await getRunOutcomeForPausedRun({ id: "gate-2", actionRunId: "run" } as PausedRunRecord, "owner");
    const g3 = await getRunOutcomeForPausedRun({ id: "gate-3", actionRunId: "run" } as PausedRunRecord, "owner");
    expect(g1.runResult?.pendingApproval?.pausedRunId).toBe("gate-2");
    expect(g2.runResult?.pendingApproval?.pausedRunId).toBe("gate-3");
    expect(g3.runResult?.finalText).toBe("done");
  });

  // Golden attempt 9 (2027-01-01): a poll straddling the settle
  // read the run row before its events, so failureMessage was
  // stale-null beside the fresh run.failed event and the outcome
  // returned failed with runError null — a bare "Execution failed"
  // with no named cause, ignoring the event's final text and
  // failure contributors. The attempt still fails, truthfully named.
  it("straddled settle: derives the error from the event contributor", async () => {
    vi.mocked(getActionRun).mockResolvedValue({
      status: "working", // stale read, pre-settle
      startedAt: "2027-01-01T20:00:00.000Z",
      completedAt: null,
      failureMessage: null,
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      {
        type: "run.failed",
        payload: {
          pausedRunId: "gate-1",
          result: {
            finalText: "I wrote the page, but some of its content isn't real yet.",
            failureContributors: [
              { kind: "honest_failure", detail: "Fabrication guard: invented founding year \"since 2020\"" },
            ],
          },
        },
      },
    ] as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "processing", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("failed");
    expect(result.runError).toContain("since 2020");
  });

  it("straddled settle: falls back to event final text, then record error", async () => {
    vi.mocked(getActionRun).mockResolvedValue({
      status: "working", failureMessage: null,
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "run.failed", payload: { pausedRunId: "gate-1", result: { finalText: "The build failed verification." } } },
    ] as never);
    const byFinalText = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "processing", runError: "recorded" } as PausedRunRecord,
      "owner",
    );
    expect(byFinalText.runError).toBe("The build failed verification.");

    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "run.cancelled", payload: { pausedRunId: "gate-1", result: { finalText: "  " } } },
    ] as never);
    const byRecord = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "processing", runError: "Cancelled by owner" } as PausedRunRecord,
      "owner",
    );
    expect(byRecord.runStatus).toBe("failed");
    expect(byRecord.runError).toBe("Cancelled by owner");
  });

  it("run failure message still wins over contributor and final text", async () => {
    vi.mocked(getActionRun).mockResolvedValue({
      status: "failed", failureMessage: "Canonical failure message",
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([
      { type: "run.failed", payload: { pausedRunId: "gate-1", result: { finalText: "final", failureContributors: [{ kind: "tool_failure", detail: "contributor" }] } } },
    ] as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "processing", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runError).toBe("Canonical failure message");
  });

  it("missing run: failed claim with no recorded error reports processing, never failed-null", async () => {
    vi.mocked(getActionRun).mockResolvedValue(null as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "failed", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("processing");
    expect(result.runError).toBeNull();
    expect(studioLog).toHaveBeenCalledWith(
      "paused_run:outcome_unreadable_claim_failed",
      expect.objectContaining({ gateId: "gate-1", status: "missing_run" }),
    );
  });

  it("missing run: failed claim WITH a recorded error stays truthfully failed", async () => {
    vi.mocked(getActionRun).mockResolvedValue(null as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "failed", runError: "Execution lost" } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("failed");
    expect(result.runError).toBe("Execution lost");
  });

  it("read error: failed claim with no recorded error reports processing + log", async () => {
    vi.mocked(getActionRun).mockRejectedValue(new Error("db down"));
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "failed", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("processing");
    expect(studioLog).toHaveBeenCalledWith(
      "paused_run:outcome_unreadable_claim_failed",
      expect.objectContaining({ gateId: "gate-1", status: "read_error" }),
    );
  });

  it("claim divergence with no error anywhere fails named, never wedged processing", async () => {
    // A fenced failed claim can never advance again; "processing"
    // would wedge polling and block controlled retry forever
    // (Greptile, PR #1408). Failed with a named cause instead —
    // never failed with a null error.
    vi.mocked(getActionRun).mockResolvedValue({
      status: "working", failureMessage: null,
    } as never);
    vi.mocked(listActionEvents).mockResolvedValue([] as never);
    const result = await getRunOutcomeForPausedRun(
      { id: "gate-1", actionRunId: "run", runStatus: "failed", runError: null } as PausedRunRecord,
      "owner",
    );
    expect(result.runStatus).toBe("failed");
    expect(result.runError).toContain("failed before its outcome was recorded");
  });
});
