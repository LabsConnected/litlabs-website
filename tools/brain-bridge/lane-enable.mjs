#!/usr/bin/env node
/**
 * Lane enablement — disabled by default, explicit owner approval required.
 *
 *   node tools/brain-bridge/lane-enable.mjs \
 *     --lane CODE --approve --approved-by "Larry" --reason "approved for dispatch" \
 *     [--dry-run] [--lanes tools/brain-bridge/lanes.json]
 *
 * Effects: flips exactly one lane's bridge_enabled to true and records the
 * approval in lanes.json. It never changes the model, never enables another
 * lane, and never updates n8n or Studio: those remain test-gated by the
 * lane-sync drift test, so a half-enabled lane cannot ship silently.
 *
 * Exit codes: 0 enabled/planned/already enabled, 2 refused (approval missing
 * or invalid lane), 1 error.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LANES_PATH = join(HERE, "lanes.json");

export function enableLane({
  lanesPath = LANES_PATH,
  lane,
  approve = false,
  approvedBy = "",
  reason = "",
  dryRun = false,
  now = new Date(),
} = {}) {
  const registry = JSON.parse(readFileSync(lanesPath, "utf8"));
  const entry = registry?.lanes?.[lane];
  if (!entry) {
    return { status: "unknown_lane", problems: [`lane ${lane ?? "<missing>"} is not in lanes.json`] };
  }
  if (entry.bridge_enabled) {
    return { status: "already_enabled", lane, model: entry.model };
  }

  const problems = [];
  if (approve !== true) problems.push("--approve is required (explicit owner approval)");
  if (typeof approvedBy !== "string" || approvedBy.trim().length < 2) {
    problems.push("--approved-by is required");
  }
  if (typeof reason !== "string" || reason.trim().length < 5) {
    problems.push("--reason is required (at least 5 characters)");
  }
  if (problems.length > 0) return { status: "refused", lane, problems };

  const updated = {
    ...registry,
    updated: now.toISOString().slice(0, 10),
    lanes: {
      ...registry.lanes,
      [lane]: { ...entry, bridge_enabled: true },
    },
    approvals: {
      ...(registry.approvals ?? {}),
      [lane]: {
        approved_by: approvedBy.trim(),
        approved_at: now.toISOString(),
        reason: reason.trim(),
      },
    },
  };

  if (!dryRun) writeFileSync(lanesPath, `${JSON.stringify(updated, null, 2)}\n`);

  return {
    status: dryRun ? "planned" : "enabled",
    lane,
    model: entry.model,
    followUps: [
      "update the n8n dispatch lane map and the Studio mirror in the same change",
      "run node --test tools/brain-bridge/test/*.test.mjs (lane-sync must pass)",
      "restart the LiTT Brain Bridge task after merging",
    ],
  };
}

function parseArgs(argv) {
  const args = { approve: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--lane") args.lane = argv[++i];
    else if (value === "--approve") args.approve = true;
    else if (value === "--approved-by") args.approvedBy = argv[++i];
    else if (value === "--reason") args.reason = argv[++i];
    else if (value === "--dry-run") args.dryRun = true;
    else if (value === "--lanes") args.lanesPath = argv[++i];
  }
  return args;
}

function main() {
  const result = enableLane(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
  process.exit([ "refused", "unknown_lane" ].includes(result.status) ? 2 : 0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main();
}
