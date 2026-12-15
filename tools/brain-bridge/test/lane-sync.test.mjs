import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../lib/config.mjs";
import { enabledModels, loadLanes, laneSummary } from "../lib/lanes.mjs";

const ROOT = process.cwd();
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");

const LANES = loadLanes();

test("only CHAT and BUILD are bridge-enabled by default", () => {
  assert.deepEqual(enabledModels(), ["litt-builder:8k"]);
  const summary = laneSummary();
  assert.deepEqual(
    summary.filter((lane) => lane.enabled).map((lane) => lane.lane),
    ["CHAT", "BUILD"],
  );
  assert.equal(summary.length, 6);
});

test("bridge default allowlist is derived from lanes.json", () => {
  const config = loadConfig({
    BRIDGE_SECRET: "x".repeat(48),
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud",
  });
  assert.deepEqual(config.allowedModels, enabledModels());
});

test("bridge follows lanes.json when a lane is enabled", () => {
  const config = loadConfig({
    BRIDGE_SECRET: "x".repeat(48),
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud",
    BRIDGE_ALLOWED_MODELS: "litt-builder:8k,litt-tools:4k",
  });
  assert.deepEqual(config.allowedModels, ["litt-builder:8k", "litt-tools:4k"]);
});

test("LiTT CLI defaults match the synced lanes", () => {
  const modelDefault = read("packages/litt-cli/src/lib/model-default.ts");
  const localResolution = read("packages/litt-cli/src/lib/local-model-resolution.ts");

  const builder = modelDefault.match(/BUILT_IN_DEFAULT_MODEL\s*=\s*"ollama:([^"]+)"/);
  assert.ok(builder, "BUILT_IN_DEFAULT_MODEL must be readable");
  assert.equal(LANES.lanes.CHAT.model, builder[1]);
  assert.equal(LANES.lanes.BUILD.model, builder[1]);

  assert.match(
    localResolution,
    new RegExp(`FAST_LOCAL_MODEL_PREFERENCE\\s*=\\s*\\[\\s*"${LANES.lanes.QUICK.model}"`),
    "QUICK must be the CLI fast-lane first preference",
  );
  const mission = localResolution.match(/MISSION_DEFAULT_LOCAL_MODEL\s*=\s*"ollama:([^"]+)"/);
  assert.ok(mission, "MISSION_DEFAULT_LOCAL_MODEL must be readable");
  assert.equal(LANES.lanes.TOOLS.model, mission[1]);
});

test("Studio model registry knows the synced lane models", () => {
  const registry = read("src/lib/litt-intelligence/model-registry.ts");
  const studioKnown = ["litt-hermes-fast:8k", "litt-tools:4k", "litt-coder:8k"];
  for (const model of studioKnown) {
    assert.ok(registry.includes(model), `registry should know ${model}`);
  }
  // The bridge's default model is the CLI/account default, not a Studio
  // registry entry; that is intentional and documented in lanes.json.
  assert.equal(LANES.lanes.CHAT.model, "litt-builder:8k");
});

test("Agent Core has no hardcoded local model default that would fight the lanes", () => {
  const agentLoop = read("packages/litt-agent-core/src/agent-loop.ts");
  assert.equal(
    /export const [A-Z_]*MODEL[A-Z_]*\s*=\s*["'](?:ollama:)?litt-/.test(agentLoop),
    false,
    "agent-core must stay model-agnostic (caller selects the model)",
  );
});

test("n8n dispatch lane map matches lanes.json exactly", () => {
  const workflow = JSON.parse(read("n8n/workflows/10-agent-dispatch.json"));
  const codeNode = workflow.nodes.find((node) => node.id === "validate");
  assert.ok(codeNode, "dispatch validate node must exist");
  const map = codeNode.parameters.jsCode;
  const entries = [...map.matchAll(/(\w+): \{ model: '([^']+)', enabled: (true|false)/g)];
  assert.equal(entries.length, 6, "all six lanes must be present in the dispatch map");
  for (const [, lane, model, enabled] of entries) {
    const canonical = LANES.lanes[lane];
    assert.ok(canonical, `unknown lane in dispatch: ${lane}`);
    assert.equal(model, canonical.model, `${lane} model drift`);
    assert.equal(enabled === "true", canonical.bridge_enabled, `${lane} enablement drift`);
  }
});

test("Studio capability mirror matches lanes.json", () => {
  const mirror = read("src/lib/litt-intelligence/brain-bridge-lanes.ts");
  for (const [lane, entry] of Object.entries(LANES.lanes)) {
    assert.match(
      mirror,
      new RegExp(`lane: "${lane}", model: "${entry.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}", enabled: ${entry.bridge_enabled}`),
      `${lane} mirror drift`,
    );
  }
});
