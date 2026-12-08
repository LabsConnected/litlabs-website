import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyWriteProbe,
  createApi,
  describeFailure,
  isProbeSafe,
  runProvision,
  sanitizeErrors,
  verifyAccessConfig,
} from "../cloudflare/provision.mjs";

const ZONE = { id: "zone-1", name: "litlabs.net", plan: { name: "Free Website" } };
const ok = (result, status = 200) => ({ ok: true, status, result, errors: [] });
const fail = (status, code, message = "Authentication error") => ({
  ok: false,
  status,
  result: null,
  errors: [{ code, message }],
});

function backend({ apps = [], policies = [], tokens = [], dns = [], appPost, tokenPost, dnsPost } = {}) {
  const calls = [];
  const state = { apps: [...apps], policies: [...policies], tokens: [...tokens], dns: [...dns] };
  let sequence = 0;
  const api = {
    calls,
    state,
    verifyToken: async () => ok({ status: "active" }),
    get: async (path) => {
      calls.push({ method: "GET", path });
      if (path.startsWith("/zones?name=")) return ok([ZONE]);
      if (path === "/accounts") return ok([{ id: "acc-1" }]);
      if (path.includes("/dns_records")) return ok(state.dns);
      if (/\/access\/apps\/[^/]+\/policies$/.test(path)) {
        const appId = path.split("/")[5];
        return ok(state.policies.filter((policy) => policy.app === appId));
      }
      if (path.includes("/access/apps")) return ok(state.apps);
      if (path.includes("/access/service_tokens")) return ok(state.tokens);
      if (path.includes("/access/organizations")) return ok({ auth_domain: "team.example" });
      return ok([]);
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body });
      sequence += 1;
      if (path.endsWith("/dns_records")) {
        if (dnsPost) return dnsPost();
        const record = { id: `dns-${sequence}`, ...body };
        state.dns.push(record);
        return ok(record);
      }
      if (path.endsWith("/access/apps")) {
        if (appPost) return appPost();
        const app = { id: `app-${sequence}`, ...body, aud: `aud-${sequence}` };
        state.apps.push(app);
        return ok(app);
      }
      if (path.endsWith("/access/service_tokens")) {
        if (tokenPost) return tokenPost();
        const token = {
          id: `tok-${sequence}`,
          ...body,
          client_id: "client-id",
          client_secret: "SUPER-SECRET",
        };
        state.tokens.push(token);
        return ok(token);
      }
      if (/\/policies$/.test(path)) {
        const appId = path.split("/")[5];
        const policy = { id: `pol-${sequence}`, app: appId, ...body };
        state.policies.push(policy);
        return ok(policy);
      }
      return ok({});
    },
    delete: async (path) => {
      calls.push({ method: "DELETE", path });
      return ok({});
    },
  };
  return api;
}

function cliFor(existingTunnels = []) {
  const tunnels = [...existingTunnels];
  const cli = {
    creates: [],
    runs: [],
    tunnelList: () => tunnels,
    tunnelToken: () => "TUNNEL-TOKEN",
    tunnelDelete: (name) => {
      const index = tunnels.findIndex((tunnel) => tunnel.name === name);
      if (index >= 0) tunnels.splice(index, 1);
    },
  };
  cli.tunnelCreate = (name) => {
    const tunnel = { id: "tunnel-1", name };
    tunnels.push(tunnel);
    cli.creates.push(name);
    return { id: tunnel.id, output: "" };
  };
  return cli;
}

function configFor(home, overrides = {}) {
  return {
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
    ...overrides,
  };
}

test("sanitized failures report Cloudflare codes but never credentials", () => {
  const detail = describeFailure("Access app create failed", fail(403, 1010, "Bearer SECRET-TOKEN"));
  assert.match(detail, /HTTP 403/);
  assert.match(detail, /code 1010/);
  assert.equal(detail.includes("SECRET-TOKEN"), false);
  assert.deepEqual(sanitizeErrors([{ code: 10000, message: "Authentication error" }]), [
    { code: 10000, message: "Authentication error" },
  ]);
});

test("write probe distinguishes validation from denial", () => {
  assert.equal(classifyWriteProbe(fail(400, 9003, "Invalid")).status, "granted");
  assert.equal(classifyWriteProbe(fail(403, 1010, "undefined")).status, "denied");
  assert.equal(classifyWriteProbe(fail(0, null, "offline")).status, "unknown");
});

test("a probe can never create a persistent service token", async () => {
  // Cloudflare answers 201 to an empty-body POST on this endpoint and mints a
  // real credential, so it must never be probed.
  assert.equal(isProbeSafe("/accounts/acc-1/access/service_tokens"), false);
  assert.equal(isProbeSafe("/accounts/acc-1/access/apps"), true);
  assert.equal(isProbeSafe("/zones/zone-1/dns_records"), true);

  const refused = classifyWriteProbe({
    ok: false,
    status: 0,
    result: null,
    errors: [{ code: null, message: "write probe refused" }],
    refused: true,
  });
  assert.equal(refused.status, "unverified");

  const calls = [];
  const api = createApi("test-token", async (url, init) => {
    calls.push(`${init.method} ${url}`);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [] }) };
  });
  const result = await api.probeWrite("/accounts/acc-1/access/service_tokens");
  assert.equal(result.refused, true);
  assert.equal(calls.length, 0, `probe made a network call: ${calls.join(", ")}`);
});

test("diagnosis reports the token capability as unverified without creating one", async () => {
  const api = backend();
  api.calls = [];
  api.probeWrite = async (path) => {
    if (path.includes("/service_tokens")) throw new Error("probe must not touch service tokens");
    return fail(400, 9003, "Invalid");
  };
  const cli = cliFor([{ id: "f7485a46", name: "litt-brain", connections: [] }]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-diagnose-"));
  const result = await runProvision({
    config: configFor(home, { apply: false, diagnose: true }),
    api,
    cli,
    log: () => {},
  });

  assert.equal(result.status, "diagnosed");
  const tokenStep = result.steps.find((step) => step.step === "permission_access_tokens");
  assert.equal(tokenStep.status, "unverified");
  assert.match(tokenStep.detail, /persistent service token/);
  assert.equal(api.calls.some((call) => call.method === "POST" && call.path.includes("service_tokens")), false);
});

test("a missing permission blocks before any write is attempted", async () => {
  const api = backend();
  api.probeWrite = async (path) => {
    if (path.includes("/dns_records")) return fail(403, 10000);
    return fail(400, 9003, "Invalid");
  };
  const cli = cliFor([{ id: "f7485a46", name: "litt-brain", connections: [] }]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-gate-"));
  const result = await runProvision({ config: configFor(home), api, cli, log: () => {} });

  assert.equal(result.status, "blocked");
  assert.equal(api.calls.some((call) => call.method === "POST"), false, JSON.stringify(api.calls));
  assert.ok(result.ownerActions.some((action) => /Zone:DNS:Edit/.test(action)));
  assert.ok(result.ownerActions.some((action) => /1010|code 10000/.test(action)));
});

test("Access app and policy are created before the DNS record", async () => {
  const api = backend();
  const cli = cliFor([{ id: "f7485a46", name: "litt-brain", connections: [] }]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-order-"));
  const result = await runProvision({ config: configFor(home), api, cli, log: () => {} });

  assert.equal(result.status, "ok", JSON.stringify(result.steps));
  const posts = api.calls.filter((call) => call.method === "POST").map((call) => call.path);
  const appIndex = posts.findIndex((path) => path.endsWith("/access/apps"));
  const policyIndex = posts.findIndex((path) => path.endsWith("/policies"));
  const dnsIndex = posts.findIndex((path) => path.endsWith("/dns_records"));
  assert.ok(appIndex >= 0 && policyIndex >= 0 && dnsIndex >= 0, JSON.stringify(posts));
  assert.ok(appIndex < dnsIndex, "Access app must exist before DNS");
  assert.ok(policyIndex < dnsIndex, "service-auth-only policy must exist before DNS");
});

test("Access 1010 is recorded and DNS is not created", async () => {
  const api = backend({ appPost: async () => fail(403, 1010, "undefined") });
  const cli = cliFor([{ id: "f7485a46", name: "litt-brain", connections: [] }]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-1010-"));
  const result = await runProvision({ config: configFor(home), api, cli, log: () => {} });

  assert.equal(result.status, "blocked");
  const appStep = result.steps.find((step) => step.step === "access_app");
  assert.equal(appStep.status, "error");
  assert.match(appStep.detail, /code 1010/);
  const dnsStep = result.steps.find((step) => step.step === "dns");
  assert.equal(dnsStep.status, "blocked");
  assert.equal(api.calls.some((call) => call.method === "POST" && call.path.endsWith("/dns_records")), false);
});

test("a partial run persists resumable state and reuses the tunnel", async () => {
  const cli = cliFor([]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-resume-"));

  const first = await runProvision({ config: configFor(home), api: backend(), cli, log: () => {} });
  assert.equal(first.status, "ok", JSON.stringify(first.steps));
  assert.equal(cli.creates.length, 1);

  const stateFile = join(home, "provision-state.json");
  assert.equal(existsSync(stateFile), true);
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(state.tunnel.id, "tunnel-1");
  assert.equal(state.access.status, "ready");
  assert.equal(state.access.policy, "service-auth-only");
  assert.equal(state.connector.status, "stopped");
  assert.equal(JSON.stringify(state).includes("SUPER-SECRET"), false);

  const second = await runProvision({ config: configFor(home), api: backend({ apps: [], policies: [], tokens: [] }), cli, log: () => {} });
  assert.equal(second.status, "ok", JSON.stringify(second.steps));
  assert.equal(cli.creates.length, 1, "resume must not recreate the tunnel");
  assert.equal(second.steps.find((step) => step.step === "tunnel").detail.includes("reusing"), true);
});

test("ingress points at the proxy and the tunnel credentials file", async () => {
  const api = backend();
  const cli = cliFor([{ id: "f7485a46-fdfa-4396-9c19-a6618c870a82", name: "litt-brain", connections: [] }]);
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-ingress-"));
  const result = await runProvision({ config: configFor(home), api, cli, log: () => {} });

  const ingress = readFileSync(join(home, "cloudflared", "config.yml"), "utf8");
  assert.match(ingress, /service: http:\/\/127\.0\.0\.1:11435/);
  assert.match(ingress, /credentials-file: .*f7485a46-fdfa-4396-9c19-a6618c870a82\.json/);
  assert.equal(ingress.includes("11434"), false);
  assert.equal(result.steps.find((step) => step.step === "connector").status, "pending");
});

test("verification requires the local proxy to reject unauthenticated requests", async () => {
  const api = backend({
    apps: [{ id: "app-1", domain: "brain.litlabs.net" }],
    policies: [{ app: "app-1", decision: "non_identity", include: [{ service_token: { token_id: "tok-1" } }] }],
    tokens: [{ id: "tok-1", name: "n8n-brain-bridge" }],
  });

  const good = await verifyAccessConfig({
    config: { hostname: "brain.litlabs.net", accountId: "acc-1" },
    api,
    localFetchImpl: async () => ({ status: 401 }),
    fetchImpl: async () => ({ status: 302 }),
  });
  assert.equal(good.ok, true, JSON.stringify(good.steps));

  const bad = await verifyAccessConfig({
    config: { hostname: "brain.litlabs.net", accountId: "acc-1" },
    api,
    localFetchImpl: async () => ({ status: 200 }),
    fetchImpl: async () => ({ status: 302 }),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.ownerActions.some((action) => /CRITICAL/.test(action)));
});
