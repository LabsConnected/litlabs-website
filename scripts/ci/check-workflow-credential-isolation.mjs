#!/usr/bin/env node
// Static guard for Railway credential isolation across all workflows.
// Fails if any workflow reintroduces the patterns behind the 2026-12-02
// incidents: shared repo-level deploy credentials, account-token fallback,
// missing environment binding, or secret-value printing via `railway variables`.
//
// Run: node scripts/ci/check-workflow-credential-isolation.mjs

import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wfDir = join(root, '.github', 'workflows');

// Workflows that execute Railway deploy/variable commands must satisfy ALL rules.
const DEPLOY_WORKFLOWS = new Set([
  'staging-deploy.yml',
  'staging-deploy-terminal.yml',
  'deploy-terminal.yml',
]);

// Workflows allowed to reference Railway secrets at all (deploy + diagnostic).
const RAILWAY_SECRET_WORKFLOWS = new Set([
  ...DEPLOY_WORKFLOWS,
  'railway-scope-diagnostic.yml',
]);

const violations = [];
const files = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f));

for (const file of files) {
  const path = join(wfDir, file);
  // Strip full-line comments so documentation mentioning commands
  // (e.g. "`railway variables` renders secret values") isn't flagged.
  const text = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const isDeploy = DEPLOY_WORKFLOWS.has(file);
  const usesRailwaySecrets = /secrets\.RAILWAY_(API_)?TOKEN/.test(text);

  // Rule 1: `railway variables` prints secret VALUES — never allowed raw.
  // Names-only form (`--json | jq keys`) is permitted only in the diagnostic.
  if (/railway\s+variables(?![^\n]*\|\s*jq[^\n]*keys)/.test(text)) {
    violations.push(`${file}: 'railway variables' output must be piped through a names-only filter (jq keys)`);
  }

  // Rule 2: Railway secrets may only appear in allowlisted workflows.
  if (usesRailwaySecrets && !RAILWAY_SECRET_WORKFLOWS.has(file)) {
    violations.push(`${file}: references RAILWAY_* secrets but is not an approved Railway workflow`);
  }

  if (!isDeploy) continue;

  // Rule 3: deploy workflows must bind to a GitHub Environment.
  if (!/^\s+environment:\s*(staging|production)\s*$/m.test(text)) {
    violations.push(`${file}: deploy job missing 'environment: staging|production' binding`);
  }

  // Rule 4: no account/workspace-token fallback in deploy workflows.
  if (/secrets\.RAILWAY_API_TOKEN/.test(text)) {
    violations.push(`${file}: RAILWAY_API_TOKEN account-token fallback is forbidden in deploy workflows`);
  }

  // Rule 5: must verify token identity before deploy commands.
  if (!/assert-railway-token-identity\.sh/.test(text)) {
    violations.push(`${file}: missing token environment-identity verification step`);
  }

  // Rule 6: deploy workflows must fail closed on missing token (no warn+skip).
  if (/has_token=false|Skipping deployment/.test(text)) {
    violations.push(`${file}: warn-and-skip credential gate is forbidden — fail closed`);
  }
}

// Rule 7: the assert script itself must exist and be referenced.
try {
  readFileSync(join(root, 'scripts', 'ci', 'assert-railway-token-identity.sh'), 'utf8');
} catch {
  violations.push('scripts/ci/assert-railway-token-identity.sh missing');
}

if (violations.length > 0) {
  console.error('Credential isolation guard FAILED:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`Credential isolation guard OK (${files.length} workflows scanned).`);
