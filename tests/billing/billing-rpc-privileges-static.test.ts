// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Static companion to billing-rpc-privileges.test.ts.
 *
 * The DB-backed suite only runs when SUPABASE_DB_URL/DATABASE_URL is
 * set, and no CI job sets either — so the SECURITY DEFINER lockdown
 * had zero executed coverage (reviewed 2026-12-29). This suite runs
 * everywhere and pins the migration-level contract the DB suite
 * verifies against a live database:
 *
 *   - every protected billing RPC is revoked from PUBLIC/anon/
 *     authenticated by some migration (explicitly, or via the
 *     20261118231844 lockdown migration's protected_names array,
 *     which revokes dynamically), and
 *   - no migration grants EXECUTE on any function to PUBLIC, anon,
 *     or authenticated (Postgres grants EXECUTE to PUBLIC by default
 *     at CREATE FUNCTION time, so a missing revoke is an open RPC).
 *
 * This does not replace the live-DB suite: only that one proves the
 * deployed database actually matches the migrations.
 */
const protectedNames = [
  "adjust_wallet_balance", "charge_credits", "reserve_credits", "refund_credits",
  "grant_credits", "debit_credits", "get_user_balances",
  "get_available_balance", "reserve_bits", "settle_bits", "release_bits",
  "allocate_ledger_debit",
  "expire_stale_reservations", "create_pending_agent_order",
  "fulfill_agent_purchase", "refund_agent_purchase", "expire_pending_order",
];

const migrationsDir = join(process.cwd(), "supabase", "migrations");
const migrationFiles = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const migrations = migrationFiles.map((file) => ({
  file,
  sql: readFileSync(join(migrationsDir, file), "utf8"),
}));

describe("billing SECURITY DEFINER privileges (static migration contract)", () => {
  it("finds the migration history", () => {
    expect(migrationFiles.length).toBeGreaterThan(50);
  });

  it("no migration grants EXECUTE on any function to PUBLIC, anon, or authenticated", () => {
    const offenders: string[] = [];
    const grantToApiRole =
      /grant\s+(?:execute|all)\s+on\s+function\b[^;]*?\bto\s+(?:public|anon|authenticated)\b/i;
    for (const { file, sql } of migrations) {
      if (grantToApiRole.test(sql)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it.each(protectedNames)(
    "%s is revoked from PUBLIC/anon/authenticated by a migration",
    (name) => {
      const explicitRevoke = new RegExp(
        `revoke\\s+all\\s+on\\s+function\\s+(?:public\\.)?${name}\\s*\\([^;]*?\\bfrom\\b[^;]*?\\b(?:public|anon|authenticated)\\b`,
        "i",
      );
      const inLockdownArray = migrations.some(
        ({ file, sql }) =>
          file.includes("billing_rpc_service_role_only") &&
          sql.includes(`'${name}'`) &&
          /REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated/i.test(sql),
      );
      const explicit = migrations.some(({ sql }) => explicitRevoke.test(sql));
      expect(
        explicit || inLockdownArray,
        `${name}: no migration revokes EXECUTE from PUBLIC/anon/authenticated`,
      ).toBe(true);
    },
  );

  it("the lockdown migration also revokes TRUNCATE on protected tables from API roles", () => {
    const lockdown = migrations.find(({ file }) =>
      file.includes("billing_rpc_service_role_only"),
    );
    expect(lockdown, "lockdown migration missing").toBeTruthy();
    expect(lockdown!.sql).toMatch(/REVOKE[^;]*TRUNCATE/i);
  });
});
