/**
 * Brain V1 Slice 5 — live-check retention store.
 *
 * 30 days rolling retention, most-recent-per-(capability, target), directly
 * queryable by Slice 6 claim verification. Pure retention/query helpers live
 * in litt-intelligence/live-check.ts; this module adds the `brain_live_checks`
 * persistence helpers (migration written, NOT applied) and routes writes
 * through the canonical secret scanner.
 */

import { scanForSecrets } from "@/lib/studio/memory-service";
import {
  LIVE_CHECK_RETENTION_MS,
  getLatestLiveCheck,
  mostRecentPerCapabilityTarget,
  pruneLiveChecks,
  type LiveCheckRecord,
} from "@/lib/litt-intelligence/live-check";
import type { BrainTasksClient } from "./brain-tasks";
import {
  assertTenantAccess,
  filterOwnedRows,
  isMissingTenantRpcError,
  isTenantDenialError,
  recordTenantGuardDenial,
} from "./tenant-isolation";

export interface LiveCheckRow {
  id: string;
  owner_id: string;
  capability: string;
  target: string;
  checked_at: string;
  expires_at: string;
  result_summary: string | null;
  source: string | null;
  metadata: Record<string, unknown>;
}

export function liveCheckExpiry(checkedAt: number | string | Date): string {
  return new Date(new Date(checkedAt).getTime() + LIVE_CHECK_RETENTION_MS).toISOString();
}

export function buildLiveCheckPayload(
  ownerId: string,
  record: LiveCheckRecord,
): Omit<LiveCheckRow, "id"> {
  const payload = {
    owner_id: ownerId,
    capability: record.capability,
    target: record.target,
    checked_at: record.checkedAt,
    expires_at: liveCheckExpiry(record.checkedAt),
    result_summary: record.resultSummary ?? null,
    source: record.source ?? null,
    metadata: {},
  };
  if (scanForSecrets(payload)) {
    throw new Error("Live-check content contains secrets and was not stored");
  }
  return payload;
}

/**
 * Persist a live check (upsert on owner/capability/target — most-recent
 * wins) and prune rows past the rolling 30-day window for this owner.
 */
export async function saveLiveCheck(
  client: BrainTasksClient,
  ownerId: string,
  record: LiveCheckRecord,
): Promise<void> {
  assertTenantAccess({
    table: "brain_live_checks",
    actorId: ownerId,
    rowOwnerId: ownerId,
    write: true,
    serviceRole: true,
  });
  const payload = buildLiveCheckPayload(ownerId, record);
  const cutoff = new Date(Date.parse(record.checkedAt)).toISOString(); // delete expires_at < checkedAt (already expired)
  // Prefer the tenant-scope RPC (set app.current_user_id + upsert + prune
  // in one transaction — see brain-tasks writeBrainTaskRow). Direct-write
  // fallback only when the RPC is not installed yet.
  if (typeof client.rpc === "function") {
    const { error } = await client.rpc("brain_save_live_check", {
      p_actor: ownerId,
      p_row: payload,
      p_prune_before: cutoff,
    });
    if (!error) return;
    if (!isMissingTenantRpcError(error)) {
      if (isTenantDenialError(error)) {
        await recordTenantGuardDenial(client, {
          table: "brain_live_checks",
          operation: "rpc:brain_save_live_check",
          actorId: ownerId,
          rowOwnerId: payload.owner_id,
          detail: error.message,
        });
      }
      throw new Error(`Failed to store live check: ${error.message}`);
    }
  }
  const { error } = await client
    .from("brain_live_checks")
    .upsert(payload, { onConflict: "owner_id,capability,target" });
  if (error) {
    if (isTenantDenialError(error)) {
      await recordTenantGuardDenial(client, {
        table: "brain_live_checks",
        operation: "insert:brain_live_checks",
        actorId: ownerId,
        rowOwnerId: payload.owner_id,
        detail: error.message,
      });
    }
    throw new Error(`Failed to store live check: ${error.message}`);
  }

  await client
    .from("brain_live_checks")
    .delete()
    .eq("owner_id", ownerId)
    .lt("expires_at", cutoff);
}

/** Query a claim's freshest stored live check directly. */
export async function queryLatestLiveCheck(
  client: BrainTasksClient,
  ownerId: string,
  capability: string,
  target: string,
): Promise<LiveCheckRecord | null> {
  const mapRows = (data: unknown) =>
    filterOwnedRows((data ?? []) as LiveCheckRow[], ownerId).map((row) => ({
      capability: row.capability,
      target: row.target,
      checkedAt: row.checked_at,
      resultSummary: row.result_summary ?? undefined,
      source: row.source ?? undefined,
    }));
  // DB-level tenant read isolation: actor-scoped read RPC first (migration
  // 20261225150000); direct SELECT is revoked from service_role once
  // applied. Fall back to a direct select only when the RPC is missing.
  if (typeof client.rpc === "function") {
    const { data, error } = await client.rpc("brain_list_live_checks", {
      p_actor: ownerId,
      p_capability: capability,
      p_target: target,
      p_limit: 10,
    });
    if (!error) {
      return getLatestLiveCheck(mapRows(data), capability, target);
    }
    if (!isMissingTenantRpcError(error)) {
      if (isTenantDenialError(error)) {
        await recordTenantGuardDenial(client, {
          table: "brain_live_checks",
          operation: "rpc:brain_list_live_checks",
          actorId: ownerId,
          rowOwnerId: null,
          detail: error.message,
        });
      }
      throw new Error(`Failed to query live checks: ${error.message}`);
    }
  }
  const { data, error } = await client
    .from("brain_live_checks")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("capability", capability)
    .eq("target", target)
    .order("checked_at", { ascending: false })
    .limit(10);
  if (error) throw new Error(`Failed to query live checks: ${error.message}`);
  return getLatestLiveCheck(mapRows(data), capability, target);
}

export { pruneLiveChecks, mostRecentPerCapabilityTarget };
export type { LiveCheckRecord };
