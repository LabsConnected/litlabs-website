"use client";

/**
 * LeadsTool — the owner's Leads inbox inside Studio (More destination).
 *
 * Reads GET /api/business/leads, which is owner-authenticated and
 * returns only the signed-in owner's form submissions (see
 * listLeadsInbox). This component renders that list and a detail view
 * of the full submission. It holds no lead data of its own and never
 * asks the API for anyone else's leads — the endpoint derives the
 * owner from the session.
 *
 * Deliberately minimal: list + detail only. Lead status is the
 * existing pipeline stage (new / qualified / contacted / converted /
 * lost); fresh submissions arrive as "new" and carry the New badge —
 * that is the read distinction the data model supports. No reply
 * sending, no CRM workflow, no export.
 */

import { useCallback, useEffect, useState } from "react";
import { Inbox, RefreshCw, X } from "lucide-react";
import type { BusinessLeadInboxItem } from "@/lib/business-operations/types";

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; leads: BusinessLeadInboxItem[] };

const STATUS_LABELS: Record<BusinessLeadInboxItem["status"], string> = {
  new: "New",
  qualified: "Qualified",
  contacted: "Contacted",
  converted: "Converted",
  lost: "Lost",
};

function formatReceived(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[\s-]+/g, "_");
}

/** Every field the visitor submitted, in submission order. */
function submittedFields(lead: BusinessLeadInboxItem): [string, string][] {
  const fields = lead.metadata?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return [];
  }
  const out: [string, string][] = [];
  for (const [key, value] of Object.entries(
    fields as Record<string, unknown>,
  )) {
    if (value === null || value === undefined) continue;
    out.push([key, typeof value === "string" ? value : String(value)]);
  }
  return out;
}

const MESSAGE_KEYS = ["message", "comments", "comment", "details", "enquiry", "inquiry"];

/** The visitor's free-text message, when the form carried one. */
function leadMessage(lead: BusinessLeadInboxItem): string | null {
  for (const [key, value] of submittedFields(lead)) {
    if (MESSAGE_KEYS.includes(normalizeKey(key)) && value.trim()) {
      return value;
    }
  }
  return null;
}

export default function LeadsTool() {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const res = await fetch("/api/business/leads?limit=100", {
        headers: { Accept: "application/json" },
      });
      const body = (await res.json()) as {
        ok?: boolean;
        data?: BusinessLeadInboxItem[];
        error?: string;
      };
      if (!res.ok || !body.ok || !Array.isArray(body.data)) {
        setState({
          kind: "error",
          message: body.error ?? "Could not load your leads.",
        });
        return;
      }
      setState({ kind: "ready", leads: body.data });
    } catch {
      setState({ kind: "error", message: "Could not load your leads." });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const leads = state.kind === "ready" ? state.leads : [];
  const selected = leads.find((lead) => lead.id === selectedId) ?? null;
  const newCount = leads.filter((lead) => lead.status === "new").length;

  return (
    <div
      data-testid="leads-tool"
      className="flex h-full min-h-0 flex-col"
      style={{ backgroundColor: "var(--studio-surface)", color: "var(--text-main)" }}
    >
      <div
        className="flex items-center justify-between gap-3 px-4 py-3"
        style={{ borderBottom: "1px solid var(--studio-border)" }}
      >
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-black">
            <Inbox size={16} strokeWidth={2} aria-hidden />
            Leads
            {newCount > 0 && (
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-bold"
                style={{
                  backgroundColor:
                    "color-mix(in srgb, var(--color-accent) 14%, transparent)",
                  color: "var(--litt-primary)",
                }}
              >
                {newCount} new
              </span>
            )}
          </h2>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            Form submissions from your published sites.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-bold transition hover:bg-black/5"
          style={{ color: "var(--text-secondary)" }}
          aria-label="Refresh leads"
        >
          <RefreshCw size={13} className="pointer-events-none" />
          Refresh
        </button>
      </div>

      {state.kind === "loading" && (
        <p className="px-4 py-6 text-sm" style={{ color: "var(--text-muted)" }}>
          Loading leads…
        </p>
      )}

      {state.kind === "error" && (
        <div className="px-4 py-6">
          <p className="text-sm font-bold">Something went wrong.</p>
          <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>
            {state.message}
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-3 rounded-lg px-3 py-2 text-xs font-bold transition hover:bg-black/5"
            style={{
              border: "1px solid var(--studio-border-strong)",
              color: "var(--text-secondary)",
            }}
          >
            Try again
          </button>
        </div>
      )}

      {state.kind === "ready" && leads.length === 0 && (
        <div className="px-4 py-6" data-testid="leads-empty">
          <p className="text-sm font-bold">No leads yet.</p>
          <p
            className="mt-1 max-w-md text-sm"
            style={{ color: "var(--text-muted)" }}
          >
            When a visitor submits a form on one of your published sites,
            their name, contact details and message will appear here.
          </p>
        </div>
      )}

      {state.kind === "ready" && leads.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <ul
            className="min-h-0 flex-1 divide-y overflow-y-auto"
            style={{ borderColor: "var(--studio-border)" }}
            aria-label="Leads"
          >
            {leads.map((lead) => {
              const isSelected = lead.id === selectedId;
              const contact = [lead.email, lead.phone]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={lead.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(lead.id)}
                    aria-current={isSelected ? "true" : undefined}
                    data-testid={`lead-row-${lead.id}`}
                    className="flex w-full flex-col gap-0.5 px-4 py-3 text-left transition hover:bg-black/5"
                    style={{
                      backgroundColor: isSelected
                        ? "color-mix(in srgb, var(--color-accent) 8%, transparent)"
                        : "transparent",
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-bold">
                        {lead.name}
                      </span>
                      {lead.status === "new" ? (
                        <span
                          className="shrink-0 rounded-full px-1.5 py-px text-[10px] font-bold"
                          style={{
                            backgroundColor:
                              "color-mix(in srgb, var(--color-accent) 14%, transparent)",
                            color: "var(--litt-primary)",
                          }}
                        >
                          New
                        </span>
                      ) : (
                        <span
                          className="shrink-0 text-[10px] font-bold uppercase tracking-wide"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {STATUS_LABELS[lead.status]}
                        </span>
                      )}
                    </span>
                    {lead.serviceRequested && (
                      <span
                        className="truncate text-xs font-semibold"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {lead.serviceRequested}
                      </span>
                    )}
                    {contact && (
                      <span
                        className="truncate text-xs"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {contact}
                      </span>
                    )}
                    <span
                      className="truncate text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {[lead.siteName, formatReceived(lead.created_at)]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          {selected && (
            <LeadDetail
              lead={selected}
              onClose={() => setSelectedId(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

function LeadDetail({
  lead,
  onClose,
}: {
  lead: BusinessLeadInboxItem;
  onClose: () => void;
}) {
  const fields = submittedFields(lead);
  const message = leadMessage(lead);
  const source = [lead.siteName, lead.sitePage, lead.formName]
    .filter(Boolean)
    .join(" · ");

  return (
    <section
      data-testid="lead-detail"
      aria-label={`Lead from ${lead.name}`}
      className="min-h-0 w-full shrink-0 overflow-y-auto px-4 py-3 lg:w-96"
      style={{
        borderTop: "1px solid var(--studio-border)",
        backgroundColor: "var(--studio-elevated)",
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-black">{lead.name}</h3>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            {STATUS_LABELS[lead.status]} · {formatReceived(lead.created_at)}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5"
          style={{ color: "var(--text-muted)" }}
          aria-label="Close lead detail"
        >
          <X size={14} className="pointer-events-none" />
        </button>
      </div>

      <dl className="mt-3 flex flex-col gap-2 text-sm">
        {lead.email && (
          <div>
            <dt
              className="text-[11px] font-bold uppercase tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              Email
            </dt>
            <dd>{lead.email}</dd>
          </div>
        )}
        {lead.phone && (
          <div>
            <dt
              className="text-[11px] font-bold uppercase tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              Phone
            </dt>
            <dd>{lead.phone}</dd>
          </div>
        )}
        {lead.serviceRequested && (
          <div>
            <dt
              className="text-[11px] font-bold uppercase tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              Service requested
            </dt>
            <dd>{lead.serviceRequested}</dd>
          </div>
        )}
        {source && (
          <div>
            <dt
              className="text-[11px] font-bold uppercase tracking-wide"
              style={{ color: "var(--text-muted)" }}
            >
              Submitted on
            </dt>
            <dd>{source}</dd>
          </div>
        )}
      </dl>

      {message && (
        <div className="mt-4">
          <h4
            className="text-[11px] font-bold uppercase tracking-wide"
            style={{ color: "var(--text-muted)" }}
          >
            Message
          </h4>
          <p className="mt-1 whitespace-pre-wrap text-sm">{message}</p>
        </div>
      )}

      {fields.length > 0 && (
        <div className="mt-4">
          <h4
            className="text-[11px] font-bold uppercase tracking-wide"
            style={{ color: "var(--text-muted)" }}
          >
            All submitted fields
          </h4>
          <dl className="mt-1 flex flex-col gap-1.5 text-sm">
            {fields.map(([key, value]) => (
              <div key={key} className="flex gap-2">
                <dt
                  className="shrink-0 font-semibold"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {key}:
                </dt>
                <dd className="min-w-0 whitespace-pre-wrap break-words">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {fields.length === 0 && lead.notes && (
        <div className="mt-4">
          <h4
            className="text-[11px] font-bold uppercase tracking-wide"
            style={{ color: "var(--text-muted)" }}
          >
            Details
          </h4>
          <p className="mt-1 whitespace-pre-wrap text-sm">{lead.notes}</p>
        </div>
      )}
    </section>
  );
}
