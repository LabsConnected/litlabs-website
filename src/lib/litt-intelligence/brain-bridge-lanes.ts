/**
 * Mirror of tools/brain-bridge/lanes.json for app-side reporting.
 *
 * The JSON file is the source of truth for the bridge and n8n; this mirror
 * exists because the Node service cannot import TypeScript and the app should
 * not read a file outside its bundle. `tools/brain-bridge/test/lane-sync.test.mjs`
 * fails if the two drift.
 */

export interface BrainBridgeLane {
  lane: string;
  model: string;
  enabled: boolean;
}

export const BRAIN_BRIDGE_LANES: BrainBridgeLane[] = [
  { lane: "QUICK", model: "litt-hermes-fast:4k", enabled: false },
  { lane: "CHAT", model: "litt-builder:8k", enabled: true },
  { lane: "BUILD", model: "litt-builder:8k", enabled: true },
  { lane: "CODE", model: "litt-coder:16k", enabled: false },
  { lane: "TOOLS", model: "litt-tools:4k", enabled: false },
  { lane: "OPENCODE", model: "litt-opencode:8k", enabled: false },
];

export const BRAIN_BRIDGE_DEFAULT_MODEL = "litt-builder:8k";

export function enabledBrainLanes(): BrainBridgeLane[] {
  return BRAIN_BRIDGE_LANES.filter((lane) => lane.enabled);
}

export function gatedBrainLanes(): BrainBridgeLane[] {
  return BRAIN_BRIDGE_LANES.filter((lane) => !lane.enabled);
}
