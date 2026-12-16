/**
 * Intelligent project & workspace resolution (Larry, 2026-12-16).
 *
 * Pure, deterministic-first resolver shared by Studio surfaces.
 * The user is never forced to select a project before talking:
 * every message resolves to exactly one outcome —
 *   none       just talk, no project needed
 *   existing   a named/known owned project
 *   new        mint a clean isolated workspace
 *   ambiguous  ask once, naming the candidates; never guess a write
 *
 * Precedence: explicit target → conversation stamp → on-screen →
 * persisted last-active (context only) → name/context match →
 * intent class. Restore never executes anything; new builds
 * never inherit from a restored project. System/generic rows
 * (Global LiTT, LiTT Chat) never match by name.
 *
 * Shared contract with Freebuff Universal LiTT Core: same outcome
 * vocabulary, precedence, and ask-on-ambiguity rule. See
 * docs/PROJECT-RESOLUTION-CONTRACT.md.
 */

export type ResolutionOutcome = "none" | "existing" | "new" | "ambiguous";
export type IntentClass = "none" | "existing" | "new";
export type ResolutionSource =
  | "explicit"
  | "conversation"
  | "on_screen"
  | "last_active"
  | "name_match"
  | "intent";

export interface ResolvableProject {
  id: string;
  name: string;
  slug?: string | null;
  isSystem?: boolean | null;
  updatedAt?: string | null;
}

export interface LastActiveContext {
  projectId: string | null;
  conversationId: string | null;
  workspaceTool: string | null;
  deviceId: string | null;
  updatedAt: string | null;
}

export interface ResolutionInput {
  message: string;
  projects: ResolvableProject[];
  explicitProjectId?: string | null;
  conversationProjectId?: string | null;
  onScreenProjectId?: string | null;
  lastActive?: LastActiveContext | null;
}

export interface Resolution {
  outcome: ResolutionOutcome;
  intent: IntentClass;
  projectId: string | null;
  projectName: string | null;
  source: ResolutionSource;
  /** Plain-words target statement before any write; null for none/new. */
  targetStatement: string | null;
  /** Candidates to name when ambiguous. */
  candidates: { id: string; name: string }[];
  /** True when a different owned project is named than resolved. */
  wrongProjectRisk: boolean;
  namedProjectId: string | null;
}

const GENERIC_NAMES = new Set([
  "global litt",
  "litt chat",
  "litt",
  "untitled project",
  "my first project",
  "global-lit",
]);

const NEW_BUILD =
  /\b(build|create|make|start|launch|design)\b[^.?!]*\b(site|website|app|page|store|shop|landing|portfolio|blog|game|tool|dashboard|business)\b|\bnew (site|website|app|project|idea)\b|\b(start|begin|make|create|build)\b[^.?!]*\b(something new|fresh|from scratch|over)\b|\bsomething new\b|\bfrom scratch\b/i;
const EXISTING_WORK =
  /\b(fix|edit|change|update|continue|finish|add|remove|delete|publish|deploy|rename|move|replace|improve|redo)\b/i;
const NO_PROJECT =
  /^(hi|hey|hello|yo|thanks|thank you|ok|okay|yes|no|sure|what|why|how|when|who|where|can you explain|tell me|are you|do you)\b/i;

export function classifyIntent(message: string): IntentClass {
  const text = message.trim();
  if (!text) return "none";
  if (NEW_BUILD.test(text)) return "new";
  if (EXISTING_WORK.test(text)) return "existing";
  if (NO_PROJECT.test(text)) return "none";
  return "none";
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function isMatchable(project: ResolvableProject): boolean {
  if (project.isSystem) return false;
  return !GENERIC_NAMES.has(normalize(project.name));
}

/** Score a project name/slug mention inside the message, 0..1. */
export function nameMatchScore(message: string, project: ResolvableProject): number {
  if (!isMatchable(project)) return 0;
  const hay = ` ${normalize(message)} `;
  const name = normalize(project.name);
  const slug = project.slug ? normalize(project.slug) : "";
  if (name && hay.includes(` ${name} `)) return 1;
  if (slug && slug !== name && hay.includes(` ${slug} `)) return 0.95;
  const words = name.split(" ").filter((w) => w.length > 2);
  if (!words.length) return 0;
  const hit = words.filter((w) => hay.includes(` ${w} `)).length;
  return hit / words.length >= 0.99 ? 0.9 : hit / words.length >= 0.5 ? 0.6 : 0;
}

const MATCH_THRESHOLD = 0.6;
const MATCH_MARGIN = 0.25;

function owned(projects: ResolvableProject[], id?: string | null) {
  if (!id) return null;
  return projects.find((p) => p.id === id) ?? null;
}

function result(
  partial: Partial<Resolution> & Pick<Resolution, "outcome" | "intent" | "source">,
): Resolution {
  return {
    projectId: null,
    projectName: null,
    targetStatement: null,
    candidates: [],
    wrongProjectRisk: false,
    namedProjectId: null,
    ...partial,
  };
}

export function resolveProject(input: ResolutionInput): Resolution {
  const intent = classifyIntent(input.message);
  const projects = input.projects.filter((p) => p && p.id);

  // Name mentions first for the wrong-project guard, whatever wins.
  const scored = projects
    .map((p) => ({ p, score: nameMatchScore(input.message, p) }))
    .filter((s) => s.score >= MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score);
  const named = scored[0] ?? null;
  const namedAmbiguous =
    scored.length > 1 && scored[0].score - scored[1].score < MATCH_MARGIN;

  const finish = (r: Resolution): Resolution => {
    if (named && r.projectId && named.p.id !== r.projectId) {
      return { ...r, wrongProjectRisk: true, namedProjectId: named.p.id };
    }
    return { ...r, namedProjectId: named?.p.id ?? null };
  };

  // 1. Explicit target (named in message with clear margin, URL,
  //    manual switcher). A clear name mention is explicit.
  const explicit = owned(projects, input.explicitProjectId);
  if (explicit) {
    return finish(result({
      outcome: "existing", intent, source: "explicit",
      projectId: explicit.id, projectName: explicit.name,
      targetStatement: `Working in ${explicit.name}`,
    }));
  }
  if (named && !namedAmbiguous && intent !== "new") {
    return finish(result({
      outcome: "existing", intent, source: "name_match",
      projectId: named.p.id, projectName: named.p.name,
      targetStatement: `Working in ${named.p.name}`,
    }));
  }
  if (namedAmbiguous && intent === "existing") {
    return finish(result({
      outcome: "ambiguous", intent, source: "name_match",
      candidates: scored.slice(0, 3).map((s) => ({ id: s.p.id, name: s.p.name })),
    }));
  }

  // New-build intent mints clean — never inherits restored context.
  if (intent === "new") {
    return finish(result({ outcome: "new", intent, source: "intent" }));
  }
  // Plain conversation needs no project, ever.
  if (intent === "none") {
    return finish(result({ outcome: "none", intent, source: "intent" }));
  }

  // Existing-work intent: conversation stamp → on-screen → last-active.
  const chain: [ResolutionSource, ResolvableProject | null][] = [
    ["conversation", owned(projects, input.conversationProjectId)],
    ["on_screen", owned(projects, input.onScreenProjectId)],
    ["last_active", owned(projects, input.lastActive?.projectId)],
  ];
  for (const [source, project] of chain) {
    if (project) {
      return finish(result({
        outcome: "existing", intent, source,
        projectId: project.id, projectName: project.name,
        targetStatement: `Working in ${project.name}`,
      }));
    }
  }

  // Existing-work with no known target: ask once if candidates
  // exist, otherwise there is nothing to edit — talk first.
  const candidates = projects.filter(isMatchable).slice(0, 3);
  if (candidates.length > 1) {
    return finish(result({
      outcome: "ambiguous", intent, source: "intent",
      candidates: candidates.map((p) => ({ id: p.id, name: p.name })),
    }));
  }
  if (candidates.length === 1) {
    return finish(result({
      outcome: "existing", intent, source: "intent",
      projectId: candidates[0].id, projectName: candidates[0].name,
      targetStatement: `Working in ${candidates[0].name}`,
    }));
  }
  return finish(result({ outcome: "none", intent, source: "intent" }));
}

/**
 * Validate persisted last-active for restore-as-context.
 * Stale/foreign/system ids resolve to null (starter state),
 * silently. Restore is read-only: nothing executes.
 */
export function validateRestoreContext(
  lastActive: LastActiveContext | null | undefined,
  projects: ResolvableProject[],
): (LastActiveContext & { projectName: string }) | null {
  if (!lastActive?.projectId) return null;
  const project = owned(projects, lastActive.projectId);
  if (!project || project.isSystem) return null;
  return { ...lastActive, projectName: project.name };
}

/**
 * Dismissal for the small remembered-project indicator. Dismissing
 * hides only the indicator for that remembered project in this
 * session — it never deletes the project, clears last-active, or
 * blocks describing something new (which always mints clean).
 */
export function restoreIndicatorDismissalKey(projectId: string): string {
  return `litt:restore-indicator-dismissed:${projectId}`;
}

export function shouldShowRestoreIndicator(
  restore: { projectId: string } | null | undefined,
  dismissedProjectId: string | null | undefined,
): boolean {
  return Boolean(restore?.projectId) && restore!.projectId !== dismissedProjectId;
}

/** Last-writer-wins merge for cross-device sync; drafts stay local. */
export function mergeLastActive(
  current: LastActiveContext | null,
  incoming: LastActiveContext,
): LastActiveContext {
  if (!current?.updatedAt) return incoming;
  if (!incoming.updatedAt) return current;
  return incoming.updatedAt >= current.updatedAt ? incoming : current;
}
