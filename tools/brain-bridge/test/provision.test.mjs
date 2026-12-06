import test from "node:test";
import assert from "node:assert/strict";
import { runProvision } from "../cloudflare/provision.mjs";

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
