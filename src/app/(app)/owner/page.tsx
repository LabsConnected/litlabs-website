"use client";

export const dynamic = "force-dynamic";

import { useCallback, useEffect, useState } from "react";
import { useTheme } from "@/context/ThemeContext";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { OverviewTiles } from "./_components/overview/OverviewTiles";

// ── Types ──

interface N8nHealth {
  configured: boolean;
  reachable: boolean;
  responseTime?: number;
}

type HealthState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; data: N8nHealth; checkedAt: Date }
  | { status: "unauthorized"; httpStatus: number; checkedAt: Date }
  | { status: "error"; message: string; checkedAt: Date };

// ── n8n Status Card ──

function N8nStatusCard() {
  const { resolvedColors: T } = useTheme();
  const [health, setHealth] = useState<HealthState>({ status: "idle" });

  const checkHealth = useCallback(async () => {
    setHealth({ status: "loading" });
    try {
      const res = await fetch("/api/n8n/health", { cache: "no-store" });
      if (!res.ok) {
        // This endpoint requires a separate Clerk "admin" session-claim
        // check (src/lib/roles.ts), independent of owner access. A 401/403
        // here means THIS session lacks that claim — it says nothing about
        // whether n8n is actually configured, and nothing about any other
        // account's claims. Keep that distinct from "not configured" rather
        // than collapsing both into one generic error.
        if (res.status === 401 || res.status === 403) {
          setHealth({ status: "unauthorized", httpStatus: res.status, checkedAt: new Date() });
          return;
        }
        setHealth({
          status: "error",
          message: `Health check failed (${res.status})`,
          checkedAt: new Date(),
        });
        return;
      }
      const data = (await res.json()) as N8nHealth;
      setHealth({ status: "ok", data, checkedAt: new Date() });
    } catch (err) {
      setHealth({
        status: "error",
        message: err instanceof Error ? err.message : "Request failed",
        checkedAt: new Date(),
      });
    }
  }, []);

  useEffect(() => {
    checkHealth();
  }, [checkHealth]);

  const isLoading = health.status === "loading";
  const isOk = health.status === "ok";
  const isUnauthorized = health.status === "unauthorized";
  const isError = health.status === "error";

  const configured = isOk ? health.data.configured : false;
  const reachable = isOk ? health.data.reachable : false;
  const responseTime = isOk ? health.data.responseTime : undefined;
  const lastCheck = isOk || isUnauthorized || isError ? health.checkedAt : null;

  // Status dot color
  const dotColor = isUnauthorized
    ? T.warning
    : reachable
      ? "#22c55e"
      : configured
        ? T.warning
        : "#ef4444";
  const dotGlow = reachable ? `0 0 8px #22c55e` : "none";

  const statusLabel = isLoading
    ? "Checking..."
    : isUnauthorized
      ? "Unauthorized"
      : reachable
        ? "Connected"
        : configured
          ? "Configured — unreachable"
          : "Not configured";

  return (
    <div
      className="rounded-3xl border p-5"
      style={{
        backgroundColor: T.boxBg + "76",
        borderColor: T.borderColor + "24",
      }}
    >
      <div className="mb-4 flex items-center justify-between">
        <div>
          <div
            className="text-[10px] font-black uppercase tracking-[0.24em]"
            style={{ color: T.textMuted }}
          >
            Automation Gateway
          </div>
          <div className="mt-1 text-xl font-black">n8n Status</div>
        </div>
        <button
          onClick={checkHealth}
          disabled={isLoading}
          className="rounded-xl border px-3 py-1.5 text-xs font-bold transition-opacity disabled:opacity-50"
          style={{
            backgroundColor: T.accentColor + "12",
            borderColor: T.accentColor + "28",
            color: T.accentColor,
          }}
        >
          {isLoading ? "Checking..." : "Refresh"}
        </button>
      </div>

      {/* Status indicator */}
      <div className="flex items-center gap-3 rounded-2xl border p-3" style={{ borderColor: T.borderColor + "18" }}>
        <span
          className="inline-block h-3 w-3 rounded-full"
          style={{ backgroundColor: dotColor, boxShadow: dotGlow }}
        />
        <span className="text-sm font-bold" style={{ color: T.textColor }}>
          {statusLabel}
        </span>
      </div>

      {/* Detail rows */}
      <div className="mt-4 space-y-2">
        <StatusRow
          label="Configured"
          value={isLoading ? "—" : isUnauthorized ? "Unknown" : configured ? "Yes" : "No"}
          color={isUnauthorized ? T.warning : configured ? "#22c55e" : "#ef4444"}
          muted={T.textMuted}
        />
        <StatusRow
          label="Reachable"
          value={isLoading ? "—" : isUnauthorized ? "Unknown" : reachable ? "Yes" : configured ? "No" : "—"}
          color={isUnauthorized ? T.warning : reachable ? "#22c55e" : configured ? T.warning : T.textMuted}
          muted={T.textMuted}
        />
        <StatusRow
          label="Response time"
          value={responseTime != null ? `${responseTime}ms` : "—"}
          color={T.textColor}
          muted={T.textMuted}
        />
        <StatusRow
          label="Last check"
          value={lastCheck ? lastCheck.toLocaleTimeString() : "—"}
          color={T.textColor}
          muted={T.textMuted}
        />
      </div>

      {/* Unauthorized explanation — distinct from "not configured" */}
      {isUnauthorized && (
        <div
          className="mt-4 rounded-2xl border p-3 text-xs"
          style={{
            borderColor: T.warning + "55",
            backgroundColor: T.warning + "14",
            color: T.textColor,
          }}
        >
          Unauthorized ({(health as Extract<HealthState, { status: "unauthorized" }>).httpStatus}) — this
          check requires a separate Clerk session claim (<code>role: &quot;admin&quot;</code>),
          independent of owner access. This signed-in session doesn&apos;t carry
          that claim, so n8n&apos;s real configured/reachable status is unknown
          from here — not necessarily &quot;not configured.&quot; Whether any other
          account (including a production one) has this claim isn&apos;t something
          this page can determine; check the Clerk Dashboard directly if you
          need to confirm it.
        </div>
      )}

      {/* Error message */}
      {isError && (
        <div
          className="mt-4 rounded-2xl border p-3 text-xs"
          style={{
            borderColor: "#ef444433",
            backgroundColor: "#ef444408",
            color: T.textColor,
          }}
        >
          {health.message}
        </div>
      )}

      {/* Security note */}
      <div className="mt-4 text-[10px]" style={{ color: T.textMuted }}>
        n8n editor and credentials are never exposed. Status reflects a real
        health-check ping to the private automation gateway.
      </div>
    </div>
  );
}

function StatusRow({
  label,
  value,
  color,
  muted,
}: {
  label: string;
  value: string;
  color: string;
  muted: string;
}) {
  return (
    <div className="flex items-center justify-between text-xs">
      <span style={{ color: muted }}>{label}</span>
      <span className="font-bold" style={{ color }}>
        {value}
      </span>
    </div>
  );
}

// ── Owner Console Page ──

export default function OwnerConsole() {
  const { resolvedColors: T } = useTheme();
  const { isLoaded, isSignedIn } = useClerkAuth();

  // Authorization is enforced server-side by src/app/(app)/owner/layout.tsx
  // (requireOwnerAccess → 404); the check below only covers Clerk's client
  // resolution window so the console doesn't flash before the session loads.
  if (!isLoaded || !isSignedIn) {
    return (
      <div className="min-h-screen grid place-items-center" style={{ color: T.textMuted }}>
        Loading Owner Console...
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <header className="rounded-3xl border px-5 py-4 sm:px-6" style={{ backgroundColor: "var(--dash-surface)", borderColor: "var(--dash-border)" }}>
        <div className="text-[10px] font-black uppercase tracking-[0.24em]" style={{ color: "var(--dash-text-muted)" }}>
          Owner Command Center
        </div>
        <div className="mt-1 text-2xl font-black sm:text-3xl" style={{ color: "var(--dash-text-primary)" }}>Overview</div>
      </header>

      <N8nStatusCard />
      <OverviewTiles />
    </div>
  );
}
