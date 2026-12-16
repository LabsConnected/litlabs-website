/**
 * Unified Environment Qualification — parity rules.
 *
 * Pure, fail-closed checks shared by the qualification CLI
 * (scripts/qualification-parity.ts) and unit tests. Evidence produced from
 * these rules contains names, SHAs, and statuses only — never secret values.
 */

export type ParityVerdict = "PASS" | "FAIL" | "BLOCKED";

export interface ParityCheck {
  id: string;
  verdict: ParityVerdict;
  detail: string;
}

export interface ParityReport {
  generatedAt: string;
  verdict: ParityVerdict;
  checks: ParityCheck[];
}

const FULL_SHA = /^[0-9a-f]{40}$/i;
const SHORT_SHA = /^[0-9a-f]{7,39}$/i;

export function isSha(value: string | undefined | null): value is string {
  return typeof value === "string" && (FULL_SHA.test(value) || SHORT_SHA.test(value));
}

/** Two SHAs match when one is a prefix of the other (health reports short). */
export function shaMatches(expected: string, actual: string): boolean {
  const e = expected.toLowerCase();
  const a = actual.toLowerCase();
  if (!isSha(e) || !isSha(a)) return false;
  return e.startsWith(a) || a.startsWith(e);
}

export function checkReleaseSha(input: {
  expectedSha?: string | null;
  healthCommit?: string | null;
  healthBuildDetail?: string | null;
}): ParityCheck {
  const { expectedSha, healthCommit, healthBuildDetail } = input;
  if (!expectedSha || !isSha(expectedSha)) {
    return {
      id: "release-sha",
      verdict: "BLOCKED",
      detail: "No authoritative expected SHA supplied; refusing to guess.",
    };
  }
  const actual = healthBuildDetail ?? healthCommit ?? null;
  if (!actual || !isSha(actual)) {
    return {
      id: "release-sha",
      verdict: "BLOCKED",
      detail: `Health endpoint did not report a commit SHA (expected ${expectedSha}).`,
    };
  }
  return shaMatches(expectedSha, actual)
    ? { id: "release-sha", verdict: "PASS", detail: `Live commit ${actual} matches authoritative SHA ${expectedSha}.` }
    : { id: "release-sha", verdict: "FAIL", detail: `Live commit ${actual} does not match authoritative SHA ${expectedSha}.` };
}

/** Names only. A present-but-empty value counts as missing. */
export function checkEnvNames(input: {
  required: string[];
  present: Record<string, string | undefined>;
}): ParityCheck {
  const missing = input.required.filter((name) => {
    const value = input.present[name];
    return value === undefined || value.trim() === "";
  });
  return missing.length === 0
    ? { id: "env-names", verdict: "PASS", detail: `All ${input.required.length} required env names present (values not read into evidence).` }
    : { id: "env-names", verdict: "FAIL", detail: `Missing env names: ${missing.join(", ")}.` };
}

/**
 * Migrations present in the repo but not in the applied list are drift.
 * Applied-but-unknown migrations are also drift (database ahead of code).
 */
export function checkMigrations(input: {
  repoMigrations: string[];
  appliedMigrations?: string[] | null;
}): ParityCheck {
  if (!input.appliedMigrations) {
    return {
      id: "migrations",
      verdict: "BLOCKED",
      detail: "Applied-migration list not supplied; database parity unproven.",
    };
  }
  const applied = new Set(input.appliedMigrations);
  const repo = new Set(input.repoMigrations);
  const unapplied = input.repoMigrations.filter((m) => !applied.has(m));
  const unknown = input.appliedMigrations.filter((m) => !repo.has(m));
  if (unapplied.length === 0 && unknown.length === 0) {
    return { id: "migrations", verdict: "PASS", detail: `${repo.size} repo migrations all applied, none unknown.` };
  }
  const parts: string[] = [];
  if (unapplied.length) parts.push(`in repo, not applied: ${unapplied.join(", ")}`);
  if (unknown.length) parts.push(`applied, not in repo: ${unknown.join(", ")}`);
  return { id: "migrations", verdict: "FAIL", detail: `Migration drift — ${parts.join("; ")}.` };
}

/**
 * The deployment gate is real only when autodeploy is verifiably disabled
 * (or an approval environment verifiably blocks it). Unknown = BLOCKED,
 * never assumed safe. This is the root-cause check for merge = deploy.
 */
export function checkDeploymentGate(input: {
  autodeploy?: "enabled" | "disabled" | "unknown";
  approvalRequired?: boolean | null;
}): ParityCheck {
  if (input.autodeploy === "disabled") {
    return { id: "deployment-gate", verdict: "PASS", detail: "Railway GitHub autodeploy disabled; deploys are manual and approval-gated." };
  }
  if (input.autodeploy === "enabled" && input.approvalRequired === true) {
    return { id: "deployment-gate", verdict: "PASS", detail: "Autodeploy enabled but an approval gate verifiably blocks production deploys." };
  }
  if (input.autodeploy === "enabled") {
    return { id: "deployment-gate", verdict: "FAIL", detail: "Railway GitHub autodeploy enabled with no approval gate: merging to main deploys production." };
  }
  return { id: "deployment-gate", verdict: "BLOCKED", detail: "Autodeploy state not verified; gate unproven." };
}

export function checkHealth(input: {
  status?: string | null;
  checks?: Record<string, { status?: string }> | null;
  /** Checks allowed to be degraded by explicit decision (e.g. slept terminal). */
  allowedDegraded?: string[];
}): ParityCheck {
  if (!input.checks) {
    return { id: "health", verdict: "BLOCKED", detail: "Health payload missing checks." };
  }
  const allowed = new Set(input.allowedDegraded ?? []);
  const bad = Object.entries(input.checks)
    .filter(([name, c]) => c.status !== "ok" && !allowed.has(name))
    .map(([name, c]) => `${name}=${c.status ?? "unknown"}`);
  const waived = Object.entries(input.checks)
    .filter(([name, c]) => c.status !== "ok" && allowed.has(name))
    .map(([name]) => name);
  if (bad.length) {
    return { id: "health", verdict: "FAIL", detail: `Unhealthy checks: ${bad.join(", ")}.` };
  }
  return {
    id: "health",
    verdict: "PASS",
    detail: waived.length
      ? `All checks ok except explicitly waived: ${waived.join(", ")}.`
      : "All health checks ok.",
  };
}

export function summarize(checks: ParityCheck[], now = new Date()): ParityReport {
  const verdict: ParityVerdict = checks.some((c) => c.verdict === "FAIL")
    ? "FAIL"
    : checks.some((c) => c.verdict === "BLOCKED")
      ? "BLOCKED"
      : "PASS";
  return { generatedAt: now.toISOString(), verdict, checks };
}

/** Required env names per surface. Names only — values never enter evidence. */
export const REQUIRED_ENV_NAMES = {
  cloud: [
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "GROQ_API_KEY",
    "GEMINI_API_KEY",
  ],
  byok: ["BYOK_CREDENTIAL_ENCRYPTION_KEY"],
} as const;
