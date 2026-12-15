"use client";

import { useId, useState } from "react";
import { formatRunTimestamp } from "../lib/last-run-outcome";

/**
 * Execution lane — the per-run execution block in the Studio transcript.
 *
 * Conversation (what LiTT says) and execution (what the run did) are
 * separate lanes: the reply renders in its prominent bubble, and everything
 * about the run's execution lives here in a visually distinct, subdued
 * block. The verdict line is derived from execution evidence ONLY — low-level
 * events sit behind the collapsed "Details" expander and never claim to be
 * the run's result.
 */

/**
 * One raw low-level record from a run — a tool call, build check, step tick,
 * retry, or internal status transition. Rendered as a factual record only:
 * it never claims to be the run's result.
 */
export interface ExecutionDetailRecord {
  /** Stable key for the row. */
  id: string;
  /** Factual one-line record — never a result claim. */
  summary: string;
  /** Dot color describing the record's outcome tone. */
  dotColor: string;
}

/**
 * Plain-words verdict for chat (Larry, 2026-12-13): old persisted runs
 * carry raw provider attempt/exclusion chains in their label. Those stay
 * in server records \u2014 chat shows one compact plain row, details on tap.
 */
export function plainVerdictLabel(label: string): string {
  if (/All tool-calling|Attempts:|Excluded:|credential_missing|health_cooldown|user_funded|not_allowed_for_basic|no_reliable_file_writer|timeout,\s*\d+ms|http_\d{3}/i.test(label)) {
    return "Failed \u2014 models were unreachable. Project preserved.";
  }
  return label;
}

/** Outcome tone for a tool-activity record: green/red/amber, no new colors. */
export function toolActivityDotColor(success?: boolean): string {
  if (success === false) return "#ef4444";
  if (success === true) return "#4ade80";
  return "#e3b341";
}

/**
 * Collapsed-by-default expander for a run's raw low-level events.
 * Default view stays a concise block; the firehose is one tap away.
 */
export function ExecutionDetailsExpander({
  details,
}: {
  details: ExecutionDetailRecord[];
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (details.length === 0) return null;
  return (
    <div className="pointer-events-auto mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={listId}
        data-testid="execution-details-toggle"
        className="flex items-center gap-1.5 text-[10px] font-bold transition hover:opacity-80"
        style={{ color: "var(--text-muted)" }}
      >
        <span
          className="inline-block h-0 w-0 border-y-[3px] border-l-[5px] border-y-transparent transition-transform"
          style={{ borderLeftColor: "var(--text-muted)", transform: open ? "rotate(90deg)" : "none" }}
          aria-hidden
        />
        Details
        <span className="font-normal opacity-70">· {details.length}</span>
      </button>
      {open && (
        <ul
          id={listId}
          data-testid="execution-details"
          className="mt-1.5 flex max-h-48 flex-col gap-1 overflow-y-auto"
        >
          {details.map((record) => (
            <li
              key={record.id}
              className="flex items-start gap-1.5 text-[10px] leading-4"
              style={{ color: "var(--text-muted)" }}
            >
              <span
                className="mt-1 inline-block h-1 w-1 shrink-0 rounded-full"
                style={{ backgroundColor: record.dotColor }}
                aria-hidden
              />
              <span className="min-w-0 flex-1">{record.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The execution lane for one completed (or failed) run: verdict line plus
 * the collapsed raw-event Details. Renders nothing when there is no verdict
 * — a conversational reply is not a run.
 */
export function ExecutionBlock({
  verdict,
  details,
  costLabel,
  settledAt,
}: {
  /** Evidence-derived verdict ({ label, color }), or null when no run happened. */
  verdict: { label: string; color: string } | null;
  /** Raw low-level records shown only behind the Details expander. */
  details: ExecutionDetailRecord[];
  /**
   * FR-079: the run's settled cost line ("This run used N LiTTBits"),
   * derived by the caller from the settlement record. Absent/null when
   * no confirmed figure exists — the block then shows no cost line.
   */
  costLabel?: string | null;
  /**
   * FR-076 — when the run finished (ms epoch), passed for FAILED runs.
   * The verdict of a past failed run is that run's record: dating it
   * keeps a reloaded transcript from presenting a stale failure as
   * the current state. Absent for live/completed runs, whose lines
   * stay exactly as before.
   */
  settledAt?: number | null;
}) {
  if (!verdict) return null;
  const plainLabel = plainVerdictLabel(verdict.label);
  return (
    <section
      data-testid="studio-execution-block"
      aria-label="Execution details"
      className="pointer-events-none mt-1 w-full min-w-0 rounded-lg border px-2.5 py-1.5"
      style={{
        borderColor: "var(--studio-border, rgba(255,255,255,0.08))",
        backgroundColor: "rgba(255,255,255,0.02)",
      }}
    >
      <div className="flex items-center gap-2">
        <span
          className="shrink-0 text-[9px] font-black uppercase tracking-[.14em]"
          style={{ color: "var(--text-muted)" }}
        >
          Execution
        </span>
        <div
          data-testid="studio-work-log"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-[10px] font-bold"
          style={{ color: "var(--text-secondary)" }}
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: verdict.color }}
            aria-hidden
          />
          <span className="min-w-0 flex-1 truncate" title={plainLabel}>Work log · {plainLabel}</span>
          {settledAt ? (
            <span
              className="shrink-0 font-normal"
              style={{ color: "var(--text-muted)" }}
              data-testid="studio-work-log-time"
            >
              · {formatRunTimestamp(settledAt)}
            </span>
          ) : null}
        </div>
      </div>
      {costLabel && (
        <div
          data-testid="studio-run-cost"
          className="mt-1 text-[10px] font-bold"
          style={{ color: "var(--text-secondary)" }}
        >
          {costLabel}
        </div>
      )}
      <ExecutionDetailsExpander details={details} />
    </section>
  );
}
