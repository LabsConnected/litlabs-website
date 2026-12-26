"use client";
import { useEffect, useState } from "react";

interface ApiTileConfig {
  key: string;
  label: string;
  endpoint: string;
}

const TILES: ApiTileConfig[] = [
  { key: "system-health", label: "System Health", endpoint: "/api/system-health" },
  { key: "capabilities", label: "Capabilities", endpoint: "/api/system/capabilities" },
  { key: "deployments", label: "Recent Deployments", endpoint: "/api/deployments" },
  { key: "approvals", label: "Pending Approvals", endpoint: "/api/approvals" },
  { key: "metering", label: "Metering Reconciliation", endpoint: "/api/admin/metering-reconciliation" },
];

type TileState =
  | { status: "loading" }
  | { status: "ok"; data: unknown }
  | { status: "error"; message: string };

function ApiTile({ config }: { config: ApiTileConfig }) {
  const [state, setState] = useState<TileState>({ status: "loading" });
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(config.endpoint, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status}`);
        return res.json();
      })
      .then((data) => { if (!cancelled) setState({ status: "ok", data }); })
      .catch((err) => { if (!cancelled) setState({ status: "error", message: String(err) }); });
    return () => { cancelled = true; };
  }, [config.endpoint]);

  return (
    <div
      className="rounded-3xl border p-5"
      style={{ backgroundColor: "var(--dash-surface)", borderColor: "var(--dash-border)" }}
    >
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="flex w-full items-center justify-between text-left"
      >
        <span className="text-lg font-black" style={{ color: "var(--dash-text-primary)" }}>
          {config.label}
        </span>
        <span
          className="h-2 w-2 rounded-full"
          style={{
            backgroundColor:
              state.status === "ok" ? "var(--dash-accent-green)" :
              state.status === "error" ? "var(--dash-accent-red)" : "var(--dash-accent)",
          }}
        />
      </button>
      {expanded && (
        <pre
          className="mt-4 max-h-64 overflow-auto rounded-xl p-3 text-[11px]"
          style={{ backgroundColor: "var(--dash-bg)", color: "var(--dash-text-muted)" }}
        >
          {state.status === "ok" ? JSON.stringify(state.data, null, 2) : state.status === "error" ? state.message : "Loading…"}
        </pre>
      )}
    </div>
  );
}

export function OverviewTiles() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {TILES.map((t) => <ApiTile key={t.key} config={t} />)}
    </div>
  );
}
