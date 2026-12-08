import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProvision, runRollback, verifyAccessConfig } from "../cloudflare/provision.mjs";

const ZONE = {
  id: "zone-1",
  name: "litlabs.net",
  plan: { name: "Free Website" },
};

function makeApi(overrides = {}) {
  const calls = [];
  const api = {
    calls,
    verifyToken: async () => ({ ok: true, result: { status: "active" }, errors: [] }),
    get: async (path) => {
      calls.push({ method: "GET", path });
      if (path.startsWith("/zones?name=")) return { ok: true, result: [ZONE], errors: [] };
      if (path === "/accounts") return { ok: true, result: [{ id: "acc-1", name: "acct" }], errors: [] };
      if (path.includes("/access/organizations")) return { ok: true, result: { auth_domain: "team.example" }, errors: [] };
      if (path.includes("/dns_records")) return { ok: true, result: [], errors: [] };
      if (path.includes("/access/apps")) return { ok: true, result: [], errors: [] };
      if (path.includes("/access/service_tokens")) return { ok: true, result: [], errors: [] };
      return { ok: true, result: [], errors: [] };
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body });
      return { ok: true, result: { id: "created-1", aud: "aud-1", client_id: "cid", client_secret: "SUPER-SECRET" }, errors: [] };
    },
  };
  return Object.assign(api, overrides);
}

function makeCli({ tunnels = [], createId = "tunnel-1", token = "TUNNEL-TOKEN" } = {}) {
  const calls = [];
  return {
    calls,
    tunnelList: () => tunnels,
    tunnelCreate: (name) => {
      calls.push({ op: "create", name });
      return { id: createId, output: "" };
    },
    tunnelToken: (name) => {
      calls.push({ op: "token", name });
      return token;
    },
  };
}

const BASE = {
  hostname: "brain.litlabs.net",
  tunnelName: "litt-brain",
  zoneName: "litlabs.net",
  accountId: null,
  accessAud: null,
  home: "C:\\tmp\\brain-bridge",
  apply: false,
  acceptFreeTier: false,
  skipAccess: false,
};

test("dry run creates nothing and writes nothing", async () => {
  const api = makeApi();
  const cli = makeCli();
  const writes = [];
  const result = await runProvision({
    config: { ...BASE },
    api,
    cli,
    fs: { writeSecret: (path) => writes.push(path) },
    log: () => {},
  });
  assert.equal(result.status, "planned");
  assert.equal(api.calls.some((c) => c.method === "POST"), false);
  assert.equal(cli.calls.length, 0);
  assert.equal(writes.length, 0);
});

test("apply reuses an existing tunnel, app and policy without creating duplicates", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) return { ok: true, result: [ZONE], errors: [] };
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/access/organizations")) return { ok: true, result: {}, errors: [] };
    if (path.includes("/dns_records"))
      return {
        ok: true,
        result: [
          {
            name: "brain.litlabs.net",
            type: "CNAME",
            content: "tunnel-1.cfargotunnel.com",
            proxied: true,
          },
        ],
        errors: [],
      };
    if (path.includes("/policies"))
      return {
        ok: true,
        result: [{ decision: "non_identity", include: [{ service_token: { token_id: "tok-1" } }] }],
        errors: [],
      };
    if (path.includes("/access/apps")) return { ok: true, result: [{ id: "app-1", domain: "brain.litlabs.net", aud: "aud-1" }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const cli = makeCli({ tunnels: [{ id: "tunnel-1", name: "litt-brain" }] });
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api,
    cli,
    fs: { writeSecret: () => {} },
    log: () => {},
  });
  assert.equal(result.status, "ok");
  assert.equal(api.calls.filter((c) => c.method === "POST").length, 0, JSON.stringify(api.calls));
  assert.equal(cli.calls.some((c) => c.op === "create"), false);
});

test("creates missing objects exactly once on apply", async () => {
  const api = makeApi();
  const cli = makeCli();
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api,
    cli,
    fs: { writeSecret: () => {} },
    log: () => {},
  });
  assert.equal(result.status, "ok");
  assert.equal(cli.calls.filter((c) => c.op === "create").length, 1);
  const posts = api.calls.filter((c) => c.method === "POST").map((c) => c.path);
  assert.ok(posts.some((p) => p.includes("/dns_records")));
  assert.ok(posts.some((p) => p.includes("/access/apps")));
  assert.ok(posts.some((p) => p.includes("/policies")));
});

test("does not overwrite a conflicting DNS record", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) return { ok: true, result: [ZONE], errors: [] };
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/access/organizations")) return { ok: true, result: {}, errors: [] };
    if (path.includes("/dns_records"))
      return { ok: true, result: [{ name: "brain.litlabs.net", type: "A", content: "1.2.3.4", proxied: true }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api,
    cli: makeCli({ tunnels: [{ id: "tunnel-1", name: "litt-brain" }] }),
    fs: { writeSecret: () => {} },
    log: () => {},
  });
  assert.equal(result.steps.find((s) => s.step === "dns").status, "conflict");
  assert.equal(api.calls.some((c) => c.method === "POST" && c.path.includes("/dns_records")), false);
});

test("blocks when the token cannot read DNS/Access and reports owner actions", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) return { ok: true, result: [ZONE], errors: [] };
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    return { ok: false, status: 403, result: null, errors: [{ message: "Authentication error" }] };
  };
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api,
    cli: makeCli(),
    fs: { writeSecret: () => {} },
    log: () => {},
  });
  assert.equal(result.status, "blocked");
  assert.ok(result.ownerActions.some((a) => /DNS/i.test(a)));
  assert.ok(result.ownerActions.some((a) => /Access/i.test(a)));
});

test("refuses a non-free zone", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) {
      return { ok: true, result: [{ id: "zone-1", plan: { name: "Pro Business" } }], errors: [] };
    }
    return { ok: true, result: [], errors: [] };
  };
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api,
    cli: makeCli(),
    fs: { writeSecret: () => {} },
    log: () => {},
  });
  assert.equal(result.status, "error");
});

test("verification passes only with service-auth policy and an authenticated edge", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/policies"))
      return { ok: true, result: [{ decision: "non_identity", include: [{ service_token: { token_id: "tok-1" } }] }], errors: [] };
    if (path.includes("/access/apps")) return { ok: true, result: [{ id: "app-1", domain: "brain.litlabs.net" }], errors: [] };
    if (path.includes("/service_tokens")) return { ok: true, result: [{ id: "tok-1", name: "n8n-brain-bridge" }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await verifyAccessConfig({
    config: { hostname: "brain.litlabs.net", accountId: "acc-1" },
    api,
    fetchImpl: async () => ({ status: 401 }),
    // The local-edge probe must not depend on whatever happens to be listening
    // on the host's 11435 port. 401 is the expected authenticated-proxy answer.
    localFetchImpl: async () => ({ status: 401 }),
  });
  assert.equal(result.ok, true, JSON.stringify(result.steps));
});

test("verification fails when a bypass policy exists", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/policies")) return { ok: true, result: [{ decision: "allow" }], errors: [] };
    if (path.includes("/access/apps")) return { ok: true, result: [{ id: "app-1", domain: "brain.litlabs.net" }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await verifyAccessConfig({
    config: { hostname: "brain.litlabs.net", accountId: "acc-1" },
    api,
    fetchImpl: async () => ({ status: 401 }),
  });
  assert.equal(result.ok, false);
  assert.ok(result.ownerActions.some((action) => /bypass/i.test(action)));
});

test("verification fails when the public hostname answers 200 without auth", async () => {
  const api = makeApi();
  api.get = async (path) => {
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/policies"))
      return { ok: true, result: [{ decision: "non_identity", include: [{ service_token: { token_id: "tok-1" } }] }], errors: [] };
    if (path.includes("/access/apps")) return { ok: true, result: [{ id: "app-1", domain: "brain.litlabs.net" }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await verifyAccessConfig({
    config: { hostname: "brain.litlabs.net", accountId: "acc-1" },
    api,
    fetchImpl: async () => ({ status: 200 }),
  });
  assert.equal(result.ok, false);
  assert.ok(result.ownerActions.some((action) => /CRITICAL/.test(action)));
});

function rollbackFixture() {
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-rb-"));
  mkdirSync(join(home, "cloudflared"), { recursive: true });
  mkdirSync(join(home, "cloudflare"), { recursive: true });
  writeFileSync(join(home, "cloudflared", "config.yml"), "x");
  writeFileSync(join(home, "cloudflared", "tunnel.token"), "x");
  writeFileSync(join(home, "health.json"), "{}");

  const calls = [];
  const api = {
    calls,
    get: async (path) => {
      calls.push({ method: "GET", path });
      if (path.startsWith("/zones?name=")) return { ok: true, result: [{ id: "zone-1" }], errors: [] };
      if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
      if (path.includes("/dns_records"))
        return {
          ok: true,
          result: [
            { id: "rec-1", name: "brain.litlabs.net", type: "CNAME", content: "t1.cfargotunnel.com", comment: "LiTT Brain Bridge (loopback proxy origin)" },
          ],
          errors: [],
        };
      if (path.includes("/access/apps"))
        return { ok: true, result: [{ id: "app-1", name: "LiTT Brain Bridge", domain: "brain.litlabs.net" }, { id: "app-2", name: "Other", domain: "other.litlabs.net" }], errors: [] };
      if (path.includes("/service_tokens"))
        return { ok: true, result: [{ id: "tok-1", name: "n8n-brain-bridge" }, { id: "tok-2", name: "unrelated" }], errors: [] };
      return { ok: true, result: [], errors: [] };
    },
    delete: async (path) => {
      calls.push({ method: "DELETE", path });
      return { ok: true, result: {}, errors: [] };
    },
    post: async () => ({ ok: true, result: {}, errors: [] }),
    verifyToken: async () => ({ ok: true, result: {}, errors: [] }),
  };

  const removed = [];
  const cli = {
    deleted: [],
    tunnelList: () => [{ id: "t1", name: "litt-brain" }, { id: "t2", name: "litlabs-tunnel" }],
    tunnelDelete: (name) => cli.deleted.push(name),
  };
  const config = { hostname: "brain.litlabs.net", zoneName: "litlabs.net", tunnelName: "litt-brain", home, accountId: "acc-1", apply: false };
  return { home, api, cli, removed, config };
}

test("rollback dry run deletes nothing and never touches shared infrastructure", async () => {
  const { api, cli, removed, config } = rollbackFixture();
  const result = await runRollback({ config, api, cli, fs: { remove: (file) => removed.push(file) }, log: () => {} });
  assert.equal(result.status, "planned");
  assert.equal(api.calls.some((call) => call.method === "DELETE"), false);
  assert.equal(cli.deleted.length, 0);
  assert.equal(removed.length, 0);
});

test("rollback deletes only bridge-owned objects", async () => {
  const { api, cli, removed, config } = rollbackFixture();
  const result = await runRollback({ config: { ...config, apply: true }, api, cli, fs: { remove: (file) => removed.push(file) }, log: () => {} });
  assert.equal(result.status, "ok");
  const deletes = api.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
  assert.ok(deletes.some((path) => path.includes("dns_records/rec-1")));
  assert.ok(deletes.some((path) => path.includes("access/apps/app-1")));
  assert.ok(deletes.some((path) => path.includes("service_tokens/tok-1")));
  assert.equal(deletes.some((path) => path.includes("app-2")), false);
  assert.equal(deletes.some((path) => path.includes("tok-2")), false);
  assert.deepEqual(cli.deleted, ["litt-brain"]);
  assert.ok(removed.some((file) => file.endsWith("config.yml")));
});

test("rollback leaves a shared tunnel and foreign DNS record untouched", async () => {
  const { api, cli } = rollbackFixture();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) return { ok: true, result: [{ id: "zone-1" }], errors: [] };
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/dns_records"))
      return { ok: true, result: [{ id: "rec-9", name: "brain.litlabs.net", type: "A", content: "1.2.3.4", comment: "manual" }], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await runRollback({
    config: { hostname: "brain.litlabs.net", zoneName: "litlabs.net", tunnelName: "litlabs-tunnel", home: mkdtempSync(join(tmpdir(), "brain-bridge-rb2-")), accountId: "acc-1", apply: true },
    api,
    cli,
    fs: { remove: () => {} },
    log: () => {},
  });
  assert.equal(api.calls.some((call) => call.method === "DELETE" && call.path.includes("rec-9")), false);
  assert.equal(cli.deleted.length, 0);
  assert.equal(result.steps.find((step) => step.step === "dns").status, "skipped");
  assert.equal(result.steps.find((step) => step.step === "tunnel").status, "skipped");
});

test("rollback skips an app with the bridge name on a different hostname", async () => {
  const { api, cli } = rollbackFixture();
  api.get = async (path) => {
    if (path.startsWith("/zones?name=")) return { ok: true, result: [{ id: "zone-1" }], errors: [] };
    if (path === "/accounts") return { ok: true, result: [{ id: "acc-1" }], errors: [] };
    if (path.includes("/dns_records")) return { ok: true, result: [], errors: [] };
    if (path.includes("/access/apps"))
      return {
        ok: true,
        result: [{ id: "app-1", name: "LiTT Brain Bridge", domain: "other.litlabs.net" }],
        errors: [],
      };
    if (path.includes("/service_tokens")) return { ok: true, result: [], errors: [] };
    return { ok: true, result: [], errors: [] };
  };
  const result = await runRollback({
    config: {
      hostname: "brain.litlabs.net",
      zoneName: "litlabs.net",
      tunnelName: "litt-brain",
      home: mkdtempSync(join(tmpdir(), "brain-bridge-rb3-")),
      accountId: "acc-1",
      apply: true,
    },
    api,
    cli,
    fs: { remove: () => {} },
    log: () => {},
  });
  assert.equal(api.calls.some((call) => call.method === "DELETE" && call.path.includes("app-1")), false);
  assert.equal(result.steps.find((step) => step.step === "access_app").status, "pass");
});

test("never logs the service-token secret or tunnel token", async () => {
  const logged = [];
  const result = await runProvision({
    config: { ...BASE, apply: true, acceptFreeTier: true },
    api: makeApi(),
    cli: makeCli(),
    fs: { writeSecret: () => {} },
    log: (event) => logged.push(JSON.stringify(event)),
  });
  assert.equal(result.status, "ok");
  const text = logged.join("\n");
  assert.equal(text.includes("SUPER-SECRET"), false);
  assert.equal(text.includes("TUNNEL-TOKEN"), false);
});
