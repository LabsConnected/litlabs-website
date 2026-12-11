/**
 * Headless `--yes` approval policy for `litt ask`.
 *
 * `--yes` is explicit operator authorization for this invocation, but it is
 * not blanket consent: dangerous risk is always refused, and arbitrary
 * `project.run` argv stays outside the allowlist.
 *
 * Browser navigation was missing from the allowlist, so a headless request
 * such as "open https://example.com and report the title" failed with
 * "Approval denied or not available" even though the operator passed --yes.
 * Navigating a public URL is a GET, and screenshot/close are non-destructive;
 * click/type (which can submit forms) remain gated.
 */

import type { RiskAssessment } from "@litt/agent-core";

/** Tools a non-interactive `--yes` run may execute without a live approver. */
export const HEADLESS_APPROVED_TOOLS: ReadonlySet<string> = new Set([
  "project.write_file",
  "project.build",
  "project.check",
  "project.test",
  // Read-only navigation or cleanup; no form submission.
  "browser.navigate",
  "browser.screenshot",
  "browser.close",
]);

export interface ApprovalRequestLike {
  toolId: string;
}

/**
 * Decide a headless approval request.
 * - dangerous risk: never
 * - any assessed (non-dangerous) risk: yes (explicit --yes)
 * - no assessment (non-shell mutating tools): allowlist only
 */
export function headlessApproves(
  request: ApprovalRequestLike,
  risk: RiskAssessment | null,
): boolean {
  if (risk?.level === "dangerous") return false;
  if (risk) return true;
  return HEADLESS_APPROVED_TOOLS.has(request.toolId);
}
