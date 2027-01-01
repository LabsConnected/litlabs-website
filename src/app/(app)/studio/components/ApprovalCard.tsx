"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Lock, ShieldCheck } from "lucide-react";
import { customerToolLabel } from "../stores/useExecutionStore";

/* ── Types ────────────────────────────────────────────────────────── */

export interface ApprovalInputs {
  toolId: string;
  reason: string;
  pausedRunId?: string;
  inputs?: Record<string, unknown>;
}

export interface ApprovalCardProps {
  approval: ApprovalInputs;
  onResolve?: (decision: "approved" | "rejected") => void;
  onEdit?: () => void;
  autoApproved?: boolean;
  isDeploy?: boolean;
  compact?: boolean;
  /**
   * Client-side approval lifecycle phase. The card stays mounted through
   * every phase: "submitting" disables the buttons, "executing" shows the
   * run in progress, and "failed" shows the backend error with a Retry
   * affordance (re-POSTs the same pausedRunId — no silent clear, no auto
   * re-request; when `expired` is set the retry re-requests a fresh gate).
   */
  phase?: "idle" | "submitting" | "executing" | "failed";
  /** Backend error shown when phase is "failed". */
  error?: string | null;
  /** Whether the failed approval may be retried. Defaults to true. */
  retryable?: boolean;
  /**
   * True when the failure was an expiry: the retry affordance re-requests
   * a fresh gate, so the button reads "Request again" instead of
   * "Retry approval".
   */
  expired?: boolean;
  /**
   * Re-submits the approval decision for the same paused run.
   */
  onRetry?: () => void;
  /**
   * The agent execution mode in effect when the approval was raised
   * ("plan" | "act" | "auto"). Rendered as a pill in the header so the
   * user can see which lane they are approving into. Optional: when
   * absent no pill renders — the card never guesses the mode.
   *
   * Honesty note: this is the client's selected mode at render time,
   * passed down by the Studio surface. Binding the mode into the
   * server-side approval request is separate work (mode-pill honesty
   * track); until then the pill reflects the user's current selection,
   * not a server-attested lane.
   */
  mode?: "plan" | "act" | "auto";
  /**
   * The name of the project this gate belongs to, when the rendering
   * surface knows it. Used only to name the target of zero-arg tools
   * (project.deploy above all: its inputs are empty by schema, so the
   * project name is the subject). Optional: when absent, the deploy
   * subject falls back to "this project" — the card never invents a name.
   */
  projectName?: string;
  /**
   * Constraint ledger (prototype trust surface, 2026-12-29): the real
   * guardrails in force for THIS gate, supplied by the rendering
   * surface from live state (mode, project scope, publish gate).
   * The card renders exactly what it is given — it never invents a
   * constraint. When absent, the ledger derives only from props the
   * card already holds (deploy gate, mode, project, paused run).
   */
  constraints?: ApprovalConstraint[];
}

export interface ApprovalConstraint {
  label: string;
  detail: string;
  /** held = enforced now; waiting = enforced once decided. */
  state: "held" | "waiting";
}

/* ── Helpers ──────────────────────────────────────────────────────── */

/** Keys that strongly suggest a value is a list of files/paths. */
const FILE_LIKE_KEY = /^(files?|paths?|file[_-]?paths?|filenames?|file[_-]?names?|targets?|changed|added|modified|deleted|creations?)$/i;

/** Heuristic: does this string look like a file path or filename? */
function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.includes("/") || trimmed.includes("\\")) return true;
  if (trimmed.startsWith("~")) return true;
  return /\.[a-z0-9]{1,8}$/i.test(trimmed);
}

/**
 * Count affected files from tool inputs when it can be done confidently.
 * Looks for arrays/objects under file-like keys, or arrays whose items all
 * look like paths. Returns null when nothing file-like is found so the
 * caller can omit the line entirely.
 */
function countAffectedFiles(inputs?: Record<string, unknown>): number | null {
  if (!inputs) return null;
  let count = 0;
  let found = false;

  for (const [key, value] of Object.entries(inputs)) {
    if (Array.isArray(value)) {
      const strings = value.filter(
        (item): item is string => typeof item === "string"
      );
      if (strings.length > 0 && FILE_LIKE_KEY.test(key)) {
        // Key explicitly says files/paths — trust the count even for bare names.
        count += strings.length;
        found = true;
      } else if (strings.length > 0 && strings.every(looksLikePath)) {
        count += strings.length;
        found = true;
      } else {
        // Arrays of objects with path-ish fields (e.g. [{ path, kind }]).
        const objects = value.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item)
        );
        if (objects.length > 0) {
          const pathish = objects.filter((obj) => {
            const candidate =
              obj.path ?? obj.file ?? obj.filePath ?? obj.filename ?? obj.name;
            return typeof candidate === "string" && looksLikePath(candidate);
          });
          if (pathish.length > 0 && pathish.length === objects.length) {
            count += pathish.length;
            found = true;
          }
        }
      }
    } else if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      // Nested object: check for file-like keys one level down.
      const nested = value as Record<string, unknown>;
      for (const [nestedKey, nestedValue] of Object.entries(nested)) {
        if (!FILE_LIKE_KEY.test(nestedKey)) continue;
        if (Array.isArray(nestedValue)) {
          count += nestedValue.length;
          found = true;
        } else if (typeof nestedValue === "string" && looksLikePath(nestedValue)) {
          count += 1;
          found = true;
        } else if (
          typeof nestedValue === "object" &&
          nestedValue !== null &&
          !Array.isArray(nestedValue)
        ) {
          count += Object.keys(nestedValue).length;
          found = true;
        }
      }
    } else if (
      typeof value === "string" &&
      FILE_LIKE_KEY.test(key) &&
      looksLikePath(value)
    ) {
      count += 1;
      found = true;
    }
  }

  return found ? count : null;
}

export interface AffectedFileEntry {
  path: string;
  /** Intended action when it can be determined (key name or entry field). */
  action?: string;
}

/** Map an inputs key like "added"/"deleted"/"modified" to an action label. */
function actionForKey(key: string): string | undefined {
  const k = key.toLowerCase();
  if (/creat|add|new|insert/.test(k)) return "create";
  if (/delet|remov/.test(k)) return "delete";
  if (/modif|chang|edit|updat|patch|rewrit|write/.test(k)) return "edit";
  if (/renam|move/.test(k)) return "rename";
  return undefined;
}

function actionForObject(obj: Record<string, unknown>, fallback?: string): string | undefined {
  const raw = obj.action ?? obj.kind ?? obj.type ?? obj.operation;
  if (typeof raw === "string") return actionForKey(raw) ?? raw.toLowerCase();
  return fallback;
}

/**
 * Enumerate the affected files for display — same shapes as
 * countAffectedFiles, but returns the actual list (bounded to 24).
 */
function listAffectedFiles(inputs?: Record<string, unknown>): AffectedFileEntry[] {
  if (!inputs) return [];
  const out: AffectedFileEntry[] = [];
  const push = (path: string, action?: string) => {
    if (out.length < 24 && !out.some((e) => e.path === path)) out.push({ path, action });
  };

  for (const [key, value] of Object.entries(inputs)) {
    const keyAction = FILE_LIKE_KEY.test(key) ? actionForKey(key) : undefined;
    if (Array.isArray(value)) {
      const strings = value.filter((i): i is string => typeof i === "string");
      if (strings.length > 0 && (FILE_LIKE_KEY.test(key) || strings.every(looksLikePath))) {
        for (const p of strings) push(p, keyAction);
        continue;
      }
      for (const item of value) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const candidate = obj.path ?? obj.file ?? obj.filePath ?? obj.filename ?? obj.name;
        if (typeof candidate === "string" && looksLikePath(candidate)) {
          push(candidate, actionForObject(obj, keyAction));
        }
      }
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const nested = value as Record<string, unknown>;
      for (const [nestedKey, nestedValue] of Object.entries(nested)) {
        if (!FILE_LIKE_KEY.test(nestedKey)) continue;
        const nestedAction = actionForKey(nestedKey);
        if (Array.isArray(nestedValue)) {
          for (const p of nestedValue) if (typeof p === "string") push(p, nestedAction);
        } else if (typeof nestedValue === "string" && looksLikePath(nestedValue)) {
          push(nestedValue, nestedAction);
        } else if (typeof nestedValue === "object" && nestedValue !== null && !Array.isArray(nestedValue)) {
          for (const p of Object.keys(nestedValue)) if (looksLikePath(p)) push(p, nestedAction);
        }
      }
    } else if (typeof value === "string" && FILE_LIKE_KEY.test(key) && looksLikePath(value)) {
      push(value, keyAction);
    }
  }
  return out;
}

/** Keys whose string values are plausibly an image attached to the request. */
const IMAGE_URL_KEY = /(image|picture|photo|thumbnail|download.?url|image.?url)$/i;

/** First https URL in the inputs that is plausibly an image, else null. */
function findAttachedImageUrl(inputs?: Record<string, unknown>): string | null {
  if (!inputs) return null;
  for (const [key, value] of Object.entries(inputs)) {
    if (typeof value !== "string") continue;
    const v = value.trim();
    if (!/^https?:\/\//i.test(v)) continue;
    if (IMAGE_URL_KEY.test(key) || /\.(png|jpe?g|webp|gif|avif)(\?|#|$)/i.test(v)) {
      return v;
    }
  }
  return null;
}

/** Keys whose string value is the SUBJECT of the request — what the tool
 *  will act on (image.stock's `query`, a search's `query`, …). */
const SUBJECT_KEYS = ["query", "subject", "prompt", "description", "searchQuery", "search", "title", "text"];

/** Keys whose string value says WHERE the result lands. `newPath`
 *  (files.rename) outranks `path` — the source is already listed as an
 *  affected file; the destination is the rename target. `to`
 *  (files.move) is that tool's target path. */
const DESTINATION_KEYS = ["sitePath", "destinationPath", "destination", "outputPath", "targetPath", "savePath", "saveAs", "newPath", "path", "filePath", "to", "url"];

/** Keys that must never be rendered from inputs: internal ids and
 *  credential-shaped values. The card shows WHAT is being approved, never
 *  bookkeeping identifiers or secrets. */
const HIDDEN_PARAM_KEY = /id$|key|token|secret|password|auth|credential|allowOverwrite/i;

/** Keys whose values are payload bodies, not parameters. */
const BODY_PARAM_KEY = /^(content|body|html|code|css|script)$/i;

/** Per-tool subject keys: where the subject lives for tools the generic
 *  SUBJECT_KEYS don't cover (registry-wide audit, ART-20261111-080 —
 *  terminal.execute's `command` IS the thing being approved, git.commit's
 *  `message`, memory.store's `content`, …). */
const TOOL_SUBJECT_KEYS: Record<string, string[]> = {
  "terminal.execute": ["command"],
  "git.commit": ["message"],
  "memory.store": ["content"],
  "site.patch": ["heading", "section"],
  "project.insert_asset": ["name"],
  "assets.save": ["name"],
  "image.saveAsset": ["name"],
  "checkpoint.create": ["label"],
};

/** Tools whose only identifying argument is an internal id. The card
 *  shows it truncated — the same treatment the paused-run id already
 *  gets on this card — and never in full. */
const TOOL_ID_SUBJECTS: Record<string, { key: string; label: string }> = {
  "checkpoint.restore": { key: "checkpointId", label: "checkpoint" },
  "canvas.removeNode": { key: "nodeId", label: "node" },
  "canvas.editNode": { key: "nodeId", label: "node" },
  "canvas.moveNode": { key: "nodeId", label: "node" },
  "image.attachReference": { key: "assetId", label: "asset" },
  "image.selectResult": { key: "resultId", label: "result" },
  "image.sendToCanvas": { key: "resultId", label: "result" },
  "assets.useInProject": { key: "assetId", label: "asset" },
};

/**
 * Structural subjects for tools whose input schema is EMPTY (project.deploy
 * takes no arguments at all) or whose subject is staged outside the args
 * (creator-state generators: music/video/station image): the frozen inputs
 * carry nothing, so the subject states exactly what approving DOES. No
 * fields are invented — the project name, when present, is the run's own
 * project supplied verbatim by the rendering surface.
 */
export function structuralSubjectFor(
  toolId: string,
  projectName?: string,
): { label: string; value: string } | null {
  switch (toolId) {
    case "project.deploy":
    case "deploy.execute":
    case "deploy.preview":
      return {
        label: "target",
        value: projectName
          ? `Publish “${projectName}” to its public site URL`
          : "Publish this project to its public site URL",
      };
    case "preview.open":
      return { label: "target", value: "Open this project's live preview" };
    case "preview.stop":
      return { label: "target", value: "Stop this project's running preview" };
    case "preview.start":
    case "preview.launch":
      return { label: "target", value: "Start this project's preview server" };
    case "preview.reload":
      return { label: "target", value: "Restart this project's preview server" };
    case "music.generate":
      return { label: "target", value: "Generate a track from the Music settings staged in this session" };
    case "video.generate":
      return { label: "target", value: "Generate a video from the Video settings staged in this session" };
    case "video.imageToVideo":
      return { label: "target", value: "Animate the selected image asset into a video" };
    case "image.generate":
      return { label: "target", value: "Generate an image from the prompt staged in this session" };
    default:
      return null;
  }
}

export interface ApprovalRequestDetails {
  subject?: { label: string; value: string };
  destination?: string;
  params: Array<{ key: string; value: string }>;
}

/**
 * Derive the readable "what is being approved" details from a paused
 * run's frozen inputs — for EVERY tool, not just image.generate.
 * (Larry, 2026-11-11: four image.stock gates were indistinguishable
 * because the card showed only the tool name; the subject sat in
 * inputs.query the whole time.) Values already shown elsewhere on the
 * card (affected file paths) are passed as `excludeValues` so nothing
 * renders twice. `opts.toolId` enables the per-tool subject resolution
 * (TOOL_SUBJECT_KEYS / TOOL_ID_SUBJECTS / structural subjects) for the
 * tools the generic keys miss — project.deploy above all, whose input
 * schema is empty and whose launch-flow pause synthesizes inputs:{},
 * so its card rendered the tool name alone (staging, 2026-11-11).
 */
export function deriveApprovalRequestDetails(
  inputs?: Record<string, unknown>,
  excludeValues: string[] = [],
  opts: { toolId?: string; projectName?: string } = {},
): ApprovalRequestDetails {
  const details: ApprovalRequestDetails = { params: [] };
  if (!inputs) {
    // Zero-arg gates may carry no inputs object at all — the structural
    // subject is the only truthful "what" there is for them.
    if (opts.toolId) {
      const structural = structuralSubjectFor(opts.toolId, opts.projectName);
      if (structural) details.subject = structural;
    }
    return details;
  }
  const excluded = new Set(excludeValues);
  const used = new Set<string>();
  const asTrimmedString = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  for (const key of SUBJECT_KEYS) {
    const value = asTrimmedString(inputs[key]);
    if (value) {
      details.subject = {
        label: key,
        value: value.length > 180 ? `${value.slice(0, 180)}…` : value,
      };
      used.add(key);
      break;
    }
  }
  for (const key of DESTINATION_KEYS) {
    const value = asTrimmedString(inputs[key]);
    if (value && !excluded.has(value)) {
      details.destination = value;
      used.add(key);
      break;
    }
  }
  // Per-tool subject sources, then id subjects, then structural subjects
  // for zero-arg tools — each step only fires when the generic pass found
  // no subject, and every value still comes from the frozen inputs (or,
  // for the structural step, from the tool's own semantics alone).
  if (!details.subject && opts.toolId) {
    for (const key of TOOL_SUBJECT_KEYS[opts.toolId] ?? []) {
      const value = asTrimmedString(inputs[key]);
      if (value) {
        details.subject = {
          label: key,
          value: value.length > 180 ? `${value.slice(0, 180)}…` : value,
        };
        used.add(key);
        break;
      }
    }
  }
  if (!details.subject && opts.toolId) {
    const idSpec = TOOL_ID_SUBJECTS[opts.toolId];
    if (idSpec) {
      const value = asTrimmedString(inputs[idSpec.key]);
      if (value) {
        details.subject = { label: idSpec.label, value: `${value.slice(0, 8)}…` };
        used.add(idSpec.key);
      }
    }
  }
  if (!details.subject && opts.toolId) {
    const structural = structuralSubjectFor(opts.toolId, opts.projectName);
    if (structural) details.subject = structural;
  }
  for (const [key, value] of Object.entries(inputs)) {
    if (details.params.length >= 6) break;
    if (used.has(key) || FILE_LIKE_KEY.test(key) || BODY_PARAM_KEY.test(key)) continue;
    if (HIDDEN_PARAM_KEY.test(key)) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const s = String(value).trim();
    if (s.length === 0 || s.length > 48 || /^https?:\/\//i.test(s)) continue;
    if (excluded.has(s)) continue;
    details.params.push({ key, value: s });
  }
  return details;
}

/**
 * Approval details for a specific tool. Wraps the generic derivation
 * with the one subject the generic pass cannot know: project.deploy's
 * publish TARGET. A deploy gate must say WHERE the site will be
 * published before the user approves it (Larry, 2026-11-11: the staging
 * deploy card showed a bare tool name) — "Netlify" when the frozen
 * inputs carry target "netlify", "LiTT Hosting" otherwise.
 *
 * Union with PR #924's structural subjects (merge, 2026-11-12): the
 * delegation passes toolId/projectName through so every per-tool and
 * structural subject resolves; for project.deploy the target subject
 * below then replaces the generic structural one, because WHERE the
 * site publishes is the fact the approver needs.
 */
export function deriveApprovalDetailsForTool(
  toolId: string,
  inputs?: Record<string, unknown>,
  excludeValues: string[] = [],
  opts: { projectName?: string } = {},
): ApprovalRequestDetails {
  const details = deriveApprovalRequestDetails(inputs, excludeValues, {
    toolId,
    projectName: opts.projectName,
  });
  if (toolId === "site.compose" && inputs) {
    // The generic pass only surfaces scalar params, so a compose plan
    // showed just title/theme/hue and hid what will actually be built
    // (2026-12-18: Larry could not see the brief's sections on the
    // card). The plan already carries them — list the section
    // headings as one row. The plan may sit flat on the inputs or
    // nested under `plan` (the repair write-back keeps both shapes).
    const nested = inputs.plan;
    const planSource =
      nested && typeof nested === "object" && !Array.isArray(nested)
        ? (nested as Record<string, unknown>)
        : inputs;
    const sections = Array.isArray(planSource.sections) ? planSource.sections : [];
    const labels: string[] = [];
    for (const section of sections) {
      if (!section || typeof section !== "object" || Array.isArray(section)) continue;
      const record = section as Record<string, unknown>;
      const kind = typeof record.kind === "string" ? record.kind : "";
      if (kind === "footer") continue;
      const heading = typeof record.heading === "string" ? record.heading.trim() : "";
      labels.push(heading || kind);
    }
    if (labels.length > 0) {
      details.params.push({ key: "sections", value: labels.join(" · ") });
    }
  }
  if (toolId === "project.deploy") {
    if (inputs?.target === "netlify") {
      // An explicitly chosen external target is the salient fact.
      details.subject = { label: "publish to", value: "Netlify" };
    } else if (!opts.projectName) {
      // No project name to name: name the default host instead.
      details.subject = { label: "publish to", value: "LiTT Hosting" };
    }
    // With a project name and no explicit Netlify target, the generic
    // structural subject (Publish "<name>" to its public site URL)
    // stands — it names the project, which is the richer fact.
    // The target is the subject now — don't repeat it as a param chip.
    details.params = details.params.filter((p) => p.key !== "target");
  }
  return details;
}

/** Short scalar params (size, style, …) to show as chips; prompt handled separately. */
function imageRequestParams(inputs?: Record<string, unknown>): Array<{ key: string; value: string }> {
  if (!inputs) return [];
  const out: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(inputs)) {
    if (key.toLowerCase() === "prompt") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const s = String(value).trim();
      if (s.length === 0 || s.length > 48 || /^https?:\/\//i.test(s)) continue;
      out.push({ key, value: s });
    }
  }
  return out.slice(0, 6);
}

/* ── Component ────────────────────────────────────────────────────── */

export function ApprovalCard({
  approval,
  onResolve,
  onEdit,
  autoApproved = false,
  isDeploy = false,
  compact = false,
  phase = "idle",
  error = null,
  retryable = true,
  expired = false,
  onRetry,
  mode,
  projectName,
  constraints,
}: ApprovalCardProps) {
  // FR-091: plain words, never the raw tool id (code.writeFile).
  // A compose gate is shown BEFORE anything is built, so its label
  // must not read as work already in progress ("Building your
  // page…") or imply the plan's requirements were checked in a
  // built page that does not exist yet (2026-12-31 review).
  const toolLabel =
    approval.toolId === "site.compose" && phase !== "executing"
      ? "Build your page"
      : customerToolLabel(approval.toolId);
  const affectedCount = countAffectedFiles(approval.inputs);
  const affectedFiles = listAffectedFiles(approval.inputs);
  const isBatch = affectedFiles.length > 1;
  const isImageRequest = approval.toolId === "image.generate";
  const imagePrompt =
    isImageRequest && typeof approval.inputs?.prompt === "string"
      ? approval.inputs.prompt.trim()
      : null;
  const imageParams = isImageRequest ? imageRequestParams(approval.inputs) : [];
  const attachedImageUrl = isImageRequest ? findAttachedImageUrl(approval.inputs) : null;
  // Generic request details for every non-image tool: subject +
  // destination + short params from the frozen inputs, so gates of the
  // same tool (e.g. four image.stock calls) are distinguishable BEFORE
  // approval. image.generate keeps its dedicated block above.
  const requestDetails = isImageRequest
    ? null
    : deriveApprovalDetailsForTool(approval.toolId, approval.inputs, affectedFiles.map((f) => f.path), {
        projectName,
      });
  const hasRequestDetails = Boolean(
    requestDetails && (requestDetails.subject || requestDetails.destination || requestDetails.params.length > 0),
  );
  // Once a decision is submitted the gate is consumed server-side — the
  // buttons must not be clickable again while submitting/executing, and a
  // failed gate offers Retry (same paused run) instead of a second decision.
  // Bounded, truthful executing status (2026-12-11 publish hang): show
  // elapsed time so "running" is never a silent, open-ended wait. The
  // server marks a stalled run failed at 10 minutes and the client
  // poller surfaces that — say so plainly.
  const [executingSeconds, setExecutingSeconds] = useState(0);
  useEffect(() => {
    if (phase !== "executing") {
      setExecutingSeconds(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setExecutingSeconds(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [phase]);
  const executingLabel =
    executingSeconds >= 60
      ? `${Math.floor(executingSeconds / 60)}m ${executingSeconds % 60}s`
      : `${executingSeconds}s`;
  const showButtons = !autoApproved && onResolve != null && phase !== "failed";
  const buttonsDisabled = phase === "submitting" || phase === "executing";

  // Constraint ledger rows: caller-supplied live guardrails first;
  // otherwise only facts this card already holds. No invented rows.
  const ledger: ApprovalConstraint[] =
    constraints && constraints.length > 0
      ? constraints
      : [
          ...(projectName
            ? [{ label: "Project scope", detail: `Only ${projectName} is touched by this gate.`, state: "held" as const }]
            : []),
          ...(mode
            ? [{ label: "Mode", detail: `${mode.toUpperCase()} mode is in effect for this run.`, state: "held" as const }]
            : []),
          {
            label: isDeploy ? "Publish gate" : "Approval gate",
            detail: isDeploy
              ? "Nothing goes live until you approve this exact deploy."
              : "This action does not run until you approve it.",
            state: "waiting" as const,
          },
          ...(approval.pausedRunId
            ? [{ label: "Paused run", detail: `Run ${approval.pausedRunId.slice(0, 8)} is paused, not running, while you decide.`, state: "held" as const }]
            : []),
        ];
  // Failure timeline: where this gate is in its lifecycle, so a
  // failure shows what already happened and that retry resumes the
  // same paused run instead of starting over.
  const timeline: { label: string; state: "done" | "current" | "todo" | "failed" }[] =
    phase === "failed"
      ? [
          { label: "Waiting for your decision", state: "done" },
          { label: expired ? "Gate expired" : "Decision did not land", state: "failed" },
          { label: expired ? "Request a fresh gate" : "Retry resumes the same paused run", state: "current" },
        ]
      : phase === "executing"
        ? [
            { label: "Waiting for your decision", state: "done" },
            { label: "Decision recorded", state: "done" },
            { label: "Running the approved action", state: "current" },
          ]
        : phase === "submitting"
          ? [
              { label: "Waiting for your decision", state: "done" },
              { label: "Sending your decision", state: "current" },
              { label: "Running the approved action", state: "todo" },
            ]
          : [
              { label: "Waiting for your decision", state: "current" },
              { label: "Decision recorded", state: "todo" },
              { label: "Running the approved action", state: "todo" },
            ];

  const borderColor = isDeploy ? "#ef444480" : "#e3b34140";
  const backgroundColor = isDeploy ? "#ef44440d" : "#e3b34108";
  const accentColor = isDeploy ? "#ef4444" : "#e3b341";

  return (
    <div
      data-testid="approval-card"
      className={compact ? "rounded-xl border p-2" : "rounded-xl border p-2.5"}
      style={{ borderColor, backgroundColor }}
    >
      {/* Header */}
      <div className={`flex items-center gap-2 ${compact ? "pb-1" : "pb-1.5"}`}>
        <AlertTriangle
          size={14}
          style={{ color: accentColor }}
          className="pointer-events-none shrink-0"
        />
        <span
          className="text-[12px] font-black uppercase tracking-wider"
          style={{ color: accentColor }}
        >
          {isDeploy ? "Deploy approval — always requires you" : "Approval required"}
        </span>
        {mode && (
          <span
            data-testid="approval-mode"
            className={
              mode === "act"
                ? "ml-auto rounded-full border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-[13px] font-black uppercase tracking-wider text-accent"
                : "ml-auto rounded-full border px-1.5 py-0.5 text-[13px] font-black uppercase tracking-wider"
            }
            style={
              mode === "act"
                ? undefined
                : {
                    color: "var(--text-muted)",
                    borderColor: "rgba(255,255,255,0.12)",
                    backgroundColor: "rgba(255,255,255,0.04)",
                  }
            }
          >
            {mode === "act" ? "Act" : mode === "plan" ? "Plan" : "Auto"}
          </span>
        )}
      </div>

      {/* Body */}
      <div
        className={`leading-tight ${compact ? "pb-1.5" : "pb-2"}`}
        style={{ color: "var(--text-secondary)" }}
      >
        <div className="text-[13px]">
          <span className="font-semibold">{toolLabel}</span>
          {affectedCount !== null && (
            <span
              className="ml-1.5 text-[12px] font-medium"
              style={{ color: "var(--text-muted)" }}
            >
              · {affectedCount} {affectedCount === 1 ? "file" : "files"} affected
            </span>
          )}
        </div>
        <div className="pt-0.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
          {approval.reason}
        </div>
        {approval.pausedRunId && (
          <div
            className="pt-1 font-mono text-[13px]"
            style={{ color: "var(--text-muted)" }}
          >
            run {approval.pausedRunId.slice(0, 8)}
          </div>
        )}
      </div>

      {/* Affected files — the group being approved. One card decides the
          whole set (Approve all / Reject), never silently per-file. */}
      {affectedFiles.length > 0 && (
        <div
          data-testid="approval-file-list"
          className="mb-2 max-h-28 overflow-y-auto rounded-lg border px-2 py-1.5"
          style={{
            borderColor: "rgba(255,255,255,0.08)",
            backgroundColor: "rgba(255,255,255,0.03)",
          }}
        >
          {affectedFiles.slice(0, 12).map((f) => (
            <div
              key={f.path}
              className="flex items-center gap-1.5 py-0.5 font-mono text-[12px] leading-snug"
              style={{ color: "var(--text-secondary)" }}
            >
              {f.action && (
                <span
                  className="shrink-0 rounded-full border px-1 py-px text-[12px] font-black uppercase tracking-wider"
                  style={{
                    borderColor: f.action === "delete" ? "#ef444466" : "rgba(255,255,255,0.12)",
                    color: f.action === "delete" ? "#fca5a5" : "var(--text-muted)",
                  }}
                >
                  {f.action}
                </span>
              )}
              <span className="truncate" title={f.path}>{f.path}</span>
            </div>
          ))}
          {affectedFiles.length > 12 && (
            <div className="pt-0.5 text-[13px]" style={{ color: "var(--text-muted)" }}>
              +{affectedFiles.length - 12} more
            </div>
          )}
        </div>
      )}

      {/* Request details — WHAT is being approved, for every tool. The
          subject is the frozen input the run will act on (image.stock:
          the photo query), never a paraphrase. */}
      {hasRequestDetails && requestDetails && (
        <div
          data-testid="approval-request-details"
          className="mb-2 rounded-lg border px-2 py-1.5"
          style={{
            borderColor: "rgba(255,255,255,0.08)",
            backgroundColor: "rgba(255,255,255,0.03)",
          }}
        >
          <div
            className="pb-1 text-[13px] font-black uppercase tracking-wider"
            style={{ color: "var(--text-muted)" }}
          >
            Request details
          </div>
          {requestDetails.subject && (
            <div
              data-testid="approval-request-subject"
              className="text-[13px] leading-snug"
              style={{ color: "var(--text-secondary)" }}
            >
              <span style={{ color: "var(--text-muted)" }}>{requestDetails.subject.label}: </span>
              {requestDetails.subject.value}
            </div>
          )}
          {requestDetails.destination && (
            <div
              data-testid="approval-request-destination"
              className="truncate pt-0.5 font-mono text-[12px]"
              style={{ color: "var(--text-secondary)" }}
              title={requestDetails.destination}
            >
              → {requestDetails.destination}
            </div>
          )}
          {requestDetails.params.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-1">
              {requestDetails.params.map(({ key, value }) =>
                key === "sections" ? (
                  // The compose plan's sections value is ~200 chars;
                  // forced into a rounded-full chip it wrapped into a
                  // giant multi-line bold block that read as huge text
                  // (Larry, 2026-12-18). Render it as a plain wrapped
                  // row at body size instead — same labels, same
                  // order, just readable.
                  <div
                    key={key}
                    data-testid="approval-request-sections"
                    className="w-full pt-0.5 text-[12px] leading-snug"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span style={{ color: "var(--text-muted)" }}>planned {key}: </span>
                    {value}
                  </div>
                ) : (
                  <span
                    key={key}
                    className="rounded-full border px-1.5 py-0.5 text-[11px] font-semibold"
                    style={{
                      borderColor: "rgba(255,255,255,0.1)",
                      backgroundColor: "rgba(255,255,255,0.04)",
                      color: "var(--text-muted)",
                    }}
                  >
                    {key}: {value}
                  </span>
                ),
              )}
            </div>
          )}
        </div>
      )}

      {/* Image request — honest preview. A real attached image renders as
          a thumbnail; otherwise the prompt + params show instead of faked
          pixels. Nothing here claims an image was generated. */}
      {isImageRequest && (
        <div
          data-testid="approval-image-request"
          className="mb-2 rounded-lg border px-2 py-1.5"
          style={{
            borderColor: "rgba(255,255,255,0.08)",
            backgroundColor: "rgba(255,255,255,0.03)",
          }}
        >
          <div
            className="pb-1 text-[13px] font-black uppercase tracking-wider"
            style={{ color: "var(--text-muted)" }}
          >
            Image request
          </div>
          {attachedImageUrl && (
            <>
              {/* Plain <img>: attached URLs are arbitrary user-supplied values
                  (data:/blob:), which next/image cannot optimize. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={attachedImageUrl}
                alt="Image attached to this approval request"
                data-testid="approval-image-thumbnail"
                className="max-h-40 w-full rounded-md object-cover"
              />
              <div
                className="pt-1 text-[13px]"
                style={{ color: "var(--text-muted)" }}
              >
                Attached image — came with the request, not generated.
              </div>
            </>
          )}
          {!attachedImageUrl && !imagePrompt && imageParams.length === 0 && (
            // Station image.generate carries no args — its prompt is staged
            // in creator state, not in the frozen inputs. Say what will be
            // generated instead of rendering an empty "Image request" box.
            <div
              data-testid="approval-image-structural"
              className="pt-1 text-[13px] leading-snug"
              style={{ color: "var(--text-secondary)" }}
            >
              {structuralSubjectFor("image.generate")?.value}
            </div>
          )}
          {imagePrompt && (
            <div
              data-testid="approval-image-prompt"
              className="pt-1 text-[13px] italic leading-snug"
              style={{ color: "var(--text-secondary)" }}
            >
              &ldquo;{imagePrompt}&rdquo;
            </div>
          )}
          {imageParams.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-1">
              {imageParams.map(({ key, value }) => (
                <span
                  key={key}
                  className="rounded-full border px-1.5 py-0.5 text-[13px] font-bold"
                  style={{
                    borderColor: "rgba(255,255,255,0.1)",
                    backgroundColor: "rgba(255,255,255,0.04)",
                    color: "var(--text-muted)",
                  }}
                >
                  {key}: {value}
                </span>
              ))}
            </div>
          )}
          {!attachedImageUrl && (
            <div
              className="pt-1 text-[13px]"
              style={{ color: "var(--text-muted)" }}
            >
              No image generated yet — approving runs the generation.
            </div>
          )}
        </div>
      )}

      {/* Constraint ledger — the guardrails holding this gate. */}
      <div
        data-testid="approval-constraint-ledger"
        className="mb-2 rounded-lg border px-2 py-1.5"
        style={{ borderColor: "rgba(255,255,255,0.08)", backgroundColor: "rgba(255,255,255,0.03)" }}
      >
        <div className="flex items-center gap-1.5 pb-1 text-[11px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
          <ShieldCheck size={12} aria-hidden /> Constraints for this gate
        </div>
        <ul className="grid gap-1">
          {ledger.map((row) => (
            <li key={row.label} className="flex items-start gap-1.5 text-[12px] leading-snug" style={{ color: "var(--text-secondary)" }}>
              {row.state === "held" ? (
                <CheckCircle2 size={13} className="mt-0.5 shrink-0" style={{ color: "var(--litt-primary)" }} aria-hidden />
              ) : (
                <Lock size={13} className="mt-0.5 shrink-0" style={{ color: accentColor }} aria-hidden />
              )}
              <span><span className="font-bold">{row.label}:</span> {row.detail}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* Gate timeline — waiting / decided / running, or the failure
          path with its resume step named. */}
      <ol data-testid="approval-timeline" aria-label="Approval progress" className="mb-2 grid gap-1">
        {timeline.map((step) => (
          <li
            key={step.label}
            data-state={step.state}
            className="flex items-center gap-1.5 text-[12px] leading-snug"
            style={{ color: step.state === "failed" ? "#fca5a5" : step.state === "current" ? "var(--text-primary)" : "var(--text-muted)" }}
          >
            <span aria-hidden className="grid h-4 w-4 shrink-0 place-items-center rounded-full border text-[9px] font-black" style={{ borderColor: "rgba(255,255,255,0.16)" }}>
              {step.state === "done" ? "✓" : step.state === "failed" ? "!" : step.state === "current" ? "•" : ""}
            </span>
            <span className={step.state === "current" ? "font-bold" : undefined}>{step.label}</span>
          </li>
        ))}
      </ol>

      {/* Status line — submitting / executing / failed */}
      {phase === "submitting" && (
        <div
          data-testid="approval-status"
          className="pb-1.5 text-[12px] font-bold"
          style={{ color: "var(--text-secondary)" }}
        >
          Submitting approval…
        </div>
      )}
      {phase === "executing" && (
        <div
          data-testid="approval-status"
          className="pb-1.5 text-[12px] font-bold"
          style={{ color: "var(--text-secondary)" }}
        >
          Approved — running… ({executingLabel})
          <div className="font-normal" style={{ color: "var(--text-muted)" }}>
            {isDeploy
              ? "Publishing usually finishes in under a minute. If it stalls, it is marked failed within 10 minutes — you will see the result here, never a silent hang."
              : "If this stalls, it is marked failed within 10 minutes — you will see the result here, never a silent hang."}
          </div>
        </div>
      )}
      {phase === "failed" && (
        <div
          data-testid="approval-error"
          className="mb-1.5 rounded-lg border px-2 py-1.5 text-[12px] leading-snug"
          style={{
            borderColor: "#ef444466",
            backgroundColor: "#ef444412",
            color: "#fca5a5",
          }}
          role="alert"
        >
          <span className="font-bold">Approval failed: </span>
          {error || "The approval request failed."}
        </div>
      )}

      {/* Actions */}
      {autoApproved ? (
        <div
          className="text-[12px] italic"
          style={{ color: "var(--text-muted)" }}
        >
          Auto-approved in AUTO mode
        </div>
      ) : phase === "failed" ? (
        <div className="flex gap-1.5">
          {retryable && onRetry ? (
            <button
              type="button"
              data-testid="approval-retry"
              onClick={onRetry}
              className="flex-1 rounded-lg border border-accent/40 bg-accent/10 min-h-11 px-3 py-2.5 text-[13px] font-bold text-accent transition hover:bg-accent/20"
            >
              {expired ? "Request again" : "Retry approval"}
            </button>
          ) : (
            <div
              className="flex-1 py-1.5 text-center text-[12px]"
              style={{ color: "var(--text-muted)" }}
            >
              This approval can no longer be retried.
            </div>
          )}
        </div>
      ) : (
        showButtons && (
          <div className="sticky bottom-0 z-10 flex gap-1.5 pb-1 pt-2" style={{ backgroundColor: "var(--studio-card)" }}>
            <button
              type="button"
              data-testid="approval-approve"
              onClick={() => onResolve?.("approved")}
              disabled={buttonsDisabled}
              className="flex-1 rounded-lg border border-accent/40 bg-accent/10 min-h-11 px-3 py-2.5 text-[13px] font-bold text-accent transition hover:bg-accent/20 disabled:opacity-40"
            >
              {phase === "submitting" ? "Submitting…" : phase === "executing" ? "Running…" : isBatch ? "Approve all" : "Approve"}
            </button>
            {onEdit && !buttonsDisabled && (
              <button
                type="button"
                data-testid="approval-edit"
                onClick={onEdit}
                className="rounded-lg border min-h-11 px-4 py-2.5 text-[13px] font-bold transition hover:bg-white/10"
                style={{
                  borderColor: "rgba(255,255,255,0.07)",
                  backgroundColor: "rgba(255,255,255,0.04)",
                  color: "var(--text-secondary)",
                }}
              >
                Edit
              </button>
            )}
            <button
              type="button"
              data-testid="approval-deny"
              onClick={() => onResolve?.("rejected")}
              disabled={buttonsDisabled}
              className="flex-1 rounded-lg border min-h-11 px-3 py-2.5 text-[13px] font-bold transition hover:bg-white/10 disabled:opacity-40"
              style={{
                borderColor: "#ef444466",
                backgroundColor: "#ef444412",
                color: "#ef4444",
              }}
            >
              {isBatch ? "Reject" : "Deny"}
            </button>
          </div>
        )
      )}
    </div>
  );
}
