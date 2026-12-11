/**
 * status-context — the derivation behind the persistent status strip.
 *
 * The strip under the composer answers four questions at a glance and
 * NOTHING else:
 *
 *   what is serving   (model · provider)
 *   where it runs     (LOCAL / PC-ASSISTED / REMOTE)
 *   where I am        (workspace / branch · session name)
 *   how it is going   (context used · generation speed · elapsed)
 *
 * Truth rules (same philosophy as runtime-state.ts):
 *   - The model/provider shown is the one that ACTUALLY served the last
 *     request. Before any request, the configured label is shown — never
 *     a provider the session cannot call.
 *   - The locus is derived from the lane that answered the probe, not
 *     from a config flag: a phone pointed at its PC is PC-ASSISTED, not
 *     LOCAL, because inference happens on the PC.
 *   - Speed is measured from real streamed characters over the real
 *     streaming window. Tokens are approximated at ~4 chars/token, so the
 *     label carries "≈". Nothing is invented when the data is absent —
 *     the segment is simply dropped.
 *
 * Pure and framework-agnostic; covered by status-context.test.ts.
 */

import { singleLine, truncateHead } from "./text-wrap.js";

// ─── Execution locus ─────────────────────────────────────────────────

/** Where the MODEL runs — not where the tools run. */
export type ExecutionLocus = "LOCAL" | "PC-ASSISTED" | "REMOTE";

export interface LocusInput {
  /** Configured model execution target ("local" | "remote"). */
  executionTarget: "local" | "remote" | string;
  /** Which network tier answered the local daemon probe, when known. */
  laneRoute?: "local" | "lan" | "tailscale" | null;
  /** True only when the local daemon actually answered. */
  laneReady?: boolean;
}

/**
 * LOCAL      — inference on this machine (loopback daemon).
 * PC-ASSISTED — inference on a PC over LAN/Tailscale; tools stay here.
 * REMOTE      — server-executed / cloud provider.
 */
export function deriveExecutionLocus(input: LocusInput): ExecutionLocus {
  if (input.executionTarget === "remote") return "REMOTE";
  if (input.laneRoute === "lan" || input.laneRoute === "tailscale") return "PC-ASSISTED";
  return "LOCAL";
}

// ─── Session name ────────────────────────────────────────────────────

/** Conversation label from the opening user turn (the same anchor the
 *  resume list uses). "new session" before the first message. */
export function sessionLabel(
  messages: ReadonlyArray<{ role: string; content: string }>,
  max = 34,
): string {
  const first = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
  if (!first) return "new session";
  return truncateHead(singleLine(first.content), max);
}

// ─── Metrics ─────────────────────────────────────────────────────────

/** Live stream accounting, mutated by the transcript hot path and read
 *  by the status bar on its own (1 Hz) clock — never per token. */
export interface StreamMetrics {
  /** Epoch ms of the first streamed delta of the current turn. */
  startedAt: number | null;
  /** Epoch ms of the most recent delta (the streaming window's end). */
  lastAt: number | null;
  /** Characters actually received for this turn. */
  chars: number;
}

export function emptyStreamMetrics(): StreamMetrics {
  return { startedAt: null, lastAt: null, chars: 0 };
}

/** Characters per token used for the labelled approximation. */
const CHARS_PER_TOKEN = 4;

/**
 * "≈ 42 tok/s" from REAL received characters over the REAL streaming
 * window, or null when there is not enough signal to state anything.
 * Returns null under 1s or under 40 characters — a 3-character burst is
 * not a generation rate.
 */
export function formatGenerationSpeed(
  metrics: StreamMetrics | null | undefined,
  now: number,
): string | null {
  if (!metrics || metrics.startedAt === null || metrics.chars < 40) return null;
  const end = metrics.lastAt ?? now;
  const seconds = (end - metrics.startedAt) / 1000;
  if (seconds < 1) return null;
  const perSecond = Math.round((metrics.chars / CHARS_PER_TOKEN) / seconds);
  if (perSecond <= 0) return null;
  return `≈ ${perSecond} tok/s`;
}

/**
 * "ctx 12%" — prompt-context share of the KNOWN window, approximated
 * from the transcript's character count. Null when the window is unknown
 * or usage is under 1% (a 4k conversation in a 1M window is not a
 * meaningful percentage, and printing 0% every frame is noise).
 */
export function formatContextUsage(
  usedChars: number,
  contextWindow: number | null | undefined,
): string | null {
  if (!contextWindow || contextWindow <= 0 || usedChars <= 0) return null;
  const usedTokens = usedChars / CHARS_PER_TOKEN;
  const pct = (usedTokens / contextWindow) * 100;
  if (pct < 1) return null;
  return `ctx ${pct >= 99.5 ? 100 : Math.round(pct)}%`;
}

// ─── The strip ───────────────────────────────────────────────────────

export type StatusRole = "text" | "muted" | "dim" | "brand" | "lime" | "remote" | "warn";

export interface StatusSegment {
  text: string;
  role: StatusRole;
}

export interface StatusContextInput {
  /** Active model (what actually served), or the configured brain label. */
  model: string | null;
  /** Provider label ("Ollama", "OpenAI", …) — null when not yet known. */
  provider: string | null;
  locus: ExecutionLocus;
  project: string;
  branch: string;
  /** Conversation label (sessionLabel()). */
  session: string;
  /** "ctx 12%" or null. */
  context: string | null;
  /** "≈ 42 tok/s" or null. */
  speed: string | null;
  /** "0:12" while a run is live, else null. */
  elapsed: string | null;
  /** Terminal width. */
  width: number;
}

export const LOCUS_COLOR_ROLE: Record<ExecutionLocus, StatusRole> = {
  LOCAL: "lime",
  "PC-ASSISTED": "warn",
  REMOTE: "remote",
};

/**
 * Build the strip for a terminal width.
 *
 *   >= 96 cols  model · provider  | locus | workspace/branch | session | ctx | speed · elapsed
 *   >= 60 cols  model · provider  | locus | workspace/branch | speed · elapsed
 *   <  60 cols  model · provider  | locus
 *
 * Phones (narrow) keep exactly the four facts that matter there — model,
 * provider, execution location — with the runtime state already on the
 * row above. Nothing is truncated into an unreadable smear.
 */
export function formatStatusContext(input: StatusContextInput): StatusSegment[] {
  const parts: StatusSegment[] = [];

  const model = input.model ? truncateHead(input.model, 28) : "model pending";
  parts.push({ text: model, role: "text" });
  if (input.provider) parts.push({ text: sep("·"), role: "dim" }, { text: input.provider, role: "muted" });

  parts.push({ text: sep("·"), role: "dim" }, { text: input.locus, role: LOCUS_COLOR_ROLE[input.locus] });

  if (input.width >= 60) {
    const workspace = input.branch && input.branch !== "unknown"
      ? `${input.project}/${input.branch}`
      : input.project;
    if (workspace) {
      parts.push({ text: sep("·"), role: "dim" }, { text: truncateHead(workspace, 40), role: "muted" });
    }
  }

  if (input.width >= 96) {
    if (input.session) parts.push({ text: sep("·"), role: "dim" }, { text: input.session, role: "dim" });
    if (input.context) parts.push({ text: sep("·"), role: "dim" }, { text: input.context, role: "muted" });
  }

  // The one live measurement: speed while generating, elapsed otherwise.
  const timing = input.speed
    ? [input.speed, input.elapsed].filter(Boolean).join(" · ")
    : input.elapsed
      ? input.elapsed
      : null;
  if (timing && input.width >= 60) {
    parts.push({ text: sep("·"), role: "dim" }, { text: timing, role: "muted" });
  }

  return parts;
}

/** Separator glyph, kept out of inline literals for readability. */
function sep(glyph: string): string {
  return ` ${glyph} `;
}
