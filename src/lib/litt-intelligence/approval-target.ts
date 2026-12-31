/**
 * Approval target naming — Larry's standing rule: before any mutating
 * action, the conversation names the project it will act on.
 *
 * The agent loop builds an approval reason for every gated tool call;
 * that reason is what the user reads in the assistant's reply ("I need
 * your approval to run …"), in the approval_required progress event,
 * and on the approval card itself (via the paused-run record). Prefixing
 * the reason with the run's target project makes the target a
 * server-attested part of every one of those surfaces — it does not
 * depend on the model remembering to state it, and it cannot drift from
 * the project the run is actually bound to, because the name is
 * injected from the run's server-side config, never from model output.
 *
 * Incident behind this (staging, 2026-12-05): a create-new-project
 * request produced build approval cards against the project the chat
 * happened to be bound to. The cards named the tool and the files —
 * nothing on them forced the wrong target to be obvious before the
 * user decided.
 */
const PLACEHOLDER_PROJECT_NAMES = new Set(["new project", "litt chat", "untitled", "untitled project"]);

export function approvalReasonWithTarget(
  reason: string,
  projectName?: string | null,
  planTitle?: string | null,
): string {
  let name = typeof projectName === "string" ? projectName.trim() : "";
  // A still-placeholder project ("New Project") is not a target the
  // user can verify (2026-12-29, Paws Up Austin: the card named
  // "New Project" while the plan carried the real title). When the
  // gated plan itself names the site, that title is the visible
  // binding; the compose renames the project to it on execution.
  const title = typeof planTitle === "string" ? planTitle.trim() : "";
  if (title && (!name || PLACEHOLDER_PROJECT_NAMES.has(name.toLowerCase()))) {
    name = title;
  }
  if (!name) return reason;
  // Never stack the prefix when the reason already names the project
  // (e.g. a destructive-action reason that identifies its target).
  if (reason.includes(name)) return reason;
  return `Project target: "${name}" — ${reason}`;
}
