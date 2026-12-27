import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/20261227180000_user_connections_netlify_provider.sql"),
  "utf8",
);

describe("user_connections Netlify provider migration", () => {
  it("allows netlify while preserving every prior provider", () => {
    for (const p of ["google","microsoft","github","meta","slack","notion","dropbox","netlify"]) {
      expect(sql).toContain(`'${p}'`);
    }
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS user_connections_provider_check/);
    expect(sql).toMatch(/ADD CONSTRAINT user_connections_provider_check/);
  });
  it("allows revoked status while preserving every prior status", () => {
    for (const s of ["connected","degraded","expired","missing_permission","disconnected","revoked"]) {
      expect(sql).toContain(`'${s}'`);
    }
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS user_connections_status_check/);
    expect(sql).toMatch(/ADD CONSTRAINT user_connections_status_check/);
  });
});
