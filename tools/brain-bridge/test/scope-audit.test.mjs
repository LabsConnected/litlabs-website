import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditOperations, permissionFor, PERMISSIONS } from "../lib/scopes.mjs";
import { runProvision } from "../cloudflare/provision.mjs";

const ZONE = { id: "zone-1", name: "litlabs.net", plan: { name: "Free Website" } };

function fixture() {
  const calls = [];
  let sequence = 0;
  const api = {
    verifyToken: async () => ({ ok: true, result: { status: "active" }, errors: [] }),
    get: async (path) => {
      calls.push({ method: "GET", path });
      if (path.startsWith("/zones?name=")) return { ok: true, result: [ZONE], errors: [] };
      if (path.includes("/access/organizations")) {
        return { ok: true, result: { auth_domain: "team.example" }, errors: [] };
      }
      if (path.includes("/dns_records")) return { ok: true, result: [], errors: [] };
      if (path.includes("/access/apps")) return { ok: true, result: [], errors: [] };
      if (path.includes("/service_tokens")) return { ok: true, result: [], errors: [] };
      return { ok: true, result: [], errors: [] };
    },
    post: async (path) => {
      calls.push({ method: "POST", path });
      sequence += 1;
      return {
        ok: true,
        result: { id: `created-${sequence}`, aud: `aud-${sequence}`, client_id: "cid", client_secret: "fixture-secret" },
        errors: [],
      };
    },
    delete: async (path) => {
      calls.push({ method: "DELETE", path });
      return { ok: true, result: {}, errors: [] };
    },
  };
  const cli = {
    tunnelList: () => [{ id: "tunnel-1", name: "litt-brain" }],
    tunnelCreate: () => ({ id: "tunnel-1", output: "" }),
    tunnelToken: () => "fixture-token",
  };
  return { calls, api, cli };
}

test("every provisioner API operation maps to a known permission", async () => {
  const { calls, api, cli } = fixture();
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-scope-"));
  const result = await runProvision({
    config: {
      hostname: "brain.litlabs.net",
      tunnelName: "litt-brain",
      zoneName: "litlabs.net",
      accountId: "acc-1",
      accessAud: null,
      home,
      apply: true,
      acceptFreeTier: true,
      skipAccess: false,
      verify: false,
    },
    api,
    cli,
    log: () => {},
  });
  assert.equal(result.status, "ok", JSON.stringify(result.steps));

  const audit = auditOperations(calls);
  assert.deepEqual(audit.unmapped, []);
  assert.deepEqual(audit.required, [
    PERMISSIONS.ACCESS_APPS_EDIT,
    PERMISSIONS.ACCESS_ORG_READ,
    PERMISSIONS.ACCESS_TOKENS_EDIT,
    PERMISSIONS.DNS_EDIT,
    PERMISSIONS.ZONE_READ,
  ].sort());
});

test("account listing needs Account Settings:Read only when --account is omitted", () => {
  assert.equal(permissionFor("GET", "/accounts"), PERMISSIONS.ACCOUNT_READ);
  assert.equal(permissionFor("GET", "/accounts/acc-1/access/apps"), PERMISSIONS.ACCESS_APPS_EDIT);
});

test("unmapped operations are reported instead of silently allowed", () => {
  const audit = auditOperations([
    { method: "POST", path: "/accounts/acc-1/access/apps/app-1/policies" },
    { method: "POST", path: "/zones/zone-1/dns_records" },
    { method: "GET", path: "/zones/zone-1/settings" },
  ]);
  assert.deepEqual(audit.unmapped, ["GET /zones/zone-1/settings"]);
  assert.deepEqual(audit.required, [PERMISSIONS.ACCESS_APPS_EDIT, PERMISSIONS.DNS_EDIT].sort());
});

test("token self-verification needs no zone or account permission", () => {
  assert.equal(permissionFor("GET", "/user/tokens/verify"), null);
});

test("scope map covers reads and deletes with the same Edit permission", () => {
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal(permissionFor(method, "/zones/zone-1/dns_records/rec-1"), PERMISSIONS.DNS_EDIT);
    assert.equal(
      permissionFor(method, "/accounts/acc-1/access/service_tokens/tok-1"),
      PERMISSIONS.ACCESS_TOKENS_EDIT,
    );
  }
});
