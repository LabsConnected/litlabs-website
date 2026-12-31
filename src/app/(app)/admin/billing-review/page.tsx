"use client";

// Owner billing review UI for GET/PATCH /api/admin/billing-review (#1391
// shipped the API with no surface). The /admin layout already gates this
// page server-side (requireOwnerAccess → 404) and the API re-checks owner
// identity, so this page only renders what the API returns. Marking an
// item resolved/failed moves no money and never re-charges anyone.

export const dynamic = "force-dynamic";

import { useCallback, useEffect, useState } from "react";

type Reconciliation = {
  id: string;
  idempotency_key?: string | null;
  credits_expected?: number | null;
  reason?: string | null;
  error_message?: string | null;
  status: string;
  created_at?: string | null;
};

type RunRow = {
  id: string;
  status: string;
  agent_name?: string | null;
  task?: string | null;
  updated_at?: string | null;
  credits_uncollected?: number;
};

type Payload = {
  reconciliations: Reconciliation[];
  reconciliationRequiredRuns: RunRow[];
  absorbedOverageRuns: RunRow[];
  summary: {
    absorbedCreditsTotal: number;
    absorbedScanWindow: number;
    limit: number;
    status: string;
  };
};

const STATUSES = ["pending", "resolved", "failed", "all"] as const;

export default function BillingReviewPage() {
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("pending");
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async (s: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/admin/billing-review?limit=50&status=${s}`);
      const body = (await res.json()) as Payload & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setData(body);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : "Failed to load billing review");
    }
  }, []);

  useEffect(() => {
    void load(status);
  }, [load, status]);

  async function mark(id: string, next: "resolved" | "failed") {
    setBusyId(id);
    try {
      const res = await fetch("/api/admin/billing-review", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status: next }),
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      await load(status);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <main style={{ padding: 24, maxWidth: 960, margin: "0 auto" }}>
      <h1>Billing review</h1>
      <p>
        Failed or uncertain charges and cost LiTT absorbed above a run&apos;s
        approved hold. Closing an item moves no money and never re-charges
        anyone.
      </p>
      <div style={{ display: "flex", gap: 8, margin: "16px 0" }}>
        {STATUSES.map((s) => (
          <button
            key={s}
            onClick={() => setStatus(s)}
            aria-pressed={status === s}
            style={{ fontWeight: status === s ? 700 : 400 }}
          >
            {s}
          </button>
        ))}
        <button onClick={() => void load(status)}>Refresh</button>
      </div>
      {error && <p role="alert">Error: {error}</p>}
      {!data && !error && <p>Loading…</p>}
      {data && (
        <>
          <p>
            Absorbed above holds in the last {data.summary.absorbedScanWindow}{" "}
            completed runs scanned: {data.summary.absorbedCreditsTotal} credits
            across {data.absorbedOverageRuns.length} run(s) shown. The scan is
            bounded, so older absorbed runs may not appear.
          </p>

          <h2>Reconciliations ({data.reconciliations.length})</h2>
          {data.reconciliations.length === 0 && <p>None.</p>}
          <ul>
            {data.reconciliations.map((r) => (
              <li key={r.id} style={{ marginBottom: 12 }}>
                <strong>{r.status}</strong> · {r.credits_expected ?? "?"} credits
                · {r.reason ?? "no reason"} · {r.created_at ?? ""}
                {r.error_message && <div>{r.error_message}</div>}
                {r.status === "pending" && (
                  <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                    <button
                      disabled={busyId === r.id}
                      onClick={() => void mark(r.id, "resolved")}
                    >
                      Mark resolved
                    </button>
                    <button
                      disabled={busyId === r.id}
                      onClick={() => void mark(r.id, "failed")}
                    >
                      Mark failed
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>

          <h2>
            Runs needing reconciliation ({data.reconciliationRequiredRuns.length})
          </h2>
          {data.reconciliationRequiredRuns.length === 0 && <p>None.</p>}
          <ul>
            {data.reconciliationRequiredRuns.map((r) => (
              <li key={r.id}>
                {r.agent_name ?? "agent"} · {r.task ?? r.id} · {r.updated_at ?? ""}
              </li>
            ))}
          </ul>

          <h2>Absorbed overage runs ({data.absorbedOverageRuns.length})</h2>
          {data.absorbedOverageRuns.length === 0 && <p>None in scan window.</p>}
          <ul>
            {data.absorbedOverageRuns.map((r) => (
              <li key={r.id}>
                {r.agent_name ?? "agent"} · {r.task ?? r.id} · absorbed{" "}
                {r.credits_uncollected ?? 0} credits · {r.updated_at ?? ""}
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
