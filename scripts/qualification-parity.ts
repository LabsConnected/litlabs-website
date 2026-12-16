#!/usr/bin/env tsx
/**
 * Unified Environment Qualification — parity evidence CLI.
 *
 * Read-only. Fetches the public health endpoint and checks it against the
 * authoritative release SHA, required env NAMES (values never printed),
 * migration drift, and the deployment-gate state supplied by the operator
 * after verifying Railway settings. Fails closed: exit 1 on FAIL or BLOCKED.
 *
 * Usage:
 *   EXPECTED_SHA=<full sha> \
 *   HEALTH_URL=https://www.litlabs.net/api/health \
 *   AUTODEPLOY_STATE=disabled|enabled|unknown \
 *   APPLIED_MIGRATIONS=20261215160000,20261215170000 \
 *   ALLOWED_DEGRADED=terminal \
 *   pnpm tsx scripts/qualification-parity.ts
 */
import { readdirSync, existsSync } from "node:fs";
import path from "node:path";
import {
  REQUIRED_ENV_NAMES,
  checkDeploymentGate,
  checkEnvNames,
  checkHealth,
  checkMigrations,
  checkReleaseSha,
  summarize,
  type ParityCheck,
} from "../src/lib/qualification/parity";

async function main(): Promise<void> {
  const healthUrl = process.env.HEALTH_URL ?? "https://www.litlabs.net/api/health";
  const checks: ParityCheck[] = [];

  let health: {
    status?: string;
    commit?: string;
    checks?: Record<string, { status?: string; detail?: string }>;
  } | null = null;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(15_000) });
    health = (await res.json()) as typeof health;
  } catch (error) {
    checks.push({
      id: "health-fetch",
      verdict: "BLOCKED",
      detail: `Health fetch failed: ${error instanceof Error ? error.message : "unknown error"}`,
    });
  }

  if (health) {
    checks.push(
      checkReleaseSha({
        expectedSha: process.env.EXPECTED_SHA,
        healthCommit: health.commit,
        healthBuildDetail: health.checks?.build?.detail,
      }),
    );
    checks.push(
      checkHealth({
        status: health.status,
        checks: health.checks,
        allowedDegraded: (process.env.ALLOWED_DEGRADED ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      }),
    );
  }

  const autodeploy = process.env.AUTODEPLOY_STATE;
  checks.push(
    checkDeploymentGate({
      autodeploy:
        autodeploy === "disabled" || autodeploy === "enabled" ? autodeploy : "unknown",
      approvalRequired: process.env.DEPLOY_APPROVAL_REQUIRED === "true",
    }),
  );

  // Env names only — presence, never values, in evidence.
  const present: Record<string, string | undefined> = {};
  for (const name of [...REQUIRED_ENV_NAMES.cloud, ...REQUIRED_ENV_NAMES.byok]) {
    present[name] = process.env[name] ? "present" : undefined;
  }
  checks.push(
    checkEnvNames({
      required: [...REQUIRED_ENV_NAMES.cloud, ...REQUIRED_ENV_NAMES.byok],
      present,
    }),
  );

  const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
  const repoMigrations = existsSync(migrationsDir)
    ? readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .map((f) => f.replace(/\.sql$/, ""))
        .sort()
    : [];
  const applied = process.env.APPLIED_MIGRATIONS
    ? process.env.APPLIED_MIGRATIONS.split(",").map((s) => s.trim()).filter(Boolean)
    : null;
  checks.push(checkMigrations({ repoMigrations, appliedMigrations: applied }));

  const report = summarize(checks);
  console.log(JSON.stringify({ healthUrl, ...report }, null, 2));
  process.exit(report.verdict === "PASS" ? 0 : 1);
}

void main();
