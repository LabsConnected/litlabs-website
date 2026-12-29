"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { UserMessageAvatar } from "@/components/chat/MessageAvatar";
import { parseJarvisActions } from "@/lib/litt-context";
import { ActionChips } from "./canvas/ActionChips";
import {
  ExecutionBlock,
  toolActivityDotColor,
  type ExecutionDetailRecord,
} from "./ExecutionBlock";
import { useVoiceSession } from "@/app/(app)/studio/context/VoiceSessionContext";
import { useStudioContextOptional } from "@/app/(app)/studio/context/StudioContext";
import { resolveChatImageSrc } from "@/lib/assets/display-url";
import {
  AGENT_META,
  type ChatMessage,
  type AgentId,
} from "../stores/useStudioAgentStore";
import type { StudioTool } from "../lib/studio-destinations";
import { safeRefusalText } from "../lib/safe-refusals";
import type { MutationSummary, ExecutionEvent, ExecutionPhase } from "../stores/useExecutionStore";
import { customerToolLabel, useExecutionStore } from "../stores/useExecutionStore";
import {
  requirementForMode,
  evaluateCompletion,
  workLogLabel,
} from "@/lib/studio/completion-evidence";
import { getWalletDisplay } from "@/lib/wallet-display";
import {
  copyToClipboard,
  markdownToPlainText,
} from "@/lib/studio/message-copy";

/**
 * Kimi wiring item 3 — typewriter bookkeeping, module-level on purpose
 * (the pattern from Kimmy's AssistantPanel): a message that finished
 * typing once NEVER re-types, even when the transcript unmounts and
 * remounts (panel close/reopen, layout switch). Progress is kept per
 * message id so a mid-stream remount resumes instead of restarting.
 * Presentation only — the underlying message content is never altered,
 * and any control that needs the full text (copy, speak, downloads)
 * reads the message itself, not the typed prefix.
 */
const typedMessageIds = new Set<string>();
const typedProgressById = new Map<string, number>();

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Derive the work-log line from execution evidence only.
 *
 * Returns null when no work log should be shown. A conversational reply
 * carries no evidence and therefore no work log — it must never render as
 * completed work. `message.actions` are PROPOSED canvas actions the user can
 * click, so they are deliberately not counted as completed steps.
 */
function deriveWorkLog(
  message: ChatMessage,
  isFailed: boolean,
): { label: string; color: string } | null {
  const execution = message.execution;

  // A failed message still has to tell the truth about the workspace.
  //
  // This previously hardcoded "Failed — no work completed" without consulting
  // any evidence. A run that wrote bytes and then failed — or was cancelled
  // after a write landed — was labelled as having done nothing, while the
  // user's file on disk had already been rewritten. The checkpoint diff is
  // the authority, so it is consulted here too.
  if (isFailed) {
    // No execution evidence at all → no run ever started, so there is no
    // work log to show. A plain conversational turn whose provider failed
    // (a greeting, a question) carries no execution record; rendering
    // "Work log · Failed — no work completed" for it presented a chat
    // failure as a build failure (Larry's 2026-12-19 recording). This is
    // the same rule the ExecutionBlock documents: a message with no
    // execution evidence renders no execution lane at all. Runs with a
    // real record (including the reload-synthesized "unknown" record,
    // which only exists when a durable run record exists) keep their
    // labels below.
    if (!execution) return null;
    const attempted = execution.toolCalls.length;
    const change = execution.workspaceChange ?? null;

    if (change?.status === "changed") {
      const count = change.files?.length ?? 0;
      const detail = count === 1 ? change.files![0] : count > 1 ? `${count} files` : "changes";
      return {
        label: `Failed after changing ${detail} — review or roll back`,
        color: "#ef4444",
      };
    }

    // The verification label is only truthful when file verification is
    // actually what failed: either a workspace comparison was attempted
    // and came back "unknown", or the run attempted a mutation and no
    // evidence came back at all. A run that died before attempting any
    // file work (a failed model call on a first build, say) settled with
    // change === null too — blaming file verification for it sent the
    // user (and the operator) hunting a verification bug that never
    // happened (ACC-03 item 5). Those runs fall through to the plain
    // failure labels below.
    const attemptedMutation = execution?.toolCalls.some((call) => call.mutating) ?? false;
    if (change?.status === "unknown" || (change === null && attemptedMutation)) {
      return {
        label: "Failed — could not verify whether files changed",
        color: "#ef4444",
      };
    }
    // Count the steps that actually succeeded: this fallback never goes
    // through verdict evaluation, and hardcoding 0 erased successful
    // work — a run that read files fine and then failed elsewhere was
    // recorded as "0 of N steps complete" (Greptile PR #1109). The
    // transcript's own convention (workLogLabel) counts successes.
    const completed = (execution?.toolCalls ?? []).filter((call) => call.success).length;
    // ACC-05 item 1: when the run recorded WHY it failed, the label
    // carries that reason — a bare "no work completed" sent the user
    // (and the operator) hunting a cause the loop already knew
    // (Acceptance Run 1 on 8935b2a9). The evidence-specific labels
    // above (changed / could-not-verify) already name their cause and
    // are not suffixed.
    // ACC-06a item 3: with a reason present but NO tool-call evidence
    // on this record, the label must not assert "no work completed" —
    // the resumed-run record persists only the reason, and the reason
    // itself may state that work landed (Acceptance Run 1 on
    // 8cd7728c: the page WAS written while the label claimed no work
    // completed, contradicting its own suffix). "Failed — no work
    // completed" survives only when there is no reason and no
    // attempted step: a run that died before any tool call.
    const reason = execution?.failureReason?.trim();
    const base = attempted > 0
      ? `${completed} of ${attempted} steps complete — failed`
      : reason
        ? "Failed"
        : "Failed — no work completed";
    return {
      label: reason ? `${base} · ${reason}` : base,
      color: "#ef4444",
    };
  }

  // No evidence attached → no work was executed → no work log.
  if (!execution) return null;

  // Evidence of probing is not evidence of work. A record whose
  // every step is a failed non-mutating probe — the git-status check
  // on a www-hosted static workspace always fails (there is no
  // repository) — with no completed step, no deployment, and no file
  // change documents an internal check, not the user's work.
  // Rendering "0 of 1 steps complete — failed" for it under a chat
  // reply that succeeded (Larry's 2026-12-21 story turn) presents
  // that probe as failed work. No work in the record → no work log.
  // (An EMPTY record is deliberately not this case: a build that was
  // requested but never ran keeps its "no action taken" verdict.)
  const attemptedWork = execution.toolCalls.some(
    (call) => call.success || call.mutating,
  );
  if (
    execution.toolCalls.length > 0 &&
    !attemptedWork &&
    !execution.deployment &&
    execution.workspaceChange?.status !== "changed"
  ) {
    return null;
  }

  const verdict = evaluateCompletion(requirementForMode(execution.mode), {
    toolCalls: execution.toolCalls,
    deployment: execution.deployment ?? null,
    workspaceChange: execution.workspaceChange ?? null,
  });
  const label = workLogLabel(verdict);
  if (!label) return null;

  const color = verdict.state === "complete"
    ? "var(--litt-primary)"
    : verdict.state === "failed"
      ? "#ef4444"
      : "#e3b341";
  return { label, color };
}

const FREE_LANE_NAMES = ["Gemini", "Groq", "OpenRouter", "Mistral", "Cloudflare", "Ollama"] as const;
export function plainFailureLanes(reason: string | null | undefined): string {
  // A reason carrying an approved plain explanation renders it
  // verbatim (walk2 D2, 2026-12-19): the host-execution message is
  // guidance the user is meant to read, not a provider failure, and
  // flattening it into the snag line hid the one fact they needed.
  const safe = safeRefusalText(reason);
  if (safe) return safe;
  const tried = FREE_LANE_NAMES.filter((n) => new RegExp(`\\b${n}\\b`, "i").test(reason ?? ""));
  return tried.length
    ? `We hit a snag. Free lanes tried: ${tried.map((n) => `${n} free`).join(", ")} — limits or unusable replies. Change the model above or tap Retry. No paid lane was used.`
    : "We hit a snag, try again. Change the model above or tap Retry.";
}

/**
 * FR-079: the run's cost line for the closing summary, from the settled
 * billing figure on the execution evidence. The number is the ACTUAL
 * charge from settlement (formatted through the shared wallet formatter,
 * FR-054) — never an estimate. Absent evidence (no billing run, or an
 * unconfirmed settlement) renders NO line: a guessed figure would be
 * worse than none. A fully released run (failed/cancelled — FR-071's
 * zero-charge guarantee) carries 0 and reads as no charge.
 */
function runCostLabel(message: ChatMessage): string | null {
  const charged = message.execution?.billing?.creditsCharged;
  if (typeof charged !== "number" || !Number.isFinite(charged) || charged < 0) return null;
  if (charged === 0) return "No LiTTBits were charged for this run";
  const display = getWalletDisplay({ balance: charged });
  const figure = display.kind === "value" ? display.text : charged.toLocaleString();
  return `This run used ${figure} LiTTBits`;
}

/* ── Per-run execution details (raw low-level records) ─────────────── */

/**
 * Raw low-level records for a completed run's Details expander.
 *
 * `toolActivity` is the recorded stream of what the run did (tool calls,
 * build checks, checkpoints — including low-level reads). These are factual
 * records only: they sit behind the collapsed expander and never pretend to
 * be the run's result. The result is the evidence-derived verdict line.
 * A record with no recorded summary is labelled through customerToolLabel
 * (FR-078) — the raw tool ID is internal vocabulary and never renders.
 */
export function executionDetailsFor(message: ChatMessage): ExecutionDetailRecord[] {
  const activity = message.toolActivity ?? [];
  return activity.map((record, index) => ({
    id: `${message.id ?? "msg"}-activity-${index}`,
    summary: record.summary?.trim() ? record.summary : customerToolLabel(record.toolId),
    dotColor: toolActivityDotColor(record.success),
  }));
}

/* ── Live run progress shown inline in the streaming assistant bubble ── */

/**
 * Concise headline labels for the chat surface — no low-level noise.
 *
 * Activity truth (2026-12-01): the headline names the activity the
 * runtime is actually in (see activityPhaseForTool / mapPhase in the
 * execution store). "Building" appears ONLY for the editing phase —
 * real construction or modification. A question turn reads Thinking
 * → Searching → Reading sources → Answering, never Building.
 */
export function phaseHeadline(phase: ExecutionPhase): string {
  switch (phase) {
    case "planning": return "Thinking";
    case "researching": return "Searching";
    case "reading": return "Reading sources";
    case "answering": return "Answering";
    case "inspecting": return "Looking at the project";
    case "creating": return "Creating";
    case "editing": return "Building";
    case "browsing": return "Browsing";
    case "running": return "Running commands";
    case "testing": return "Testing";
    case "verifying": return "Verifying";
    case "deploying": return "Publishing";
    case "awaiting_approval": return "Waiting for your approval";
    case "awaiting_input": return "Waiting for your answer";
    case "done": return "Completed";
    case "failed": return "Failed";
    case "cancelled": return "Cancelled";
    default: return "Working";
  }
}

/**
 * Rotating progress suffixes, gated by phase (2026-12-18). The rotation
 * used to be lane-blind: every running turn cycled build-stage text —
 * "Checking photos and sections…" — even for a plain chat turn with no
 * build, no photos, and no sections (the Dec 15 incident documented in
 * simple-chat.ts). Build-stage labels may only rotate while the run is
 * in a build/execution phase against the project; every other phase
 * rotates neutral labels that claim nothing about building. "creating"
 * (media generation) rotates the neutral set on purpose: the build
 * labels name page construction, which a media run is not doing.
 */
export const BUILD_PROGRESS_SUFFIXES = [
  "Reading your project",
  "Planning the build",
  "Writing the page",
  "Checking photos and sections",
  "Verifying the preview",
] as const;

export const NEUTRAL_PROGRESS_SUFFIXES = [
  "Thinking",
  "Working on it",
  "Checking",
  "Answering",
] as const;

const BUILD_EXECUTION_PHASES: ReadonlySet<ExecutionPhase> = new Set([
  "inspecting",
  "editing",
  "running",
  "testing",
  "verifying",
  "deploying",
]);

export function progressSuffixFor(phase: ExecutionPhase, elapsedS: number): string {
  const suffixes = BUILD_EXECUTION_PHASES.has(phase)
    ? BUILD_PROGRESS_SUFFIXES
    : NEUTRAL_PROGRESS_SUFFIXES;
  return suffixes[Math.floor(elapsedS / 3) % suffixes.length];
}

/** Event types too low-level for the compact chat progress list. */
/**
 * The chat Thinking card that used to render here (StreamingProgress:
 * headline + step rows + details expander at the top of the streaming
 * bubble) is DELETED (C+, Larry 2026-12-19). It was one of three
 * status surfaces that contradicted each other; the ONE status now
 * lives in the composer's C+ status header, and technical execution
 * detail lives in Jobs. phaseHeadline / progressSuffixFor stay
 * exported — the Board chat panel and tests still use them.
 */

/* ── Quality verdict checklist — collapsed rendering ────────────────
   The agent loop appends the quality verdict as a ```quality-checklist
   fenced block (see formatQualityVerdictBlock in
   @/lib/litt-intelligence/quality-loop-flow). react-markdown strips raw
   <details> HTML, so the fence is the collapse vehicle: it renders here
   as a collapsed per-stage checklist instead of a code block. */
const QUALITY_CHECKLIST_LINE_RE = /^([✓✗○])\s+(.+?)\s+—\s+(\S.*)$/;

export interface QualityCheckItem {
  mark: "✓" | "✗" | "○";
  label: string;
  status: string;
}

/** Parse the ```quality-checklist body into per-stage check items. */
export function parseQualityChecklist(raw: string): QualityCheckItem[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const m = QUALITY_CHECKLIST_LINE_RE.exec(line);
      if (!m) return null;
      return {
        mark: m[1] as QualityCheckItem["mark"],
        label: m[2],
        status: m[3],
      };
    })
    .filter((item): item is QualityCheckItem => item !== null);
}

function qualityCheckMarkColor(mark: QualityCheckItem["mark"]): string {
  if (mark === "✓") return "var(--litt-primary)";
  if (mark === "✗") return "#f87171";
  return "var(--text-muted)";
}

function QualityChecklistBlock({ raw }: { raw: string }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const items = parseQualityChecklist(raw);
  if (items.length === 0) return null;
  const failed = items.filter((item) => item.mark === "✗").length;
  return (
    <div className="mt-1.5" data-testid="quality-checklist-block">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={listId}
        data-testid="quality-checklist-toggle"
        className="flex items-center gap-1.5 text-[10px] font-bold transition hover:opacity-80"
        style={{ color: "var(--text-muted)" }}
      >
        <span
          className="inline-block h-0 w-0 border-y-[3px] border-l-[5px] border-y-transparent transition-transform"
          style={{ borderLeftColor: "var(--text-muted)", transform: open ? "rotate(90deg)" : "none" }}
          aria-hidden
        />
        Quality checklist
        <span className="font-normal opacity-70">
          · {items.length} check{items.length === 1 ? "" : "s"}
          {failed > 0 ? `, ${failed} failed` : ""}
        </span>
      </button>
      {open && (
        <ul
          id={listId}
          data-testid="quality-checklist"
          className="mt-1.5 flex max-h-48 flex-col gap-1 overflow-y-auto"
        >
          {items.map((item, idx) => (
            <li
              key={`${item.label}-${idx}`}
              className="flex items-start gap-1.5 text-[10px] leading-4"
              style={{ color: "var(--text-secondary)" }}
            >
              <span
                className="shrink-0 font-bold"
                style={{ color: qualityCheckMarkColor(item.mark) }}
                aria-hidden
              >
                {item.mark}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-semibold" style={{ color: "var(--text-primary)" }}>{item.label}</span>
                {" — "}
                {item.status}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ── Inline SVG icons for hover actions (lucide-react is pinned to ^1.24) ── */
function IconReply({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="9 17 4 12 9 7" /><path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </svg>
  );
}
function IconPin({ size = 12, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="17" x2="12" y2="22" /><path d="M5 17h14l-1.5-3h-11z" /><path d="M8 14V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v9" />
    </svg>
  );
}
function IconBranch({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}
function IconCopy({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function IconCheck({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
function IconRefresh({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" /><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}
function IconSpeaker({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" />
    </svg>
  );
}

/** Hover actions toolbar — Reply, Pin, Read, Copy MD, Regenerate, Branch. Text Copy lives under the answer, once. */
function MessageHoverActions({
  message,
  isUser,
  isFailed,
  isLastAssistant,
  isCopied,
  copiedKind,
  onCopyText,
  onCopyMarkdown,
  onSpeak,
  onRegenerate,
  onReply,
  onPin,
  onBranch,
  isPinned,
}: {
  message: ChatMessage;
  isUser: boolean;
  isFailed: boolean;
  isLastAssistant: boolean;
  isCopied: boolean;
  copiedKind: "text" | "markdown" | null;
  onCopyText: () => void;
  onCopyMarkdown: () => void;
  onSpeak: () => void;
  /** Optional assistant message id lets Retry target the exact failed turn. */
  onRegenerate?: (assistantMessageId?: string) => void;
  onReply?: () => void;
  onPin?: () => void;
  onBranch?: () => void;
  isPinned: boolean;
}) {
  if (isUser) return null;
  // Failed turns can legitimately have no provider response text. Keep the
  // recovery action visible so Retry can re-send the parent user turn.
  if (!message.content?.trim() && !isFailed) return null;
  // No text Copy here: the always-visible "Copy" under every settled
  // answer is the ONE copy control (staging 2026-12-29 duplicate —
  // hover Copy + answer Copy for the same text). Markdown copy stays,
  // labeled for what it copies.
  void onCopyText;
  const actions: { icon: React.ReactNode; label: string; onClick: () => void; active?: boolean; testId?: string }[] = [
    { icon: <IconReply />, label: "Reply", onClick: () => onReply?.() },
    { icon: <IconPin filled={isPinned} />, label: isPinned ? "Unpin" : "Pin", onClick: () => onPin?.(), active: isPinned },
    { icon: <IconSpeaker />, label: "Read", onClick: onSpeak },
  ];
  actions.push({
    icon: isCopied && copiedKind === "markdown" ? <IconCheck /> : <IconCopy />,
    label: isCopied && copiedKind === "markdown" ? "Copied" : "Copy MD",
    onClick: onCopyMarkdown,
    active: isCopied && copiedKind === "markdown",
    testId: `hover-md-${message.id}`,
  });
  if (isLastAssistant && !isFailed && onRegenerate) {
    actions.push({ icon: <IconRefresh />, label: "Regenerate", onClick: () => onRegenerate() });
  }
  if (onBranch) {
    actions.push({ icon: <IconBranch />, label: "Branch", onClick: onBranch });
  }
  if (isFailed && onRegenerate) {
    // Retry re-runs THIS failed turn, not the last completed response.
    actions.push({ icon: <IconRefresh />, label: "Retry", onClick: () => onRegenerate(message.id) });
  }
  return (
    <div
      className="pointer-events-none absolute top-0 z-20 flex items-center gap-0.5 rounded-lg border p-0.5 opacity-0 shadow-xl transition-all duration-150 group-hover:opacity-100 group-hover:pointer-events-auto"
      style={{
        right: 0,
        transform: "translateY(-100%)",
        backgroundColor: "var(--studio-elevated, #1a1530)",
        borderColor: "var(--studio-border-strong, rgba(255,255,255,0.12))",
      }}
    >
      {actions.map((action, i) => (
        <button
          key={i}
          type="button"
          onClick={action.onClick}
          className="flex items-center gap-1 rounded-md px-2 py-1 text-[9px] font-bold transition hover:bg-white/10"
          style={{ color: action.active ? "#a3e635" : "var(--text-muted, rgba(255,255,255,0.5))" }}
          title={action.label}
          aria-label={action.label}
          data-testid={action.testId}
        >
          {action.icon}
          {/* aria-label above already names the button; the visible
              label is decorative for AT (else "Copy / Copy"). */}
          <span aria-hidden className="hidden sm:inline">{action.label}</span>
        </button>
      ))}
    </div>
  );
}

/** Small "Copied" confirmation that fades after 2 seconds. */
function CopiedBadge({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <span
      className="select-none rounded px-1.5 py-0.5 text-[8px] font-bold transition-opacity"
      style={{ color: "#a3e635", backgroundColor: "rgba(114,242,56,0.1)" }}
      aria-live="polite"
    >
      Copied
    </span>
  );
}

/** A code block with a copy button in the top-right corner. */
function CodeBlockWithCopy({ code, children }: { code: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(async () => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [code]);
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={handleCopy}
        className="absolute right-1.5 top-1.5 z-10 rounded border px-1.5 py-0.5 text-[8px] font-bold opacity-0 transition group-hover:opacity-100 focus:opacity-100"
        style={{
          borderColor: "var(--studio-border)",
          backgroundColor: "var(--studio-surface)",
          color: copied ? "var(--color-accent)" : "var(--text-muted)",
        }}
        aria-label={copied ? "Code copied" : "Copy code"}
        title={copied ? "Copied!" : "Copy code"}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre
        className="overflow-x-auto rounded-lg border p-2 text-[11px]"
        style={{ backgroundColor: "var(--studio-bg)", borderColor: "var(--studio-border)" }}
      >
        {children}
      </pre>
    </div>
  );
}

/**
 * Render order for the transcript: chronological by createdAt, stable
 * for ties. The store's array order is insertion order, and persisted
 * replacement swaps a message's id/createdAt IN PLACE (see
 * useCanonicalConversation's updateMessage calls) without repositioning
 * it — so array order can invert causality, e.g. a run's failure card
 * rendering before an earlier progress message from the same run.
 * Messages without a usable timestamp keep their relative position.
 */
export function orderMessagesChronologically(
  messages: ChatMessage[],
): ChatMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const ta = a.message.createdAt ?? NaN;
      const tb = b.message.createdAt ?? NaN;
      const va = Number.isNaN(ta) ? null : ta;
      const vb = Number.isNaN(tb) ? null : tb;
      if (va === null || vb === null || va === vb) return a.index - b.index;
      return va - vb;
    })
    .map(({ message }) => message);
}

export default function StudioTranscript({
  messages: rawMessages,
  busy,
  activeAgentId,
  onRouteToolAction,
  onRegenerateAction,
  completion,
  onDismissCompletion,
  onUndoCompletion,
  onContinueCompletion,
  onOpenPreview,
  onPublishCompletion,
  ptyUsable = false,
  conversationId = null,
}: {
  messages: ChatMessage[];
  busy: boolean;
  activeAgentId: AgentId;
  onRouteToolAction?: (tool: StudioTool, command?: string) => void;
  onRegenerateAction?: (assistantMessageId?: string) => void;
  completion?: {
    changes: MutationSummary;
    previewUpdated: boolean;
    repaired: boolean;
    /** Project/site name for the ready moment (FR-077). Absent when
     *  the caller has no name to show — the card then omits the line
     *  rather than inventing one. */
    siteName?: string | null;
    /** FR-077: the build landed with a ready preview and the run then
     *  paused at the publish (project.deploy) approval gate. The ready
     *  moment still renders — before the pinned approval card — but
     *  offers no second Publish action: the approval below IS the
     *  publish step. */
    awaitingPublishApproval?: boolean;
  } | null;
  onDismissCompletion?: () => void;
  onUndoCompletion?: () => void;
  onContinueCompletion?: () => void;
  /** Completion card "Open Preview" (Kimi wiring item 3): summons the
   *  board's Preview panel. Absent outside the board shell — the card
   *  then renders without the button rather than a dead control. */
  onOpenPreview?: () => void;
  /** Ready moment "Publish" (FR-077): offers publishing as the next
   *  step through the existing deploy-request path — the deploy still
   *  pauses at the ApprovalCard gate, so this never publishes by
   *  itself. Absent when the caller has no publish path — the card
   *  then renders without the button rather than a dead control. */
  onPublishCompletion?: () => void;
  /**
   * True when the interactive PTY is usable right now. Sourced from the
   * canonical runtime truth (useProjectRuntime's terminal.usable) by the
   * parent — this component never reads useTerminalStore directly.
   */
  ptyUsable?: boolean;
  /**
   * The conversation on screen — keys the scroll-position restore
   * (layout order §2): where you left a conversation is where you
   * land when you come back to it. Absent (tests/previews) disables
   * restore; the transcript then behaves exactly as before.
   */
  conversationId?: string | null;
}) {
  const messages = useMemo(
    () => orderMessagesChronologically(rawMessages),
    [rawMessages],
  );
  const { speakText } = useVoiceSession();
  // Active project for chat image resolution (optional: the transcript
  // can render outside the Studio provider in tests/previews).
  const chatProjectId = useStudioContextOptional()?.projectId ?? null;
  // ptyUsable comes from the canonical runtime truth via props (the parent
  // passes runtime.terminal.usable). The "Run in terminal" button genuinely
  // needs the PTY drawer — this is NOT the conflated executionAvailable.
  const agentMeta = AGENT_META[activeAgentId];
  const agentColor = agentMeta.color;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<"text" | "markdown" | null>(null);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  // Tap-revealed timestamp (Kimi wiring item 3): hover reveals via the
  // group class; touch has no hover, so a tap pins one message's time.
  const [revealedTimestampId, setRevealedTimestampId] = useState<string | null>(null);
  // Long assistant messages collapse behind "Show more" across the whole
  // mobile tier (max-lg: clamp + lg:hidden button, <1024px matches
  // useViewportTier) — desktop rendering is unchanged.
  const [expandedLongIds, setExpandedLongIds] = useState<Set<string>>(new Set());

  // ── Scroll-pin (Kimi wiring item 3) ────────────────────────────────
  // Auto-scroll follows the stream ONLY while the user is at (or near)
  // the bottom. Scrolling up to read unpins; new arrivals then raise
  // the "New messages" pill instead of yanking the view down.
  const scrollPinnedRef = useRef(true);
  const [hasUnseenMessages, setHasUnseenMessages] = useState(false);
  const messageCountRef = useRef(messages.length);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    scrollPinnedRef.current = true;
    setHasUnseenMessages(false);
  }, []);

  useEffect(() => {
    const grew = messages.length !== messageCountRef.current;
    messageCountRef.current = messages.length;
    if (scrollPinnedRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else if (grew) {
      setHasUnseenMessages(true);
    }
  }, [messages, busy]);

  // Container resize (voice orb expanding, divider drags reflowing
  // the chat column) changes the viewport/content height without
  // new messages: pinned readers stay pinned to the tail. Observe
  // the inner content too — a divider drag can reflow content
  // taller while the container box is capped (max-width) and never
  // resizes itself, so container-only observation misses the tail.
  // Re-pin again next frame: the chat column width transitions, so
  // the final reflow can land after the last observer callback.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const pin = () => {
      if (!scrollPinnedRef.current) return;
      el.scrollTop = el.scrollHeight;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (scrollPinnedRef.current) el.scrollTop = el.scrollHeight;
      });
    };
    const ro = new ResizeObserver(pin);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance <= 80;
    scrollPinnedRef.current = pinned;
    if (pinned) setHasUnseenMessages(false);
    saveScrollPositionRef.current();
  }, []);

  // ── Conversation position restore (layout order §2, Larry
  // 2026-12-18; built 2026-12-19): leaving a conversation saves
  // where you were reading; coming back lands you there — never a
  // welcome screen, never a restart at the top. Saved per
  // conversation in sessionStorage (this tab's session only). If
  // you left pinned to the bottom, restore resolves to pinned and
  // the normal follow-the-tail behavior takes over.
  const conversationIdRef = useRef<string | null>(conversationId);
  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);
  const lastSavedScrollRef = useRef<{ id: string; top: number; at: number } | null>(null);
  // The saver reads only refs, so one stable closure serves every
  // render; handleTranscriptScroll (defined above) calls it via the
  // ref on every scroll.
  const saveScrollPositionRef = useRef<() => void>(() => {
    const el = scrollRef.current;
    const id = conversationIdRef.current;
    if (!el || !id) return;
    const now = Date.now();
    const last = lastSavedScrollRef.current;
    if (
      last &&
      last.id === id &&
      Math.abs(last.top - el.scrollTop) < 24 &&
      now - last.at < 1000
    ) {
      return;
    }
    lastSavedScrollRef.current = { id, top: el.scrollTop, at: now };
    try {
      window.sessionStorage.setItem(
        `litt:transcript-scroll:${id}`,
        JSON.stringify({ top: el.scrollTop, height: el.scrollHeight }),
      );
    } catch {
      // Storage unavailable — restore simply doesn't happen.
    }
  });

  const restoredConversationRef = useRef<string | null>(null);
  useEffect(() => {
    if (!conversationId || messages.length === 0) return;
    if (restoredConversationRef.current === conversationId) return;
    restoredConversationRef.current = conversationId;
    let saved: { top: number; height: number } | null = null;
    try {
      const raw = window.sessionStorage.getItem(
        `litt:transcript-scroll:${conversationId}`,
      );
      if (raw) saved = JSON.parse(raw) as { top: number; height: number };
    } catch {
      saved = null;
    }
    if (!saved) return;
    const target = saved;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      // Scale for height drift since the save (images settling,
      // late content) when the drift is modest; clamp wild ratios.
      const ratio = target.height > 0 ? el.scrollHeight / target.height : 1;
      const scale = ratio > 0.5 && ratio < 2 ? ratio : 1;
      el.scrollTop = Math.min(
        el.scrollHeight,
        Math.max(0, target.top * scale),
      );
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      scrollPinnedRef.current = distance <= 80;
      if (scrollPinnedRef.current) setHasUnseenMessages(false);
    });
  }, [conversationId, messages.length]);

  // ── Typewriter (Kimi wiring item 3) ────────────────────────────────
  // Smooths the REAL stream's chunk arrivals for the latest streaming
  // assistant message: the rendered prefix chases the message's actual
  // content at ~16ms ticks with a catch-up step, so chunks read as a
  // flow instead of jumps. Only the latest streaming message types;
  // every other message renders its full text. When the stream ends,
  // the id is retired into typedMessageIds and never types again.
  const streamingMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (candidate.role !== "user" && candidate.status === "streaming") return candidate;
    }
    return null;
  }, [messages]);
  const streamingId = streamingMessage?.id ?? null;
  const streamingContent = streamingMessage?.content ?? "";
  const [typedLength, setTypedLength] = useState(0);

  useEffect(() => {
    if (!streamingId || !streamingMessage) return;
    if (typedMessageIds.has(streamingId) || prefersReducedMotion()) {
      typedMessageIds.add(streamingId);
      setTypedLength(streamingContent.length);
      return;
    }
    setTypedLength(typedProgressById.get(streamingId) ?? 0);
    const timer = window.setInterval(() => {
      setTypedLength((current) => {
        const full = streamingContent.length;
        if (current >= full) return current;
        const next = Math.min(full, current + Math.max(3, Math.ceil((full - current) / 5)));
        typedProgressById.set(streamingId, next);
        if (next >= full) typedMessageIds.add(streamingId);
        return next;
      });
    }, 16);
    return () => window.clearInterval(timer);
    // streamingContent is a dep so the chase target tracks new chunks.
  }, [streamingId, streamingContent, streamingMessage]);

  // A message that stops streaming is done typing forever.
  useEffect(() => {
    for (const message of messages) {
      if (message.id && message.status !== "streaming" && typedProgressById.has(message.id)) {
        typedMessageIds.add(message.id);
        typedProgressById.delete(message.id);
      }
    }
  }, [messages]);

  const handleCopyText = useCallback(async (message: ChatMessage) => {
    const ok = await copyToClipboard(markdownToPlainText(message.content));
    if (ok) {
      setCopiedId(message.id ?? null);
      setCopiedKind("text");
      setTimeout(() => { setCopiedId(null); setCopiedKind(null); }, 2000);
    }
  }, []);

  const handleCopyMarkdown = useCallback(async (message: ChatMessage) => {
    const ok = await copyToClipboard(message.content);
    if (ok) {
      setCopiedId(message.id ?? null);
      setCopiedKind("markdown");
      setTimeout(() => { setCopiedId(null); setCopiedKind(null); }, 2000);
    }
  }, []);

  const handlePin = useCallback((message: ChatMessage) => {
    const id = message.id ?? "";
    if (!id) return;
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleReply = useCallback((message: ChatMessage) => {
    setReplyTarget(message);
    // Dispatch event so the composer can quote this message
    window.dispatchEvent(new CustomEvent("studio:reply-to", { detail: { id: message.id, content: message.content } }));
    // Focus the composer
    const composer = document.querySelector<HTMLTextAreaElement>("[data-testid='studio-command-composer'] textarea");
    if (composer) {
      composer.focus();
      const quote = message.content.slice(0, 200).trim();
      const current = composer.value;
      if (!current.startsWith(">")) {
        composer.value = `> ${quote.replace(/\n/g, "\n> ")}\n\n`;
        composer.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  }, []);

  const handleBranch = useCallback((message: ChatMessage) => {
    window.dispatchEvent(new CustomEvent("studio:branch-from", { detail: { id: message.id, content: message.content } }));
  }, []);

  const completedMutationCount = completion
    ? completion.changes.added + completion.changes.modified + completion.changes.deleted + completion.changes.renamed
    : 0;

  // Conversational lifecycle repair (2026-11-29), defense in depth: the
  // completion card presents landed work only. Even if a caller sets a
  // completion with no landed changes, no preview update, and no repair,
  // the card must not render — a "Done · No files changed" card on a
  // plain chat turn is the approval-fatigue defect this repair removes.
  // Execution state is the authority, here as at the composer.
  const completionIsChangeBearing = Boolean(
    completion && (completedMutationCount > 0 || completion.previewUpdated || completion.repaired),
  );
  // Continue is a recovery action: it belongs to runs whose real terminal
  // state is failed, paused at an approval gate, or still in flight —
  // never to a cleanly completed turn.
  const lastAssistantStatus = [...messages].reverse().find((m) => m.role === "assistant")?.status;
  const runNeedsContinue =
    lastAssistantStatus === "failed" ||
    lastAssistantStatus === "awaiting_approval" ||
    lastAssistantStatus === "streaming";
  // FR-077 — the "Your site is ready" moment (docs/product/
  // QUICK_BUILD.md Screen 6, never built until now). It is earned
  // ONLY by a run whose build settled with a preview available:
  // the composer sets `completion` exclusively for settled sends
  // (failed and cancelled sends return accepted:false and never set
  // it), and this transcript-side guard reuses the run's own settled
  // status — a failed or still-streaming last turn suppresses the
  // ready state even if a stale completion object is passed. A
  // judge-failed (applied-but-unverified) run settles as failed, so
  // it can never reach this state; its honest wording is FR-072's
  // surface, not this one. The one pause that does NOT suppress it
  // is the publish gate itself: when the composer flags
  // awaitingPublishApproval, the build has landed and only the
  // deploy awaits approval — the ready moment renders first and the
  // pinned approval card below it is the publish step.
  const siteReady =
    Boolean(completion?.previewUpdated) &&
    (!runNeedsContinue || completion?.awaitingPublishApproval === true);
  // Continue is a recovery action; on the ready moment the next step
  // is Publish (or its pending approval), never Continue.
  const showContinue = runNeedsContinue && !siteReady;

  return (
    <div
      ref={scrollRef}
      onScroll={handleTranscriptScroll}
      data-testid="studio-transcript"
      className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4"
      style={{ color: "var(--text-main)" }}
    >
      <div className="mx-auto flex w-full min-w-0 flex-col gap-5 pb-4" style={{ maxWidth: "var(--studio-composer-max-w)" }}>
        {messages.map((message, index) => {
          const isUser = message.role === "user";
          const isStreaming = message.status === "streaming";
          const hasContent = Boolean(message.content?.trim());
          const isFailed = !isUser && message.status === "failed";
          // Stale failures are clutter, not current state (Larry,
          // 2026-12-16 screenshot: Dec 15 + Dec 16 02:32 snags still
          // filling the chat after later replies). Only the latest
          // failed turn stays actionable; an earlier failure, or one
          // superseded by a later assistant reply, renders nothing.
          // The user turn and the saved record are untouched.
          if (isFailed) {
            const later = messages.slice(index + 1);
            const superseded = later.some(
              (m) => m.role === "assistant" && m.status !== "failed",
            );
            const newerFailure = later.some(
              (m) => m.role === "assistant" && m.status === "failed",
            );
            if (superseded || newerFailure) return null;
          }
          // One failure, one surface (2026-12-20): a failed CONVERSATIONAL
          // turn — a greeting or plain question, or a fast-lane answer —
          // is not a run failure. The composer carries its single error
          // and Retry; the transcript renders no snag bubble for it, the
          // same "renders nothing" treatment as a superseded failure
          // above, and deriveWorkLog shows no work log (a conversational
          // turn has no execution record). The saved record is untouched.
          // turnKind is client-side only, so after a reload the row
          // renders as history again — still without a work log.
          if (
            isFailed &&
            (message.turnKind === "conversation" || message.turnKind === "tool_answer")
          ) {
            return null;
          }
          if (!isUser && !hasContent && !isStreaming && !isFailed) {
            return null;
          }
          const isLastAssistant = !isUser && index === messages.length - 1 && !busy;
          const showThinkingPlaceholder = !isUser && isStreaming && !hasContent;
          // C+ (Larry, 2026-12-19): a streaming turn with no content
          // yet renders NO bubble — the "LiTT is working…" placeholder
          // card is deleted with the other duplicate status surfaces.
          // The composer's status header carries Thinking/Building;
          // the bubble appears when real content does.
          if (showThinkingPlaceholder) return null;
          const command = !isUser ? parseJarvisActions(message.content).find((a) => a.command)?.command : undefined;
          const key = message.id || `msg_${index}`;
          // Typewriter display text (Kimi wiring item 3): only the
          // latest streaming message renders its typed prefix; every
          // other message — and every action taken on this one — uses
          // the full real content.
          const isTypingTarget =
            !isUser &&
            isStreaming &&
            message.id != null &&
            message.id === streamingId &&
            !typedMessageIds.has(message.id);
          // Collapsible only for settled assistant messages — never while
          // streaming or mid-typewriter, so live output is never clipped.
          // ACC-05 item 5a: a FAILED message is never collapsible. Its
          // displayed text is already the short failure summary, but
          // the clip was judged on the RAW content length — a failed
          // run that streamed a long narration before dying got a
          // 320px-clipped bubble whose fade edge sat exactly where the
          // persistent Retry and the work-log bar begin, partly
          // covering the Retry (Acceptance Run 1 on 8935b2a9; the
          // owner's rule is that controls stay fully in view at any
          // scale).
          const isCollapsible =
            !isUser &&
            !isStreaming &&
            !isTypingTarget &&
            !isFailed &&
            (message.content ?? "").length > 600;
          const longExpanded = expandedLongIds.has(key);
          const displayContent = isTypingTarget
            ? (message.content ?? "").slice(0, typedLength)
            : message.content;
          const isCopied = copiedId === message.id;
          const isPinned = pinnedIds.has(message.id ?? "");
          const workLog = deriveWorkLog(message, isFailed);
          return (
            <div
              key={key}
              className={`group flex gap-3 studio-anim-in ${isUser ? "flex-row-reverse" : "flex-row"} ${isPinned ? "relative" : ""}`}
              data-testid={isUser ? "user-message" : "assistant-message"}
            >
              {/* Assistant rows carry NO avatar/logo image (Larry,
                  2026-11-20): the old LiTT robot logo hanging over the
                  left edge of the message row is removed entirely — the
                  "LITT" text label below is the only identifier. The
                  user's own avatar on their messages stays. */}
              {isUser ? <UserMessageAvatar size={30} /> : null}
              <div
                className={`flex max-w-[88%] min-w-0 flex-col sm:max-w-[78%] ${isUser ? "items-end" : "items-start"}`}
              >
                <div
                  className={`mb-1 flex items-center gap-2 px-1 text-[9px] font-black uppercase tracking-[.14em] ${isUser ? "flex-row-reverse" : ""}`}
                  style={{ color: isUser ? "var(--color-accent)" : agentColor }}
                >
                  <span>{isUser ? "You" : agentMeta.displayName}</span>
                  {!isUser && (
                    <span
                      className="rounded-full border px-1.5 py-0.5 text-[7px]"
                      style={{ borderColor: `${agentColor}20`, backgroundColor: `${agentColor}08`, color: `${agentColor}99` }}
                    >
                      AI
                    </span>
                  )}
                </div>
                {!isUser && command && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
                    <button
                      type="button"
                      onClick={() => onRouteToolAction?.("terminal", command)}
                      disabled={!ptyUsable}
                      className="rounded-lg border px-2.5 py-1.5 text-[9px] font-bold transition disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ borderColor: "color-mix(in srgb, var(--color-accent) 30%, transparent)", backgroundColor: "color-mix(in srgb, var(--color-accent) 7%, transparent)", color: "var(--color-accent)" }}
                      aria-label={`Run ${command} in terminal`}
                      title={`Run ${command} in terminal`}
                    >
                      Run in terminal
                    </button>
                    {!ptyUsable && <span className="text-[8px]" style={{ color: "#e3b341" }}>Terminal not connected</span>}
                  </div>
                )}
                <div
                  className={`relative min-w-0 max-w-full rounded-3xl border px-5 py-3.5 text-[16px] leading-7 ${isCollapsible && !longExpanded ? "max-lg:max-h-80 max-lg:overflow-hidden" : ""}`}
                  style={{
                    overflowWrap: "anywhere",
                    wordBreak: "break-word",
                    // Chat beauty (2026-11-11): bubbles wear the Studio
                    // shell's Signature tokens (white worked into green)
                    // like every other shell surface. They used to be
                    // hard-coded dark-purple glass (rgba(20,15,31,*))
                    // with prose-invert markdown, whatever theme was
                    // applied.
                    borderColor: isFailed
                      ? "rgba(239,68,68,0.3)"
                      : isUser
                        ? "color-mix(in srgb, var(--color-accent) 35%, transparent)"
                        : "var(--studio-border)",
                    ...(isFailed
                      ? {
                          background:
                            "linear-gradient(135deg, rgba(239,68,68,0.08), rgba(239,68,68,0.02))",
                        }
                      : {
                          backgroundColor: isUser
                            ? "color-mix(in srgb, var(--color-accent) 14%, var(--studio-card))"
                            : "var(--studio-card)",
                        }),
                    color: "var(--text-main)",
                    boxShadow: isFailed
                      ? "0 4px 16px rgba(239,68,68,0.1)"
                      : "0 4px 16px rgba(14,60,26,0.10), 0 0 12px rgba(23,122,54,0.05)",
                  }}
                  aria-busy={showThinkingPlaceholder}
                >
                  {isUser ? (
                    <span className="select-text">{message.content}</span>
                  ) : isFailed ? (
                    // Plain lanes, never raw error text/codes: name the
                    // free lanes that were tried (whitelisted from the
                    // recorded reason) so a failure is actionable —
                    // change model above, or Retry (Larry 2026-12-15).
                    <p className="text-[16px] leading-7" style={{ color: "var(--text-main)" }}>
                      {plainFailureLanes(message.execution?.failureReason)}
                    </p>
                  ) : (
                    <div className="prose prose-base max-w-none text-[16px] leading-7 select-text prose-p:my-1 prose-pre:my-1">
                      <ReactMarkdown
                        components={{
                          img: ({ src, alt }) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            // No lazy: unsized lazy images inside the scroll
                            // container stay 0×0, never intersect, and never
                            // fetch — chat images must render directly.
                            // The src is resolved through the same display-URL
                            // pass the Media grid uses (display-url.ts):
                            // message content carries the raw stored value
                            // (site-relative workspace path / dead r2.dev
                            // base), which cannot load from the Studio
                            // origin — the same image rendered in Media but
                            // failed to decode here (staging 2026-12-05).
                            <img src={typeof src === "string" && src ? resolveChatImageSrc(chatProjectId, src) : src} alt={alt} className="h-auto max-w-full rounded-lg object-contain" decoding="async" />
                          ),
                          pre: ({ children }) => {
                            // Extract raw text from the code element for copying
                            let raw = "";
                            let language = "";
                            if (typeof children === "string") {
                              raw = children;
                            } else if (children && typeof children === "object" && "props" in children) {
                              const childProps = (children as React.ReactElement).props as { children?: React.ReactNode; className?: string };
                              language = childProps.className ?? "";
                              raw = typeof childProps.children === "string" ? childProps.children : "";
                            }
                            // Quality verdict checklist: render collapsed, not as code.
                            if (/\blanguage-quality-checklist\b/.test(language)) {
                              return <QualityChecklistBlock raw={raw} />;
                            }
                            return <CodeBlockWithCopy code={raw}>{children}</CodeBlockWithCopy>;
                          },
                        }}
                      >
                        {displayContent}
                      </ReactMarkdown>
                      {isStreaming && hasContent && (
                        <span
                          className="studio-anim-blink ml-0.5 inline-block align-middle"
                          style={{ width: "2px", height: "14px", background: "var(--litt-primary)" }}
                          aria-hidden
                        />
                      )}
                    </div>
                  )}
                  {isCollapsible && !longExpanded && (
                    <div
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-12 rounded-b-2xl lg:hidden"
                      style={{
                        background:
                          "linear-gradient(to bottom, transparent, var(--studio-card))",
                      }}
                      aria-hidden
                    />
                  )}
                </div>
                {isCollapsible && (
                  <button
                    type="button"
                    onClick={() => {
                      // Expanding is reading, not following the tail:
                      // unpin so the resize observer does not jump
                      // past the newly revealed text to the bottom.
                      if (!longExpanded) scrollPinnedRef.current = false;
                      setExpandedLongIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      });
                    }}
                    className="inline-flex min-h-11 items-center px-1 text-[11px] font-bold transition hover:opacity-80 lg:hidden"
                    style={{ color: "var(--litt-primary)" }}
                    aria-expanded={longExpanded}
                  >
                    {longExpanded ? "Show less" : "Show more"}
                  </button>
                )}
                {/* Failed turns get a persistent, always-visible Retry —
                    the hover toolbar is unreachable on touch devices. */}
                {isFailed && onRegenerateAction && (
                  <button
                    type="button"
                    onClick={() => onRegenerateAction(message.id)}
                    className="mt-2 inline-flex min-h-11 shrink-0 items-center gap-1.5 self-start rounded-lg border px-4 text-[12px] font-bold transition hover:opacity-80"
                    style={{
                      borderColor: "color-mix(in srgb, var(--litt-primary) 45%, transparent)",
                      backgroundColor: "color-mix(in srgb, var(--litt-primary) 10%, transparent)",
                      color: "var(--litt-primary)",
                    }}
                    data-testid={`retry-${message.id}`}
                  >
                    <IconRefresh /> Retry
                  </button>
                )}
                {/* Copy button on every settled answer (Larry,
                    2026-12-18): always visible, not hover-only — the
                    hover toolbar's Copy is unreachable on touch. Same
                    copy path (plain text from the stored markdown). */}
                {!isUser && !isStreaming && hasContent && !isFailed && (
                  <button
                    type="button"
                    onClick={() => void handleCopyText(message)}
                    className="mt-1.5 inline-flex min-h-8 shrink-0 items-center gap-1.5 self-start rounded-lg px-2 py-1 text-[11px] font-bold transition hover:opacity-80"
                    style={{
                      color: copiedId === message.id && copiedKind === "text" ? "#a3e635" : "var(--text-muted)",
                    }}
                    data-testid={`copy-answer-${message.id}`}
                    aria-label="Copy answer"
                  >
                    {copiedId === message.id && copiedKind === "text" ? <IconCheck /> : <IconCopy />}
                    {copiedId === message.id && copiedKind === "text" ? "Copied" : "Copy"}
                  </button>
                )}
                {message.actions && message.actions.length > 0 && (
                  <ActionChips
                    actions={message.actions}
                    onExecute={(action) => {
                      window.dispatchEvent(new CustomEvent("canvas:execute-action", { detail: action }));
                    }}
                  />
                )}
                {/*
                  Sources channel (Round 2 diagnosis, defect 2): the web
                  sources behind a searched answer, as a compact linked
                  list under the answer. Server-populated on every lane
                  that searched and persisted on the message, so the
                  list is identical live and after a reload. Rendered
                  only for a settled assistant answer — never mid-stream
                  and never for user messages.
                */}
                {!isUser && !isStreaming && hasContent && message.sources && message.sources.length > 0 && (
                  <div className="mt-2 px-1" data-testid="message-sources">
                    {/* Answer picture (Larry, 2026-12-11): the first
                        source carrying a topic-true image renders it
                        inside the answer, credited, tap to enlarge.
                        https only; a broken image hides itself and
                        the text answer stands. */}
                    {(() => {
                      const pictured = message.sources.find(
                        (source) =>
                          source.imageUrl &&
                          source.imageUrl.startsWith("https://"),
                      );
                      if (!pictured?.imageUrl) return null;
                      return (
                        <figure
                          className="mb-2 max-w-full"
                          data-testid="message-source-picture"
                        >
                          <a
                            href={pictured.imageUrl}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={`View full-size picture: ${pictured.imageAlt ?? pictured.title}`}
                            className="block w-fit max-w-full"
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element -- external search-result picture, unknown dimensions */}
                            <img
                              src={pictured.imageUrl}
                              alt={pictured.imageAlt ?? pictured.title}
                              loading="lazy"
                              onError={(e) => {
                                const fig = e.currentTarget.closest("figure");
                                if (fig) fig.style.display = "none";
                              }}
                              className="max-h-64 w-auto max-w-full rounded-xl border object-cover"
                              style={{
                                borderColor: "var(--studio-border-strong)",
                              }}
                            />
                          </a>
                          <figcaption
                            className="mt-1 text-[11px] leading-snug"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {pictured.imageAlt ?? pictured.title}
                            {" — "}
                            <a
                              href={pictured.url}
                              target="_blank"
                              rel="noreferrer"
                              className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
                            >
                              {pictured.imageCredit ?? pictured.title}
                            </a>
                            {" · tap picture to enlarge"}
                          </figcaption>
                        </figure>
                      );
                    })()}
                    <div
                      className="text-[10px] font-bold uppercase tracking-wider"
                      style={{ color: "var(--litt-primary)" }}
                    >
                      Sources
                    </div>
                    <ul className="mt-1 space-y-0.5">
                      {message.sources.map((source) => (
                        <li key={source.url} className="text-[12px] leading-snug">
                          <a
                            href={source.url}
                            target="_blank"
                            rel="noreferrer"
                            className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
                          >
                            {source.title}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {/*
                  Execution lane — visually distinct from the conversation
                  bubble above. The verdict line is derived ONLY from execution
                  evidence (see deriveWorkLog); the raw low-level events sit
                  collapsed behind the Details expander and never claim to be
                  the run's result. A message with no execution evidence
                  renders no execution lane at all: a conversational reply is
                  not completed work, and `actions` are proposals the user can
                  click, not work that happened.
                */}
                {!isUser && !isStreaming && hasContent && workLog && (
                  <ExecutionBlock
                    verdict={workLog}
                    details={executionDetailsFor(message)}
                    costLabel={runCostLabel(message)}
                    // FR-076: a failed run's work log is a finished
                    // record — date it (the message's own timestamp)
                    // so a reloaded transcript frames it as history,
                    // not as a live failure about the present.
                    settledAt={isFailed ? (message.createdAt ?? null) : null}
                  />
                )}
                {/* Pinned indicator badge */}
                {isPinned && (
                  <div
                    className="flex items-center gap-1 px-1 text-[8px] font-bold uppercase tracking-wider"
                    style={{ color: "#e3b341" }}
                  >
                    <IconPin size={8} filled /> Pinned
                  </div>
                )}
                {/* Reply quote indicator */}
                {replyTarget?.id === message.id && (
                  <div
                    className="px-1 text-[8px] font-bold uppercase tracking-wider"
                    style={{ color: agentColor }}
                  >
                    ↩ Replying to this message
                  </div>
                )}
                {/* Hover actions toolbar — replaces always-visible buttons */}
                <div className="relative">
                  <MessageHoverActions
                    message={message}
                    isUser={isUser}
                    isFailed={isFailed}
                    isLastAssistant={isLastAssistant}
                    isCopied={isCopied}
                    copiedKind={copiedKind}
                    onCopyText={() => void handleCopyText(message)}
                    onCopyMarkdown={() => void handleCopyMarkdown(message)}
                    onSpeak={() => speakText(message.content, { userInitiated: true })}
                    onRegenerate={onRegenerateAction}
                    onReply={() => handleReply(message)}
                    onPin={() => handlePin(message)}
                    onBranch={() => handleBranch(message)}
                    isPinned={isPinned}
                  />
                  {/* Timestamp (Kimi wiring item 3): revealed on hover,
                      or pinned open by a tap for touch. */}
                  <div className="mt-0.5 flex items-center gap-1.5 px-1">
                    <span
                      className={`cursor-pointer text-[9px] transition-opacity duration-150 ${revealedTimestampId === key ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
                      style={{ color: "var(--text-muted)" }}
                      onClick={() => setRevealedTimestampId(revealedTimestampId === key ? null : key)}
                      title="Message time"
                    >
                      {message.createdAt ? new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}
                    </span>
                    {isCopied && <CopiedBadge show={isCopied} />}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
        {busy && !messages.some((m) => m.status === "streaming") && (
          <div className="flex gap-3">
            {/* No avatar/logo on the typing row either — same removal
                as the settled message rows (Larry, 2026-11-20). */}
            <div className="flex items-center gap-1.5 rounded-2xl border px-4 py-3" style={{ borderColor: `${agentColor}26` }}>
              {[0, 1, 2].map((i) => (
                <span
                  key={i}
                  className="h-1.5 w-1.5 animate-pulse rounded-full"
                  style={{ backgroundColor: agentColor, animationDelay: `${i * 150}ms` }}
                />
              ))}
            </div>
          </div>
        )}
        {completion && completionIsChangeBearing && !busy && (
          <div
            className="mx-auto w-full max-w-[88%] rounded-xl border px-3 py-2.5"
            style={{ borderColor: "rgba(114,242,56,0.22)", backgroundColor: "rgba(114,242,56,0.05)" }}
            data-testid="studio-completion"
            data-site-ready={siteReady ? "true" : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="flex items-center gap-2 text-[11px] font-bold" style={{ color: "var(--litt-primary)" }}>
              <IconCheck size={13} />
              {siteReady ? "Your site is ready" : "Done"}
              {completion.repaired && <span className="font-normal" style={{ color: "#e3b341" }}>· recovered automatically</span>}
            </div>
            {siteReady && completion.siteName && (
              <div className="mt-0.5 text-[11px] font-semibold" style={{ color: "var(--text-main)" }}>
                {completion.siteName}
              </div>
            )}
            <div className="mt-1 text-[10px]" style={{ color: "var(--text-secondary)" }}>
              {completedMutationCount > 0 ? `${completedMutationCount} file${completedMutationCount === 1 ? "" : "s"} changed` : "No files changed"}
              {completion.previewUpdated ? " · Preview updated" : " · Ready for the next request"}
            </div>
            {completedMutationCount > 0 && (
              <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[9px]" style={{ color: "var(--text-muted)" }}>
                {completion.changes.added > 0 && <span>{completion.changes.added} created</span>}
                {completion.changes.modified > 0 && <span>{completion.changes.modified} modified</span>}
                {completion.changes.deleted > 0 && <span>{completion.changes.deleted} deleted</span>}
                {completion.changes.renamed > 0 && <span>{completion.changes.renamed} renamed</span>}
              </div>
            )}
            <div className="mt-2 flex items-center gap-2">
              <button type="button" onClick={onDismissCompletion} className="rounded-md px-2 py-1 text-[10px] font-bold hover:bg-white/8" style={{ color: "var(--text-secondary)" }}>Keep</button>
              {onUndoCompletion && completedMutationCount > 0 && (
                <button type="button" onClick={onUndoCompletion} className="rounded-md px-2 py-1 text-[10px] font-bold hover:bg-white/8" style={{ color: "#fca5a5" }}>Undo</button>
              )}
              {/* Open Preview (Kimi wiring item 3): the completion
                  card's artifact action — summons the board's Preview
                  panel. Only when the run actually updated the preview
                  and a summon handler exists. No thumbnail: the real
                  system has no preview-capture image to show, and a
                  fabricated one would be fake data. */}
              {onOpenPreview && completion.previewUpdated && (
                <button
                  type="button"
                  onClick={onOpenPreview}
                  className="rounded-md px-2 py-1 text-[10px] font-bold hover:bg-white/8"
                  style={{ color: "var(--text-secondary)" }}
                  data-testid="studio-completion-open-preview"
                >
                  Open Preview
                </button>
              )}
              {/* FR-077: Publish is the ready moment's next step. It
                  routes through the existing deploy-request path —
                  the request lands in chat and the deploy itself
                  still pauses at the ApprovalCard gate — so this
                  button never publishes by itself. When the publish
                  approval is ALREADY pending (the run paused at the
                  deploy gate), the button is replaced by a pointer
                  to that approval: a second publish action would
                  duplicate the gate. */}
              {siteReady && onPublishCompletion && !completion.awaitingPublishApproval && (
                <button
                  type="button"
                  onClick={onPublishCompletion}
                  className="rounded-md px-2 py-1 text-[10px] font-bold"
                  style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 14%, transparent)", color: "var(--color-accent)" }}
                  data-testid="studio-completion-publish"
                >
                  Publish
                </button>
              )}
              {siteReady && completion.awaitingPublishApproval && (
                <span className="text-[10px]" style={{ color: "var(--text-secondary)" }}>
                  Your publish approval is waiting below.
                </span>
              )}
              {showContinue && (
                <button type="button" onClick={onContinueCompletion} className="rounded-md px-2 py-1 text-[10px] font-bold" style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 14%, transparent)", color: "var(--color-accent)" }}>Continue</button>
              )}
            </div>
          </div>
        )}
        {/* REMOVED (chat-bar cleanup, Larry 2026-11-20): the floating
            "⋯" conversation-options button (and its desktop Download
            .txt / .md pills) that sat at the end of the transcript,
            hovering over the chat on the phone. The chat view holds
            nothing extra — conversation export stays reachable from
            the chat header menu (Conversation menu → Export) and the
            mobile Tools sheet (Export chat). */}
      </div>
      {/* "New messages" pill (Kimi wiring item 3): sticky to the
          scroll viewport's bottom while the user is reading history
          and new messages land below. */}
      {hasUnseenMessages && (
        <div className="sticky bottom-2 z-10 flex justify-center">
          <button
            type="button"
            onClick={scrollToBottom}
            className="rounded-full px-3 py-1.5 text-[10px] font-bold shadow-lg transition hover:opacity-90"
            style={{
              backgroundColor: "var(--color-accent)",
              color: "#fff",
              boxShadow: "0 8px 20px rgba(0,0,0,0.35)",
            }}
            data-testid="transcript-new-messages"
          >
            New messages ↓
          </button>
        </div>
      )}
    </div>
  );
}
