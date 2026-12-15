#!/usr/bin/env node
/**
 * CI trigger audit — read-only.
 *
 * Answers one question: can an automatically triggered workflow deploy or
 * provision production infrastructure? It parses every workflow's triggers,
 * permissions, secret references and deploy/provision commands, and in
 * --self-check mode fails on unsafe Brain Bridge CI configuration.
 *
 * Exit codes: 0 report/self-check passed, 1 self-check failed.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..", "..");

// Commands that mutate production infrastructure. A CI job that can run one of
// these on pull_request/push is a deployment path, even if it is "just" a CLI.
export const DEPLOY_PATTERNS = [
  [/railway\s+(up|deploy|down|redeploy)\b/i, "railway deploy"],
  [/railway\s+ssh\b/i, "railway ssh (production shell)"],
  [/wrangler\s+(deploy|publish|rollback)\b/i, "wrangler deploy"],
  [/terraform\s+(apply|destroy)\b/i, "terraform apply/destroy"],
  [/kubectl\s+(apply|delete|rollout)\b/i, "kubectl apply"],
  [/vercel\s+[^\n]*--prod\b/i, "vercel --prod"],
  [/firebase\s+deploy\b/i, "firebase deploy"],
  [/supabase\s+db\s+push\b/i, "supabase db push"],
  [/flyctl\s+deploy\b/i, "flyctl deploy"],
  [/gh\s+release\s+create\b/i, "gh release create"],
  [/aws\s+[^\n]*\b(deploy|update-service|update-stack)\b/i, "aws deploy"],
  [/provision\.mjs\s+--apply\b/i, "Cloudflare provision --apply"],
  [/--rollback\s+--yes\b/i, "Cloudflare rollback"],
  [/cloudflared\s+tunnel\s+create\b/i, "cloudflared tunnel create"],
];

// Bridge-specific mutations: these must never appear in any auto-triggered job,
// because they would create the owner-gated infrastructure without approval.
const BRIDGE_MUTATIONS = [
  [/provision\.mjs\s+--apply\b/i, "provision --apply"],
  [/cloudflared\s+tunnel\s+create\b/i, "cloudflared tunnel create"],
  [/--rollback\s+--yes\b/i, "rollback --yes"],
];

const AUTO_TRIGGERS = new Set([
  "push",
  "pull_request",
  "pull_request_target",
  "schedule",
  "workflow_run",
  "repository_dispatch",
  "issue_comment",
]);

export function parseWorkflow(text) {
  const lines = text.split(/\r?\n/);
  const triggers = new Set();

  const onIndex = lines.findIndex((line) => /^on:\s*/.test(line));
  if (onIndex >= 0) {
    const inline = lines[onIndex].replace(/^on:\s*/, "").trim();
    if (inline) {
      inline
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
        .forEach((value) => triggers.add(value));
    } else {
      // Only first-level children of `on:` are triggers. Nested keys such as
      // pull_request.paths: are configuration, not trigger names.
      let childIndent = null;
      for (let i = onIndex + 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim()) continue;
        if (!/^\s/.test(line)) break;
        const match = line.match(/^(\s+)([A-Za-z_]+):/);
        if (!match) continue;
        if (childIndent === null) childIndent = match[1].length;
        if (match[1].length === childIndent) triggers.add(match[2]);
      }
    }
  }

  const permissions = {};
  let inPermissions = false;
  for (const line of lines) {
    if (/^permissions:\s*\S+/.test(line)) {
      permissions.all = line.replace(/^permissions:\s*/, "").trim();
      inPermissions = false;
      continue;
    }
    if (/^permissions:\s*$/.test(line)) {
      inPermissions = true;
      continue;
    }
    if (!inPermissions) continue;
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      inPermissions = false;
      continue;
    }
    const match = line.match(/^\s+([\w-]+):\s*(\S+)/);
    if (match) permissions[match[1]] = match[2];
  }

  const deploy = DEPLOY_PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
  const bridgeMutations = BRIDGE_MUTATIONS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);

  return {
    triggers: [...triggers],
    autoTriggered: [...triggers].some((trigger) => AUTO_TRIGGERS.has(trigger)),
    permissions,
    writePermissions: Object.entries(permissions).filter(
      ([key, value]) => key !== "all" && value === "write",
    ),
    referencesSecrets: /\$\{\{\s*secrets\./.test(text),
    deploy,
    bridgeMutations,
  };
}

export function auditWorkflows(root = REPO_ROOT) {
  const dir = join(root, ".github", "workflows");
  const workflows = [];
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const text = readFileSync(join(dir, file), "utf8");
    workflows.push({ file, ...parseWorkflow(text) });
  }
  return workflows;
}

/** Fails on an unsafe Brain Bridge workflow and on bridge provisioning in any auto trigger. */
export function selfCheck(root = REPO_ROOT) {
  const problems = [];
  const workflows = auditWorkflows(root);
  const bridge = workflows.find((workflow) => workflow.file === "brain-bridge.yml");

  if (!bridge) {
    problems.push("brain-bridge.yml is missing");
  } else {
    const allowedTriggers = new Set(["pull_request", "workflow_dispatch"]);
    for (const trigger of bridge.triggers) {
      if (!allowedTriggers.has(trigger)) {
        problems.push(`brain-bridge.yml trigger not allowed: ${trigger}`);
      }
    }
    const write = bridge.writePermissions;
    if (write.length > 0) problems.push(`brain-bridge.yml requests write permissions: ${write.map(([k]) => k).join(", ")}`);
    if (bridge.permissions.all === undefined) {
      const keys = Object.keys(bridge.permissions);
      if (keys.length !== 1 || bridge.permissions.contents !== "read") {
        problems.push(`brain-bridge.yml permissions must be exactly contents: read (got ${JSON.stringify(bridge.permissions)})`);
      }
    } else if (bridge.permissions.all !== "read-all") {
      problems.push(`brain-bridge.yml permissions must be read-only (got ${bridge.permissions.all})`);
    }
    if (bridge.referencesSecrets) problems.push("brain-bridge.yml references secrets");
    if (bridge.deploy.length > 0) problems.push(`brain-bridge.yml contains deploy commands: ${bridge.deploy.join(", ")}`);
    if (bridge.bridgeMutations.length > 0) problems.push(`brain-bridge.yml mutates bridge infrastructure: ${bridge.bridgeMutations.join(", ")}`);
  }

  for (const workflow of workflows) {
    if (!workflow.autoTriggered) continue;
    if (workflow.bridgeMutations.length > 0) {
      problems.push(
        `${workflow.file} is auto-triggered and can provision the bridge: ${workflow.bridgeMutations.join(", ")}`,
      );
    }
  }

  return { ok: problems.length === 0, problems, workflows };
}

function main(argv) {
  const selfCheckMode = argv.includes("--self-check");
  if (selfCheckMode) {
    const result = selfCheck();
    if (!result.ok) {
      console.error("CI trigger audit FAILED:");
      for (const problem of result.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log("CI trigger audit PASSED — Brain Bridge CI is read-only and cannot provision.");
    return;
  }

  const rows = auditWorkflows().map((workflow) => ({
    file: workflow.file,
    triggers: workflow.triggers,
    auto: workflow.autoTriggered,
    secrets: workflow.referencesSecrets,
    write: workflow.writePermissions.map(([key]) => key),
    deploy: workflow.deploy,
  }));
  console.log(JSON.stringify({ workflows: rows }, null, 2));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main(process.argv.slice(2));
}
