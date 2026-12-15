/**
 * Canonical lane registry loader.
 *
 * lanes.json is the single source of truth for lane -> model mapping. The
 * bridge allowlist is derived from the lanes marked bridge_enabled; n8n's
 * dispatch workflow and the Studio capability report are checked against this
 * file by tools/brain-bridge/test/lane-sync.test.mjs.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LANES_PATH = join(HERE, "..", "lanes.json");

export function loadLanes(path = LANES_PATH) {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const lanes = parsed?.lanes;
  if (!lanes || typeof lanes !== "object" || Array.isArray(lanes)) {
    throw new Error("lanes.json: missing lanes object");
  }
  for (const [lane, entry] of Object.entries(lanes)) {
    if (!entry || typeof entry.model !== "string" || entry.model.length === 0) {
      throw new Error(`lanes.json: lane ${lane} has no model`);
    }
    if (typeof entry.bridge_enabled !== "boolean") {
      throw new Error(`lanes.json: lane ${lane} bridge_enabled must be boolean`);
    }
  }
  return parsed;
}

/** Models the bridge may accept, derived from enabled lanes (deduped, stable). */
export function enabledModels(registry = loadLanes()) {
  const models = [];
  for (const lane of Object.values(registry.lanes)) {
    if (lane.bridge_enabled && !models.includes(lane.model)) models.push(lane.model);
  }
  return models;
}

export function laneSummary(registry = loadLanes()) {
  return Object.entries(registry.lanes)
    .sort((a, b) => (a[1].priority ?? 0) - (b[1].priority ?? 0))
    .map(([lane, entry]) => ({
      lane,
      model: entry.model,
      enabled: entry.bridge_enabled,
    }));
}
