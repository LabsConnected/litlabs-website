/**
 * Studio new-project guard — the deterministic decision the Studio
 * messages route applies when a user asks, inside a chat bound to an
 * existing project, to create a NEW project.
 *
 * Incident (staging candidate 52f96fc0, Android, 2026-12-05 ~18:19 and
 * ~18:23 ET): the tester asked LiTT to create a new project for a
 * disposable build. The route resolved the run's project from the
 * conversation's binding alone and never classified the request; the
 * Studio agent loop has no create_project tool, so the model — handed
 * the bound project's workspace ("Benchmark Roofing Test Dec 5") — did
 * the only thing it could: it started proposing build actions there,
 * and approval cards for that project appeared twice. Only the human
 * denying both approvals prevented writes in the wrong project.
 *
 * Larry's standing rule: chat states its target project before acting,
 * never auto-jumps projects, and a request to create a project must
 * create and target the NEW project. This classifier is the route's
 * gate for that rule:
 *
 *  - "create" — an explicit, unambiguous new-project request that
 *    NAMES the project. The route creates it, moves the chat to it,
 *    and the run targets it.
 *  - "ask" — an explicit new-project request with no usable name. The
 *    route stops with a 409 naming the project the chat is currently
 *    tied to; nothing runs anywhere.
 *  - "none" — everything else: discussion and questions, work on the
 *    current project, and new-DELIVERABLE phrasing with no project ask
 *    ("build a new website" — the dashboard composer owns
 *    deliverable-first creation; in-project chat keeps its existing
 *    behaviour). Existing flows are untouched.
 *
 * The creation signal reuses the intent router's own classification —
 * the same gates the planner and the dashboard BuildConsole use — so
 * the surfaces cannot drift apart.
 */

import { classifyNewProjectSignal } from "@/lib/intent-router/router";

export type StudioNewProjectDecision =
  | { kind: "none" }
  | { kind: "ask" }
  | { kind: "create"; name: string };

// The ask must be about a PROJECT, not just a new deliverable: the
// word "project" in a creation frame. "Build a new website" carries no
// project ask and stays ordinary in-project work on this surface.
const EXPLICIT_PROJECT_ASK =
  /\b(?:new|another|fresh)\s+project\b|\bproject\s+(?:called|named)\b|\b(?:create|start|spin\s+up|scaffold|set\s+up)\s+(?:me\s+|us\s+)?(?:a\s+|an\s+)?(?:new\s+)?project\b/i;

// Name extraction is deliberately conservative: a quoted name, or a
// plain name introduced by called/named/name it, cut at the first
// conjunction, preposition, or punctuation boundary. Anything less
// explicit is ambiguity — the route asks instead of guessing.
const CALLED_NAME_QUOTED =
  /\b(?:called|named|name\s+it)\s*["“”]([^"“”\n]{2,80})["“”]/i;
const ANY_QUOTED_NAME = /["“”]([^"“”\n]{2,80})["“”]/;
const CALLED_NAME_PLAIN =
  /\b(?:called|named|name\s+it)\s+([A-Za-z0-9][^.,\n]{1,78}?)(?=\s+(?:and|for|to|with)\b|[.,\n]|$)/i;

function extractProjectName(message: string): string | null {
  const quoted =
    CALLED_NAME_QUOTED.exec(message)?.[1] ?? ANY_QUOTED_NAME.exec(message)?.[1];
  if (quoted) {
    const name = quoted.trim();
    if (name.length >= 2) return name;
  }
  const plain = CALLED_NAME_PLAIN.exec(message)?.[1];
  if (plain) {
    const name = plain.trim().replace(/["“”]+$/g, "").trim();
    if (name.length >= 2) return name;
  }
  return null;
}

export function classifyStudioNewProjectRequest(
  message: string,
): StudioNewProjectDecision {
  if (!message || !message.trim()) return { kind: "none" };

  const signal = classifyNewProjectSignal(message);
  if (
    !signal.requestsNewProject ||
    !signal.actionMatched ||
    (signal.action !== "create" && signal.action !== "generate")
  ) {
    return { kind: "none" };
  }

  if (!EXPLICIT_PROJECT_ASK.test(message)) return { kind: "none" };

  const name = extractProjectName(message);
  return name ? { kind: "create", name } : { kind: "ask" };
}
