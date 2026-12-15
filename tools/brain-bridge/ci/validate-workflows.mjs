#!/usr/bin/env node
/**
 * Validates the two Brain Bridge n8n workflows without importing them.
 *
 * Checks JSON parses, every connection points at a real node, node ids are
 * unique, the workflow is inactive (no automatic activation), and no literal
 * credential appears in the workflow. Read-only; exits 1 on any problem.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");

export const BRIDGE_WORKFLOWS = ["09-brain-connection-proof.json", "10-agent-dispatch.json"];

export function validateWorkflowFiles(root = ROOT) {
  const dir = join(root, "n8n", "workflows");
  const problems = [];
  const checked = [];

  for (const file of BRIDGE_WORKFLOWS) {
    let workflow;
    try {
      workflow = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch (error) {
      problems.push(`${file}: ${error.message}`);
      continue;
    }
    checked.push(file);

    if (workflow.active !== false) {
      problems.push(`${file}: must be inactive (active=${JSON.stringify(workflow.active)})`);
    }
    if (!Array.isArray(workflow.nodes) || workflow.nodes.length === 0) {
      problems.push(`${file}: nodes missing`);
      continue;
    }

    const ids = new Set();
    const names = new Set();
    for (const node of workflow.nodes) {
      if (!node.id || !node.name) problems.push(`${file}: node without id/name`);
      if (ids.has(node.id)) problems.push(`${file}: duplicate node id ${node.id}`);
      ids.add(node.id);
      names.add(node.name);
    }

    const connections = workflow.connections ?? {};
    for (const [source, outputs] of Object.entries(connections)) {
      if (!names.has(source)) problems.push(`${file}: connection from unknown node ${source}`);
      for (const groups of Object.values(outputs ?? {})) {
        for (const group of Array.isArray(groups) ? groups : []) {
          for (const target of Array.isArray(group) ? group : []) {
            if (!target?.node) continue;
            if (!names.has(target.node)) {
              problems.push(`${file}: connection to unknown node ${target.node}`);
            }
          }
        }
      }
    }

    const serialized = JSON.stringify(workflow);
    if (/client_secret["']?\s*:\s*["'][A-Za-z0-9_-]{16,}/i.test(serialized)) {
      problems.push(`${file}: literal client_secret found`);
    }
    if (/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/.test(serialized)) {
      problems.push(`${file}: literal JWT found`);
    }
  }

  return { ok: problems.length === 0, problems, checked };
}

function main() {
  const result = validateWorkflowFiles();
  if (!result.ok) {
    console.error("n8n workflow validation FAILED:");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`n8n workflow validation PASSED (${result.checked.join(", ")}; inactive, graph-consistent).`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main();
}
