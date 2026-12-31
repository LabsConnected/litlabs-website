"use client";

/**
 * LiTEmptyState — the empty-conversation surface.
 *
 * Larry's directive (2026-11-10): the chat must open straight into
 * the conversation — no welcome interstitial. This surface used to
 * be a full-screen "first mission launchpad" (hero presence,
 * greeting headline, describe-your-business funnel, setup-check
 * theater). That welcome screen is gone. What remains is only what
 * is functional:
 *
 *  - A compact state notice when the launchpad is NOT ready
 *    (blocked / preparing / provider or terminal trouble): the
 *    honest title + description, the real primary action when one
 *    exists (prepare/retry workspace, configure provider, connect
 *    terminal…), and the expandable setup facts behind the status
 *    line. Ready states render NO notice — silence means ready.
 *
 * Board-only cleanup (2026-11-14, Larry): the creation-type chips
 * (Website / Image / Video / Music / Code / Design / Game), the
 * prompt-starter chips and the "Or resume a real conversation" list
 * do NOT carry over — the chat lands straight in the conversation.
 * The content types themselves live on the board (Media covers
 * Image / Video / Music; Code, Preview and Canvas & Design cover the
 * rest), and conversations are managed from the chat panel itself.
 */

import { useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Loader2,
} from "lucide-react";
import type {
  FirstMissionActionId,
  FirstMissionFact,
  FirstMissionLaunchpadState,
} from "../lib/first-mission-launchpad";
import RestoreContextLine from "./RestoreContextLine";

/**
 * The welcome line shown over the composer before the first run
 * (spec §2c, Larry 2026-11-16: the old line — "Describe what you want
 * to build — LiTT drafts it, you review the changes, and nothing
 * publishes without your say" — gets rewritten). This wording is
 * PROPOSED for Larry's final pick; it lives in exactly this one
 * place so changing it is a one-line edit. BoardChatPanel renders it
 * as its first-action line (the line never lived in this component's
 * JSX — the empty state renders no welcome by design).
 */
export const LITT_WELCOME_LINE =
  "Tell LiTT what you want to build. LiTT drafts it, shows you every change, and nothing goes live without your say.";

const FACT_META: Record<
  FirstMissionFact["status"],
  { label: string; color: string; icon: typeof CheckCircle2 }
> = {
  verified: { label: "Verified", color: "var(--litt-primary)", icon: CheckCircle2 },
  pending: { label: "Checking", color: "#e3b341", icon: CircleDashed },
  unavailable: { label: "Unavailable", color: "#fca5a5", icon: AlertCircle },
  not_started: { label: "Not checked", color: "var(--text-muted)", icon: CircleDashed },
};

function statusFor(state: FirstMissionLaunchpadState): {
  tone: "busy" | "ready" | "attention";
  text: string;
} {
  const { key } = state;
  if (key === "checking" || key === "workspace_preparing" || key === "inspection_running") {
    return { tone: "busy", text: "Getting things ready…" };
  }
  if (key === "verified" || key === "inspection_proven") {
    return { tone: "ready", text: "You're all set" };
  }
  // Actionable diagnostics (Larry, 2026-12-10): the pill names the
  // actual state and next step (the launchpad eyebrow: "Let's get
  // started", "Sign-in needed", "One more step"...) instead of an
  // unexplained pink NEEDS ATTENTION badge. The no-project front-door
  // state is normal, not an alarm, so it reads ready-toned.
  if (key === "no_project") {
    return { tone: "ready", text: state.eyebrow };
  }
  return { tone: "attention", text: state.eyebrow };
}

export default function LiTEmptyState({
  launchpadState,
  onPrimaryAction,
}: {
  launchpadState: FirstMissionLaunchpadState;
  onPrimaryAction: (action: FirstMissionActionId) => void;
}) {
  const [showChecks, setShowChecks] = useState(false);
  const action = launchpadState.primaryAction;
  const isReady =
    launchpadState.key === "verified" || launchpadState.key === "inspection_proven";
  const status = statusFor(launchpadState);

  return (
    <div
      className="relative flex w-full flex-col px-3 py-4 sm:px-6"
      style={{ color: "var(--text-primary)" }}
      data-testid="empty-state"
      data-launchpad-state={launchpadState.key}
      aria-live="polite"
      aria-label="Conversation start"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-3">
        {!isReady && (
          <section
            className="w-full rounded-lg border px-3 py-2"
            style={{
              borderColor: "var(--studio-border-strong)",
              backgroundColor: "var(--studio-surface)",
            }}
            aria-label="Workspace status"
            data-testid="first-mission-notice"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 max-w-2xl">
                <div
                  className={launchpadState.key === "no_project" ? "text-xl font-black tracking-tight sm:text-2xl" : "truncate text-[12px] font-black tracking-tight"}
                  style={{ color: "var(--text-primary)" }}
                >
                  {launchpadState.title}
                </div>
                <p
                  className={launchpadState.key === "no_project" ? "mt-1 text-sm leading-6" : "mt-0.5 line-clamp-2 text-[11px] leading-4"}
                  style={{ color: "var(--text-secondary)" }}
                >
                  {launchpadState.description}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowChecks((v) => !v)}
                aria-expanded={showChecks}
                data-testid="first-mission-status"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-[9px] font-black uppercase tracking-[0.08em] transition hover:opacity-80"
                style={{
                  borderColor:
                    status.tone === "ready"
                      ? "rgba(114,242,56,0.28)"
                      : status.tone === "busy"
                        ? "rgba(227,179,65,0.28)"
                        : "rgba(252,165,165,0.28)",
                  backgroundColor:
                    status.tone === "ready"
                      ? "rgba(114,242,56,0.06)"
                      : status.tone === "busy"
                        ? "rgba(227,179,65,0.06)"
                        : "rgba(252,165,165,0.06)",
                  color:
                    status.tone === "ready"
                      ? "var(--litt-primary)"
                      : status.tone === "busy"
                        ? "#e3b341"
                        : "#fca5a5",
                }}
              >
                {status.tone === "busy" ? (
                  <Loader2 size={11} className="animate-spin" aria-hidden />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
                )}
                {status.text}
                <ChevronDown
                  size={11}
                  aria-hidden
                  className={`transition-transform ${showChecks ? "rotate-180" : ""}`}
                />
              </button>
            </div>

            {showChecks && (
              <section
                className="mt-2 w-full"
                aria-label="Setup checks"
                data-testid="first-mission-facts"
              >
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {launchpadState.facts.map((item) => {
                    const meta = FACT_META[item.status];
                    const Icon = meta.icon;
                    return (
                      <div
                        key={item.label}
                        className="flex min-w-0 items-start gap-2 rounded-lg border px-2.5 py-1.5"
                        style={{
                          borderColor: "var(--studio-border-strong)",
                          backgroundColor: "rgba(255,255,255,0.02)",
                        }}
                      >
                        <Icon size={14} className="mt-0.5 shrink-0" style={{ color: meta.color }} aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-bold" style={{ color: "var(--text-primary)" }}>
                              {item.label}
                            </span>
                            <span className="text-[9px] font-black uppercase tracking-[0.12em]" style={{ color: meta.color }}>
                              {meta.label}
                            </span>
                          </div>
                          <p className="mt-1 text-[10px] leading-4" style={{ color: "var(--text-muted)" }}>
                            {item.detail}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}


            {launchpadState.key === "no_project" && (
              <div data-testid="studio-first-entry-options">
                <RestoreContextLine />
                <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.12em]" style={{ color: "var(--text-muted)" }}>
                  Or pick a start — describing it below works too
                </p>
                <div className="grid max-w-xl grid-cols-2 gap-2" data-testid="studio-hero-chips">
                  {([
                    ["start_website", "Website", "A site for a business, a person, or an idea."],
                    ["start_app", "App", "Something people use: booking, tracking, a tool."],
                    ["open_templates", "Template", "Start from a ready-made base."],
                    ["open_existing", "Existing", "Open a project or connect a repository."],
                  ] as const).map(([id, label, line]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onPrimaryAction(id)}
                      data-testid={`first-entry-${id}`}
                      className="min-h-20 rounded-xl border p-3 text-left transition hover:opacity-85 active:scale-[0.99]"
                      style={{ borderColor: "var(--studio-border-strong)", backgroundColor: "rgba(255,255,255,0.02)" }}
                    >
                      <span className="block text-sm font-black" style={{ color: "var(--text-primary)" }}>{label}</span>
                      <span className="mt-1 block text-[11px] leading-4" style={{ color: "var(--text-secondary)" }}>{line}</span>
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => onPrimaryAction("start_blank_project")}
                  data-testid="first-entry-blank"
                  className="mt-2 text-[12px] font-bold underline-offset-2 hover:underline"
                  style={{ color: "var(--litt-primary)" }}
                >
                  Start completely blank →
                </button>
              </div>
            )}
            {launchpadState.key !== "no_project" && (action ? (
              <button
                type="button"
                onClick={() => onPrimaryAction(action.id)}
                disabled={action.disabled}
                aria-describedby={action.disabledReason ? "first-mission-action-reason" : undefined}
                className="mt-2 inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11px] font-black transition-all active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  borderColor: "rgba(114,242,56,0.38)",
                  backgroundColor: "rgba(114,242,56,0.10)",
                  color: "var(--litt-primary)",
                }}
                data-testid="first-mission-primary-action"
              >
                {action.label}
                <ArrowRight size={14} aria-hidden />
              </button>
            ) : (
              <div
                className="mt-2 w-full truncate rounded-lg border px-2.5 py-1.5 text-[10px] font-medium leading-4"
                style={{
                  borderColor: "rgba(227,179,65,0.22)",
                  backgroundColor: "rgba(227,179,65,0.06)",
                  color: "#e3b341",
                }}
                role="status"
              >
                {launchpadState.key === "workspace_preparing"
                  ? "LiTT is still getting set up — everything unlocks when it's done."
                  : "Nothing is available until the checks finish."}
              </div>
            ))}
            {action?.disabledReason && launchpadState.key !== "no_project" && (
              <p id="first-mission-action-reason" className="mt-2 text-[10px]" style={{ color: "var(--text-muted)" }}>
                {action.disabledReason}
              </p>
            )}
          </section>
        )}

      </div>
    </div>
  );
}
