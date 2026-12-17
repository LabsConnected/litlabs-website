/**
 * Build-Fix Loop — discovers package manager + scripts, runs applicable
 * checks, and if checks fail, feeds errors back to the agent loop for
 * repair attempts.
 *
 * Discovery: reads package.json via workspace transport to find the
 * package manager and available scripts. Only runs checks that exist.
 */

import "server-only";

import type { WorkspaceTransport } from "./workspace-transport";
import type { ProgressEmitter } from "./progress-events";
import type { ProjectPackageInfo } from "./workspace-transport";
import { checkCommandForWorkspace } from "./workspace-transport";
import { parseDiagnostics, type StructuredDiagnostic } from "./diagnostic-parser";

export interface CheckResult {
  check: string;
  passed: boolean;
  /**
   * The check never ran — no applicable command, or (static workspaces)
   * the execution channel is unavailable. A skipped check is neither a
   * pass nor a failure and must never be reported as either.
   */
  skipped?: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  errorCount?: number;
  diagnostics?: StructuredDiagnostic[];
}

/**
 * Error text that means "the execution channel itself is unavailable"
 * (sandbox canary failing, host execution disabled), as opposed to a
 * check that ran and failed. Mirrors the shapes the terminal layer
 * produces: "exec failed (500): Sandbox execution failed",
 * HOST_EXECUTION_DISABLED, "Host execution is disabled …".
 */
export function isExecUnavailableError(text: string): boolean {
  return /HOST_EXECUTION_DISABLED|Sandbox execution failed|host execution is disabled|execution is disabled|no verified (workspace )?execution|sandbox (execution )?(is )?(unavailable|disabled)/i.test(
    text,
  );
}

function skippedCheckResult(checkId: string, note: string): CheckResult {
  return {
    check: checkId,
    passed: false,
    skipped: true,
    exitCode: 0,
    stdout: note,
    stderr: "",
    errorCount: 0,
    diagnostics: [],
  };
}

function realFailures(results: CheckResult[]): CheckResult[] {
  return results.filter((r) => !r.passed && !r.skipped);
}

export interface BuildFixLoopResult {
  allPassed: boolean;
  results: CheckResult[];
  repairAttempts: number;
  finalState: "passed" | "failed" | "skipped";
}

const MAX_REPAIR_ATTEMPTS = 3;

/**
 * Run build/test/typecheck/lint checks using the workspace transport.
 * Discovers package manager and scripts from package.json first.
 */
export async function runBuildFixLoop(
  transport: WorkspaceTransport,
  progress?: ProgressEmitter,
  options?: {
    checks?: Array<"build" | "typecheck" | "lint" | "test">;
    onRepair?: (attempt: number, errors: string) => Promise<boolean>;
  },
): Promise<BuildFixLoopResult> {
  const requestedChecks = options?.checks ?? ["typecheck", "lint", "test", "build"];
  // Discovery is a transport call (reads package.json over HTTP) and can
  // fail the same way a check can — workspace unreachable, terminal 5xx.
  // That is "checks could not run", not a reason to throw out of the
  // caller: an unwrapped throw here killed resumed approval runs AFTER
  // the approved mutation had already landed (production, 2026-11-14:
  // "The resumed run failed: exec failed (500): Sandbox execution
  // failed"). Report an honest failed result with no executed checks —
  // noteBuildFix already has the "No checks were executed" vocabulary.
  let packageInfo: ProjectPackageInfo;
  try {
    packageInfo = await transport.discoverPackageInfo();
  } catch {
    return { allPassed: false, results: [], repairAttempts: 0, finalState: "failed" };
  }

  const results: CheckResult[] = [];

  for (const checkId of requestedChecks) {
    if (progress) progress.emit({ type: "build_start", check: checkId });

    const result = await runSingleCheck(transport, checkId, packageInfo);
    results.push(result);

    if (progress) {
      progress.emit({
        type: "build_result",
        check: checkId,
        passed: result.passed,
        errorCount: result.errorCount,
        diagnostics: result.diagnostics,
      });
    }
  }

  const allPassed = results.every((r) => r.passed);

  // If all passed, no repair needed
  if (allPassed) {
    return { allPassed: true, results, repairAttempts: 0, finalState: "passed" };
  }

  // Nothing actually failed — the non-passing checks were skipped
  // (static workspace, execution channel unavailable). That is an
  // honest "skipped", never a failure: the build's files and preview
  // stand on their own evidence (Duet fix, 2026-12-17).
  if (realFailures(results).length === 0) {
    return { allPassed: false, results, repairAttempts: 0, finalState: "skipped" };
  }

  // If no repair callback, just report failures
  if (!options?.onRepair) {
    return { allPassed: false, results, repairAttempts: 0, finalState: "failed" };
  }

  // Attempt repair
  let repairAttempts = 0;
  let currentResults = results;

  while (repairAttempts < MAX_REPAIR_ATTEMPTS) {
    repairAttempts++;
    if (progress) {
      progress.emit({
        type: "repair_attempt",
        attempt: repairAttempts,
        maxAttempts: MAX_REPAIR_ATTEMPTS,
      });
    }

    // Collect error output from failed checks (skipped checks carry no
    // error output — there is nothing for a repair attempt to fix)
    const errorOutput = realFailures(currentResults)
      .map((r) => `--- ${r.check} (exit ${r.exitCode}) ---\n${r.stderr || r.stdout}`)
      .join("\n\n");

    // Call repair callback — returns true if it made changes. A repair
    // attempt that throws (its own sub-loop hit a transport/provider
    // failure) is a failed repair attempt, not a fatal run error.
    let repaired = false;
    try {
      repaired = await options.onRepair(repairAttempts, errorOutput);
    } catch {
      repaired = false;
    }
    if (!repaired) break;

    // Re-run failed checks only (never skipped ones)
    const failedChecks = realFailures(currentResults)
      .map((r) => r.check as "build" | "typecheck" | "lint" | "test");

    const recheckResults: CheckResult[] = [];
    for (const checkId of failedChecks) {
      if (progress) progress.emit({ type: "build_start", check: checkId });
      const result = await runSingleCheck(transport, checkId, packageInfo);
      recheckResults.push(result);
      if (progress) {
        progress.emit({
          type: "build_result",
          check: checkId,
          passed: result.passed,
          errorCount: result.errorCount,
          diagnostics: result.diagnostics,
        });
      }
    }

    // Merge: keep passed results from before, update with rechecked ones
    const recheckedMap = new Map(recheckResults.map((r) => [r.check, r]));
    currentResults = currentResults.map((r) => recheckedMap.get(r.check) ?? r);

    if (currentResults.every((r) => r.passed)) {
      return {
        allPassed: true,
        results: currentResults,
        repairAttempts,
        finalState: "passed",
      };
    }

    // Repairs fixed every real failure; only skipped checks remain.
    if (realFailures(currentResults).length === 0) {
      return {
        allPassed: false,
        results: currentResults,
        repairAttempts,
        finalState: "skipped",
      };
    }
  }

  return {
    allPassed: false,
    results: currentResults,
    repairAttempts,
    finalState: "failed",
  };
}

async function runSingleCheck(
  transport: WorkspaceTransport,
  checkId: "build" | "typecheck" | "lint" | "test",
  packageInfo: ProjectPackageInfo,
): Promise<CheckResult> {
  // Static workspaces (Duet fix, 2026-12-17): a check with no applicable
  // command does not apply to a static site, and a check whose only
  // failure is the unavailable execution channel never actually ran.
  // Both record as SKIPPED — never as a pass (nothing ran) and never as
  // a failure (nothing was checked). Non-static workspaces keep the
  // long-standing behavior below exactly.
  const isStatic = transport.isStaticWorkspace === true;
  if (isStatic && !checkCommandForWorkspace(checkId, packageInfo)) {
    return skippedCheckResult(checkId, `No ${checkId} check applies to this static workspace — skipped.`);
  }

  // A check whose execution channel fails (terminal exec 5xx, timeout)
  // is a FAILED check carrying the transport error as its output — the
  // repair loop and the model can react to it. Letting the throw escape
  // turned one broken check into a dead run (see runBuildFixLoop note).
  let result: Awaited<ReturnType<WorkspaceTransport["runCheck"]>>;
  try {
    result = await transport.runCheck(checkId, packageInfo);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isStatic && isExecUnavailableError(message)) {
      return skippedCheckResult(
        checkId,
        `Check skipped — command execution is unavailable for this workspace: ${message}`,
      );
    }
    return {
      check: checkId,
      passed: false,
      exitCode: 1,
      stdout: "",
      stderr: message,
      errorCount: 1,
      diagnostics: [],
    };
  }
  if (
    isStatic &&
    result.exitCode !== 0 &&
    isExecUnavailableError(`${result.stderr}\n${result.stdout}`)
  ) {
    return skippedCheckResult(
      checkId,
      `Check skipped — command execution is unavailable for this workspace: ${(result.stderr || result.stdout).trim().slice(0, 300)}`,
    );
  }
  const output = `${result.stderr}\n${result.stdout}`.trim();
  const diagnostics = parseDiagnostics(output, checkId);

  // Count errors from output
  let errorCount: number | undefined;
  if (result.exitCode !== 0) {
    const errorMatches = result.stderr.match(/error/gi);
    errorCount = errorMatches ? errorMatches.length : undefined;
  }

  return {
    check: checkId,
    passed: result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 5000),
    stderr: result.stderr.slice(0, 5000),
    errorCount,
    diagnostics,
  };
}
