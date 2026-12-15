/**
 * Brain Bridge capability reporting.
 *
 * The proxy writes a heartbeat (no secrets) to a local file. This module turns
 * that into a truthful capability snapshot for the runtime context. It never
 * infers "operational" from configuration alone: no readable, fresh heartbeat
 * means unconfigured or offline, and the prompt says exactly that.
 *
 * Inference only. Bridge availability never implies execution, deploy or
 * spend authority.
 */

import "server-only";

import { readFileSync } from "node:fs";
import {
  BRAIN_BRIDGE_DEFAULT_MODEL,
  BRAIN_BRIDGE_LANES,
  enabledBrainLanes,
  gatedBrainLanes,
  type BrainBridgeLane,
} from "./brain-bridge-lanes";

export type BrainBridgeStatus = "operational" | "degraded" | "offline" | "unconfigured";

export interface BrainBridgeSnapshot {
  status: BrainBridgeStatus;
  detail: string;
  host: string;
  model: string;
  lanes: BrainBridgeLane[];
  concurrency: number;
  checkedAt: string;
  source: "health-file" | "none";
}

export const DEFAULT_BRAIN_BRIDGE_HEALTH_FILE =
  "C:\\ProgramData\\LiTT\\brain-bridge\\health.json";
export const BRAIN_BRIDGE_STALE_MS = 120000;

interface HealthFile {
  status?: string;
  checked_at?: string;
  models?: string[];
  max_concurrent_inference?: number;
  circuit?: { state?: string };
}

function base(now: number) {
  return {
    host: process.env.BRAIN_BRIDGE_HOST || "brain.litlabs.net",
    model: BRAIN_BRIDGE_DEFAULT_MODEL,
    lanes: BRAIN_BRIDGE_LANES,
    concurrency: 1,
    checkedAt: new Date(now).toISOString(),
  };
}

export function readBrainBridgeSnapshot(
  options: { healthFile?: string | null; now?: number; staleMs?: number } = {},
): BrainBridgeSnapshot {
  const now = options.now ?? Date.now();
  const path =
    options.healthFile ??
    process.env.BRAIN_BRIDGE_HEALTH_FILE ??
    DEFAULT_BRAIN_BRIDGE_HEALTH_FILE;
  const common = base(now);

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return {
      ...common,
      status: "unconfigured",
      detail: "no local heartbeat — bridge not installed or not running here",
      source: "none",
    };
  }

  let parsed: HealthFile;
  try {
    parsed = JSON.parse(raw) as HealthFile;
  } catch {
    return { ...common, status: "offline", detail: "heartbeat unreadable", source: "health-file" };
  }

  const checked = Date.parse(parsed.checked_at ?? "");
  const staleMs = options.staleMs ?? BRAIN_BRIDGE_STALE_MS;
  if (!Number.isFinite(checked) || now - checked > staleMs) {
    return {
      ...common,
      status: "offline",
      detail: "heartbeat stale — bridge process may have stopped",
      source: "health-file",
    };
  }

  const status: BrainBridgeStatus =
    parsed.status === "degraded" || parsed.circuit?.state === "open"
      ? "degraded"
      : parsed.status === "operational"
        ? "operational"
        : "offline";
  const model =
    Array.isArray(parsed.models) && parsed.models.length > 0
      ? parsed.models[0]
      : BRAIN_BRIDGE_DEFAULT_MODEL;

  return {
    ...common,
    status,
    detail:
      status === "degraded"
        ? "circuit open — the brain is not answering; requests will fail closed"
        : status === "offline"
          ? "heartbeat present but status is not operational"
          : "loopback proxy healthy; inference only",
    model,
    concurrency:
      typeof parsed.max_concurrent_inference === "number"
        ? parsed.max_concurrent_inference
        : 1,
    source: "health-file",
  };
}

/** One deterministic line for the runtime context block. Never overstates. */
export function buildBrainBridgeContextLine(snapshot: BrainBridgeSnapshot): string {
  if (snapshot.status === "unconfigured") {
    return "Brain gateway: not configured on this host — do NOT claim the local brain is available.";
  }
  if (snapshot.status === "offline") {
    return `Brain gateway: OFFLINE (${snapshot.detail}) — report the brain as unavailable; no paid fallback exists.`;
  }
  const enabled = enabledBrainLanes().map((lane) => lane.lane).join(", ");
  const gated = gatedBrainLanes().map((lane) => lane.lane).join(", ");
  const state = snapshot.status === "degraded" ? "DEGRADED" : "operational";
  return (
    `Brain gateway: ${state} — model ${snapshot.model}, ${snapshot.concurrency} concurrent inference, ` +
    `enabled lanes: ${enabled}; gated lanes: ${gated}. Inference only, no execution authority.`
  );
}

/** The shape n8n dispatch includes in its aggregate report. */
export function brainBridgeDispatchCapability(snapshot: BrainBridgeSnapshot) {
  return {
    brain_bridge: {
      status: snapshot.status,
      model: snapshot.model,
      concurrency: snapshot.concurrency,
      enabled_lanes: enabledBrainLanes().map((lane) => lane.lane),
      gated_lanes: gatedBrainLanes().map((lane) => lane.lane),
      checked_at: snapshot.checkedAt,
    },
  };
}
