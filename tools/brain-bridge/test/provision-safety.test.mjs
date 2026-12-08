import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProvision } from "../cloudflare/provision.mjs";

const ZONE = { id: "zone-1", name: "litlabs.net", plan: { name: "Free Website" } };
const ok = (result) => ({ ok: true, status: 200, result, errors: [] });

function statefulBackend() {
  const calls = [];
  const state = { tunnels: [], dns: [], apps: [], tokens: [], policies: [] };
  let sequence = 0;

  const api = {
    verifyToken: async () => ok({ status: "active" }),
    get: async (path) => {
      calls.push({ method: "GET", path });
      if (path.startsWith("/zones?name=")) return ok([ZONE]);
      if (path.includes("/access/organizations")) return ok({ auth_domain: "team.example" });
      if (path.includes("/dns_records")) return ok(state.dns);
      if (/\/access\/apps\/[^/]+\/policies$/.test(path)) {
        const appId = path.split("/")[5];
        return ok(state.policies.filter((policy) => policy.app === appId));
      }
      if (path.includes("/access/apps")) return ok(state.apps);
      if (path.includes("/service_tokens")) return ok(state.tokens);
      return ok([]);
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path });
      sequence += 1;
      if (path.endsWith("/dns_records")) {
        const record = {
          id: `dns-${sequence}`,
          name: body.name,
          type: body.type,
          content: body.content,
          proxied: body.proxied,
          comment: body.comment,
        };
        state.dns.push(record);
        return ok(record);
      }
      if (path.endsWith("/access/apps")) {
        const app = {
          id: `app-${sequence}`,
          name: body.name,
          domain: body.domain,
          aud: `aud-${sequence}`,
        };
        state.apps.push(app);
        return ok(app);
      }
      if (path.endsWith("/access/service_tokens")) {
        const token = {
          id: `tok-${sequence}`,
          name: body.name,
          client_id: "client-id",
          client_secret: `SECRET-VALUE-${sequence}`,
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

  const cli = {
    creates: [],
    tunnelList: () => state.tunnels,
    tunnelCreate: (name) => {
      cli.creates.push(name);
      const tunnel = { id: "tunnel-1", name };
      state.tunnels.push(tunnel);
      return { id: tunnel.id, output: "" };
    },
    tunnelToken: () => "TUNNEL-TOKEN-VALUE",
  };

  return { api, cli, calls, state };
}

function configFor(home) {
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
  };
}

test("applying twice creates no duplicate infrastructure", async () => {
  const { api, cli, calls, state } = statefulBackend();
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-applied-"));
  const config = configFor(home);

  const first = await runProvision({ config, api, cli, log: () => {} });
  assert.equal(first.status, "ok", JSON.stringify(first.steps));
  const postsAfterFirst = calls.filter((call) => call.method === "POST").length;
  assert.equal(postsAfterFirst > 0, true);
  assert.equal(cli.creates.length, 1);

  const second = await runProvision({ config, api, cli, log: () => {} });
  assert.equal(second.status, "ok", JSON.stringify(second.steps));
  assert.equal(calls.filter((call) => call.method === "POST").length, postsAfterFirst);
  assert.equal(cli.creates.length, 1);
  assert.equal(state.apps.length, 1);
  assert.equal(state.tokens.length, 1);
  assert.equal(state.dns.length, 1);
  assert.equal(state.policies.length, 1);
});

test("apply never deletes and never touches an endpoint outside the provisioner map", async () => {
  const { api, cli, calls } = statefulBackend();
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-safe-"));
  await runProvision({ config: configFor(home), api, cli, log: () => {} });

  assert.equal(calls.some((call) => call.method === "DELETE"), false);
  const allowed = /\/(dns_records|access\/apps|access\/service_tokens|policies|access\/organizations)$|^\/zones$|^\/accounts\/?$/;
  for (const call of calls) {
    const cleanPath = call.path.split("?")[0];
    assert.ok(allowed.test(cleanPath), `unexpected endpoint ${call.method} ${call.path}`);
  }
});

test("secrets are written only under the bridge home and never logged", async () => {
  const { api, cli } = statefulBackend();
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-secret-"));
  const logged = [];
  const result = await runProvision({
    config: configFor(home),
    api,
    cli,
    log: (event) => logged.push(JSON.stringify(event)),
  });

  assert.equal(result.status, "ok");
  assert.ok(result.artifacts.length > 0);
  for (const artifact of result.artifacts) {
    assert.ok(artifact.startsWith(home), `artifact escaped the bridge home: ${artifact}`);
  }
  const text = logged.join("\n");
  assert.equal(text.includes("SECRET-VALUE"), false);
  assert.equal(text.includes("TUNNEL-TOKEN-VALUE"), false);

  const tokenFile = result.artifacts.find((file) => file.endsWith("access-token.json"));
  assert.ok(tokenFile, "access token artifact expected");
  assert.match(readFileSync(tokenFile, "utf8"), /SECRET-VALUE/);
});

test("the tunnel origin is the loopback proxy, never Ollama", async () => {
  const { api, cli } = statefulBackend();
  const home = mkdtempSync(join(tmpdir(), "brain-bridge-ingress-"));
  const result = await runProvision({ config: configFor(home), api, cli, log: () => {} });
  const ingress = result.artifacts.find((file) => file.endsWith("config.yml"));
  assert.ok(ingress, "ingress config expected");
  const text = readFileSync(ingress, "utf8");
  assert.match(text, /service: http:\/\/127\.0\.0\.1:11435/);
  assert.equal(text.includes("11434"), false);
});

test("provisioning source keeps secret files private and has no leaky logging", () => {
  const source = readFileSync(new URL("../cloudflare/provision.mjs", import.meta.url), "utf8");
  assert.match(source, /mode: 0o600/);
  assert.doesNotMatch(source, /console\.(log|error)\([^)]*client_secret/);
  assert.doesNotMatch(source, /tunnelDelete\([^)]*litlabs-tunnel/);

  const setup = readFileSync(new URL("../setup.ps1", import.meta.url), "utf8");
  const installer = readFileSync(new URL("../install-brain-bridge.ps1", import.meta.url), "utf8");
  assert.equal(/Write-Host[^\n]*\$env:CLOUDFLARE_API_TOKEN/.test(setup), false);
  assert.equal(/Write-Host[^\n]*\$env:CLOUDFLARE_API_TOKEN/.test(installer), false);
  assert.doesNotMatch(installer, /Write-Host[^\n]*\$secret\b(?!File)/);
});
