#!/usr/bin/env node
/**
 * Brain Bridge — idempotent Cloudflare provisioning.
 *
 *   node tools/brain-bridge/cloudflare/provision.mjs                 # dry run (default)
 *   node tools/brain-bridge/cloudflare/provision.mjs --apply         # create missing objects
 *   node tools/brain-bridge/cloudflare/provision.mjs --apply --accept-free-tier
 *
 * Checks every object before creating it:
 *   tunnel (cloudflared CLI, reuses litlabs-tunnel if asked)
 *   DNS CNAME -> <tunnel-id>.cfargotunnel.com
 *   Access application (self-hosted) + service-token-only policy + service token
 *   local ingress config for 127.0.0.1:11435
 *
 * Never points the tunnel at Ollama. Never prints or commits a credential.
 * Exit codes: 0 done/planned, 2 blocked on owner authorization, 1 error.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API_BASE = "https://api.cloudflare.com/client/v4";
const TASK_HOME = process.env.BRAIN_BRIDGE_HOME || "C:\\ProgramData\\LiTT\\brain-bridge";
const SERVICE_TOKEN_NAME = "n8n-brain-bridge";

export function createApi(token, fetchImpl = globalThis.fetch) {
  async function call(method, path, body) {
    let response;
    try {
      response = await fetchImpl(`${API_BASE}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      return { ok: false, status: 0, result: null, errors: [{ message: error.message }] };
    }
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    const ok = response.ok && payload.success !== false;
    return { ok, status: response.status, result: payload.result ?? null, errors: payload.errors ?? [] };
  }
  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
    delete: (path) => call("DELETE", path),
    verifyToken: () => call("GET", "/user/tokens/verify"),
  };
}

export function createCli(run = execFileSync) {
  const invoke = (args) => run("cloudflared", args, { encoding: "utf8", timeout: 30000, windowsHide: true });
  return {
    tunnelList() {
      try {
        const parsed = JSON.parse(invoke(["tunnel", "list", "-o", "json"]) || "[]");
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
    tunnelCreate(name) {
      const output = invoke(["tunnel", "create", name]);
      const match = String(output).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      return { id: match ? match[1] : null, output: String(output) };
    },
    tunnelToken(name) {
      return String(invoke(["tunnel", "token", name])).trim();
    },
    tunnelDelete(name) {
      return String(invoke(["tunnel", "delete", "-f", name]));
    },
  };
}

function findByName(list, name) {
  return (Array.isArray(list) ? list : []).find((item) => item && item.name === name) ?? null;
}

function hasServiceAuthPolicy(policies) {
  return (Array.isArray(policies) ? policies : []).some(
    (policy) =>
      policy &&
      policy.decision === "non_identity" &&
      Array.isArray(policy.include) &&
      policy.include.some((rule) => rule && rule.service_token && rule.service_token.token_id),
  );
}

function hasBypassPolicy(policies) {
  return (Array.isArray(policies) ? policies : []).some(
    (policy) => policy && ["allow", "bypass"].includes(policy.decision),
  );
}

/**
 * Runs the provisioning plan. All side effects go through the injected
 * `api`, `cli` and `fs` dependencies so this is testable without an account.
 */
export async function runProvision({
  config,
  api,
  cli,
  fs = {},
  log = (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
}) {
  const steps = [];
  const ownerActions = [];
  const artifacts = [];
  const apply = config.apply === true;
  const record = (step, status, detail) => {
    steps.push({ step, status, detail });
    log({ ts: new Date().toISOString(), step, status, detail });
  };

  const verify = await api.verifyToken();
  if (!verify.ok) {
    record("token", "error", "CLOUDFLARE_API_TOKEN is missing or invalid");
    return { status: "error", steps, ownerActions, artifacts };
  }
  record("token", "pass", "API token active");

  const zoneLookup = await api.get(`/zones?name=${encodeURIComponent(config.zoneName)}`);
  const zone = Array.isArray(zoneLookup.result) ? zoneLookup.result[0] : null;
  if (!zone) {
    record("zone", "error", `zone ${config.zoneName} not visible to this token`);
    return { status: "error", steps, ownerActions, artifacts };
  }
  const planName = zone.plan?.name ?? "unknown";
  if (!/free/i.test(planName)) {
    record("free_tier", "error", `zone plan is ${planName}; this script only provisions free-tier setups`);
    return { status: "error", steps, ownerActions, artifacts };
  }
  record("free_tier", "pass", `zone plan: ${planName}`);

  let accountId = config.accountId;
  if (!accountId) {
    const accounts = await api.get("/accounts");
    accountId = Array.isArray(accounts.result) ? accounts.result[0]?.id : null;
  }
  if (!accountId) {
    record("account", "error", "account id not resolvable; pass --account");
    return { status: "error", steps, ownerActions, artifacts };
  }
  record("account", "pass", "account resolved");

  const zeroTrust = await api.get(`/accounts/${accountId}/access/organizations`);
  if (zeroTrust.ok) {
    record("zero_trust", "pass", `access organization ${zeroTrust.result?.auth_domain ?? "resolved"}`);
  } else {
    // Not a permission gate by itself: the app/policy/token endpoints below
    // decide whether the token can actually provision. Recorded as a warning so
    // the owner batch lists real missing scopes, not inferred ones.
    record("zero_trust", "warn", "organization endpoint unreadable; app/policy checks below decide");
  }
  if (apply && !config.acceptFreeTier) {
    record("free_tier", "error", "Zero Trust provisioning needs --accept-free-tier (Free plan: up to 50 users)");
    return { status: "blocked", steps, ownerActions, artifacts };
  }

  // ── Tunnel ─────────────────────────────────────────────────────
  const tunnels = cli.tunnelList();
  let tunnel = findByName(tunnels, config.tunnelName);
  if (tunnel) {
    record("tunnel", "pass", `reusing existing tunnel ${config.tunnelName}`);
  } else if (!apply) {
    record("tunnel", "planned", `would create tunnel ${config.tunnelName}`);
  } else {
    try {
      const created = cli.tunnelCreate(config.tunnelName);
      tunnel = { id: created.id, name: config.tunnelName };
      record("tunnel", "created", `created ${config.tunnelName}`);
    } catch (error) {
      record("tunnel", "error", `tunnel create failed: ${error.message}`);
      return { status: "error", steps, ownerActions, artifacts };
    }
  }
  const tunnelId = tunnel?.id ?? "<tunnel-id>";

  if (apply && tunnel) {
    try {
      const token = cli.tunnelToken(config.tunnelName);
      if (token) {
        const file = join(config.home, "cloudflared", "tunnel.token");
        (fs.writeSecret ?? defaultWriteSecret)(file, token);
        artifacts.push(file);
        record("tunnel_token", "stored", `tunnel token stored at ${file} (value not logged)`);
      }
    } catch (error) {
      record("tunnel_token", "warn", `could not read tunnel token: ${error.message}`);
    }
  }

  // ── DNS ────────────────────────────────────────────────────────
  const expectedTarget = `${tunnelId}.cfargotunnel.com`;
  const dnsLookup = await api.get(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(config.hostname)}`);
  if (!dnsLookup.ok) {
    record("dns", "blocked", "token cannot read DNS records (needs Zone:DNS:Edit)");
    ownerActions.push(`Create proxied CNAME ${config.hostname} -> ${expectedTarget} (Zone:DNS:Edit).`);
  } else {
    const existing = (Array.isArray(dnsLookup.result) ? dnsLookup.result : []).find(
      (record) => record.name === config.hostname,
    );
    if (existing) {
      if (existing.type === "CNAME" && existing.content === expectedTarget && existing.proxied) {
        record("dns", "pass", "CNAME already points at the brain tunnel");
      } else if (existing.content === expectedTarget) {
        record("dns", "warn", "CNAME target correct but not proxied; enable the orange cloud");
      } else {
        record("dns", "conflict", `existing ${existing.type} ${existing.name} -> ${existing.content}; not overwriting`);
      }
    } else if (!apply) {
      record("dns", "planned", `would create proxied CNAME ${config.hostname} -> ${expectedTarget}`);
    } else {
      const created = await api.post(`/zones/${zone.id}/dns_records`, {
        type: "CNAME",
        name: config.hostname,
        content: expectedTarget,
        proxied: true,
        ttl: 1,
        comment: "LiTT Brain Bridge (loopback proxy origin)",
      });
      record("dns", created.ok ? "created" : "error", created.ok ? "CNAME created" : "CNAME create failed");
      if (!created.ok) ownerActions.push(`Create proxied CNAME ${config.hostname} -> ${expectedTarget}.`);
    }
  }

  // ── Access application + service-token-only policy ─────────────
  let accessAud = config.accessAud ?? null;
  const appsLookup = await api.get(`/accounts/${accountId}/access/apps`);
  if (!appsLookup.ok) {
    record("access_app", "blocked", "token cannot read Access applications");
    ownerActions.push(
      "Cloudflare token permission — Account → Access: Apps and Policies → Edit",
      "Cloudflare token permission — Account → Access: Service Tokens → Edit",
      `Then create Access app ${config.hostname} with a Service Auth-only policy and pass its AUD.`,
    );
  } else {
    const apps = Array.isArray(appsLookup.result) ? appsLookup.result : [];
    let app = apps.find((candidate) => candidate.domain === config.hostname) ?? null;
    if (app) {
      record("access_app", "pass", `reusing Access app ${app.id}`);
      accessAud = accessAud ?? app.aud ?? null;
    } else if (!apply) {
      record("access_app", "planned", `would create self-hosted Access app for ${config.hostname}`);
    } else if (config.skipAccess) {
      record("access_app", "skipped", "--skip-access set");
    } else {
      const created = await api.post(`/accounts/${accountId}/access/apps`, {
        name: "LiTT Brain Bridge",
        domain: config.hostname,
        type: "self_hosted",
        session_duration: "24h",
        allowed_idps: [],
        auto_redirect_to_identity: false,
        http_only_cookie_attribute: true,
        skip_interstitial: true,
        app_launch_url: `https://${config.hostname}`,
      });
      if (created.ok) {
        app = created.result;
        accessAud = app.aud ?? null;
        record("access_app", "created", `Access app ${app.id} created`);
      } else {
        record("access_app", "error", "Access app create failed");
        ownerActions.push(`Create Access app ${config.hostname} manually (Access: Apps and Policies:Edit).`);
      }
    }

    if (app) {
      const policies = await api.get(`/accounts/${accountId}/access/apps/${app.id}/policies`);
      const list = Array.isArray(policies.result) ? policies.result : [];
      if (!policies.ok) {
        record("access_policy", "blocked", "cannot read Access policies");
      } else if (hasBypassPolicy(list)) {
        record("access_policy", "conflict", "an allow/bypass policy exists — service-auth-only violated");
      } else if (hasServiceAuthPolicy(list)) {
        record("access_policy", "pass", "service-token-only policy present");
      } else if (!apply) {
        record("access_policy", "planned", "would add a Service Auth-only policy");
      } else {
        let tokenId = null;
        const tokens = await api.get(`/accounts/${accountId}/access/service_tokens`);
        const existingToken = findByName(tokens.result, SERVICE_TOKEN_NAME);
        if (existingToken) {
          tokenId = existingToken.id;
          record("service_token", "pass", `reusing service token ${SERVICE_TOKEN_NAME}`);
        } else {
          const createdToken = await api.post(`/accounts/${accountId}/access/service_tokens`, {
            name: SERVICE_TOKEN_NAME,
          });
          if (createdToken.ok) {
            tokenId = createdToken.result.id;
            if (createdToken.result.client_secret) {
              const file = join(config.home, "cloudflare", "access-token.json");
              (fs.writeSecret ?? defaultWriteSecret)(
                file,
                JSON.stringify(
                  {
                    client_id: createdToken.result.client_id,
                    client_secret: createdToken.result.client_secret,
                  },
                  null,
                  2,
                ),
              );
              artifacts.push(file);
            }
            record("service_token", "created", "service token created (secret written to restricted file, not logged)");
          } else {
            record("service_token", "error", "service token create failed");
            ownerActions.push("Create an Access service token named n8n-brain-bridge (Access: Service Tokens:Edit).");
          }
        }

        if (tokenId) {
          const policy = await api.post(`/accounts/${accountId}/access/apps/${app.id}/policies`, {
            name: "service-auth-only",
            decision: "non_identity",
            include: [{ service_token: { token_id: tokenId } }],
            exclude: [],
            require: [],
          });
          record(
            "access_policy",
            policy.ok ? "created" : "error",
            policy.ok ? "service-auth-only policy created" : "policy create failed",
          );
        }
      }
    }
  }

  // ── Local ingress config (proxy origin only) ───────────────────
  const configPath = join(config.home, "cloudflared", "config.yml");
  const ingress = [
    `tunnel: ${tunnelId}`,
    `credentials-file: ${join(config.home, "cloudflared", `${tunnelId}.json`)}`,
    "ingress:",
    `  - hostname: ${config.hostname}`,
    "    service: http://127.0.0.1:11435",
    "  - service: http_status:404",
    "",
  ].join("\n");
  if (!apply) {
    record("ingress", "planned", `would write ${configPath} (origin 127.0.0.1:11435)`);
  } else {
    const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    if (existing === ingress) {
      record("ingress", "pass", "ingress config already current");
    } else {
      (fs.writeSecret ?? defaultWriteSecret)(configPath, ingress);
      artifacts.push(configPath);
      record("ingress", "created", `wrote ${configPath}`);
    }
  }

  if (accessAud && apply) {
    const meta = join(config.home, "cloudflare", "access.json");
    (fs.writeSecret ?? defaultWriteSecret)(
      meta,
      JSON.stringify({ hostname: config.hostname, aud: accessAud }, null, 2),
    );
    artifacts.push(meta);
    record("access_meta", "stored", "AUD stored for the installer (not secret)");
  }

  // Post-provision verification (opt-in so unit tests can isolate planning).
  if (apply && config.verify === true && !config.skipAccess) {
    const verification = await verifyAccessConfig({
      config: { ...config, accountId },
      api,
      fetchImpl: config.fetchImpl,
    });
    for (const step of verification.steps) record(`verify_${step.step}`, step.status, step.detail);
    ownerActions.push(...verification.ownerActions);
  }

  const status = ownerActions.length > 0 ? "blocked" : apply ? "ok" : "planned";
  return { status, steps, ownerActions, artifacts };
}

/**
 * Verifies the provisioned Access surface. Reads app, policy and token, then
 * probes the public hostname. A 200 without credentials is a hard failure.
 */
export async function verifyAccessConfig({ config, api, fetchImpl = globalThis.fetch }) {
  const steps = [];
  const ownerActions = [];
  const add = (step, status, detail) => steps.push({ step, status, detail });

  let accountId = config.accountId;
  if (!accountId) {
    const accounts = await api.get("/accounts");
    accountId = Array.isArray(accounts.result) ? accounts.result[0]?.id : null;
  }
  if (!accountId) {
    add("access_app", "error", "account id unresolved");
    return { ok: false, steps, ownerActions };
  }

  const apps = await api.get(`/accounts/${accountId}/access/apps`);
  if (!apps.ok) {
    add("access_app", "blocked", "cannot read Access applications");
    ownerActions.push("Cloudflare token permission — Account → Access: Apps and Policies → Edit");
    return { ok: false, steps, ownerActions };
  }
  const app = (Array.isArray(apps.result) ? apps.result : []).find(
    (candidate) => candidate.domain === config.hostname,
  );
  if (!app) {
    add("access_app", "fail", `no Access application for ${config.hostname}`);
    ownerActions.push(`Create the Access application for ${config.hostname}`);
    return { ok: false, steps, ownerActions };
  }
  add("access_app", "pass", `application ${app.id} present`);

  const policies = await api.get(`/accounts/${accountId}/access/apps/${app.id}/policies`);
  if (!policies.ok) {
    add("access_policy", "blocked", "cannot read Access policies");
    ownerActions.push("Cloudflare token permission — Account → Access: Apps and Policies → Edit");
    return { ok: false, steps, ownerActions };
  }
  const list = Array.isArray(policies.result) ? policies.result : [];
  if (hasBypassPolicy(list)) {
    add("access_policy", "fail", "an allow/bypass policy exists — service-auth-only violated");
    ownerActions.push("Remove allow/bypass policies; keep Service Auth only");
    return { ok: false, steps, ownerActions };
  }
  if (!hasServiceAuthPolicy(list)) {
    add("access_policy", "fail", "no service-token policy present");
    ownerActions.push("Add a Service Auth-only policy to the application");
    return { ok: false, steps, ownerActions };
  }
  add("access_policy", "pass", "service-token-only policy present");

  const tokens = await api.get(`/accounts/${accountId}/access/service_tokens`);
  if (tokens.ok) {
    const token = findByName(tokens.result, SERVICE_TOKEN_NAME);
    add("service_token", token ? "pass" : "warn", token ? `${SERVICE_TOKEN_NAME} exists` : `${SERVICE_TOKEN_NAME} missing`);
    if (!token) ownerActions.push(`Create the Access service token ${SERVICE_TOKEN_NAME}`);
  }

  if (config.probeEdge !== false) {
    let status = 0;
    try {
      const response = await fetchImpl(`https://${config.hostname}/api/tags`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      status = response.status;
    } catch {
      status = 0;
    }
    if (status === 200) {
      add("edge", "fail", "hostname answers 200 without credentials — exposure");
      ownerActions.push("CRITICAL: the brain hostname is reachable without auth; fix the Access policy now");
    } else if ([401, 403, 302].includes(status)) {
      add("edge", "pass", `edge enforces auth (HTTP ${status})`);
    } else {
      add("edge", "warn", `edge probe returned ${status || "no response"}`);
    }
  }

  const ok = steps.every((step) => step.status !== "fail" && step.status !== "blocked" && step.status !== "error");
  return { ok, steps, ownerActions };
}

/**
 * Removes only objects this bridge created. Never touches litlabs-tunnel, other
 * DNS records, other Access apps or other service tokens. Dry run unless
 * config.apply is true.
 */
export async function runRollback({ config, api, cli, fs = {}, log = () => {} }) {
  const apply = config.apply === true;
  const steps = [];
  const ownerActions = [];
  const add = (step, status, detail) => {
    steps.push({ step, status, detail });
    log({ ts: new Date().toISOString(), step, status, detail });
  };

  let zoneId = null;
  let accountId = config.accountId;
  try {
    const zones = await api.get(`/zones?name=${encodeURIComponent(config.zoneName)}`);
    zoneId = Array.isArray(zones.result) ? zones.result[0]?.id ?? null : null;
    if (!accountId) {
      const accounts = await api.get("/accounts");
      accountId = Array.isArray(accounts.result) ? accounts.result[0]?.id ?? null : null;
    }
  } catch {
    zoneId = null;
  }

  if (zoneId) {
    const records = await api.get(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(config.hostname)}`);
    if (!records.ok) {
      add("dns", "blocked", "cannot read DNS records; remove the CNAME manually");
    } else {
      const record = (Array.isArray(records.result) ? records.result : []).find(
        (candidate) => candidate.name === config.hostname,
      );
      if (!record) add("dns", "pass", "no record to remove");
      else if (record.comment !== "LiTT Brain Bridge (loopback proxy origin)") {
        add("dns", "skipped", "record was not created by the bridge; left untouched");
      } else if (!apply) {
        add("dns", "planned", `would delete CNAME ${config.hostname}`);
      } else {
        const deleted = await api.delete(`/zones/${zoneId}/dns_records/${record.id}`);
        add("dns", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge CNAME removed" : "DNS delete failed");
      }
    }
  } else {
    add("dns", "blocked", "zone unresolved; remove the CNAME manually");
  }

  if (accountId) {
    const apps = await api.get(`/accounts/${accountId}/access/apps`);
    if (!apps.ok) {
      add("access_app", "blocked", "cannot read Access applications; remove manually");
    } else {
      const app = (Array.isArray(apps.result) ? apps.result : []).find(
        (candidate) => candidate.name === "LiTT Brain Bridge" && candidate.domain === config.hostname,
      );
      if (!app) add("access_app", "pass", "no bridge application to remove");
      else if (!apply) add("access_app", "planned", `would delete Access application ${app.id}`);
      else {
        const deleted = await api.delete(`/accounts/${accountId}/access/apps/${app.id}`);
        add("access_app", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge application removed" : "app delete failed");
      }
    }

    const tokens = await api.get(`/accounts/${accountId}/access/service_tokens`);
    if (!tokens.ok) {
      add("service_token", "blocked", "cannot read Access service tokens; remove manually");
    } else {
      const token = findByName(tokens.result, SERVICE_TOKEN_NAME);
      if (!token) add("service_token", "pass", "no bridge token to remove");
      else if (!apply) add("service_token", "planned", `would delete service token ${token.id}`);
      else {
        const deleted = await api.delete(`/accounts/${accountId}/access/service_tokens/${token.id}`);
        add("service_token", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge token removed" : "token delete failed");
      }
    }
  }

  const tunnels = cli.tunnelList();
  const tunnel = findByName(tunnels, config.tunnelName);
  if (!tunnel) {
    add("tunnel", "pass", "no dedicated bridge tunnel to remove");
  } else if (config.tunnelName !== "litt-brain") {
    add("tunnel", "skipped", `${config.tunnelName} is shared infrastructure; left untouched`);
  } else if (!apply) {
    add("tunnel", "planned", "would delete tunnel litt-brain");
  } else {
    try {
      cli.tunnelDelete("litt-brain");
      add("tunnel", "deleted", "dedicated tunnel removed");
    } catch (error) {
      add("tunnel", "error", `tunnel delete failed: ${error.message}`);
    }
  }

  const localFiles = ["cloudflared/config.yml", "cloudflared/tunnel.token", "cloudflare/access-token.json", "cloudflare/access.json", "health.json"];
  const removeFile = fs.remove ?? ((file) => {
    if (existsSync(file)) unlinkSync(file);
  });
  for (const relative of localFiles) {
    const file = join(config.home, relative);
    if (!existsSync(file)) continue;
    if (!apply) add("local_files", "planned", `would remove ${file}`);
    else {
      removeFile(file);
      add("local_files", "deleted", `removed ${file}`);
    }
  }

  return {
    status: ownerActions.length > 0 ? "blocked" : apply ? "ok" : "planned",
    steps,
    ownerActions,
  };
}

function defaultWriteSecret(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
}

function parseArgs(argv) {
  const args = { apply: false, acceptFreeTier: false, skipAccess: false, rollback: false, verifyOnly: false, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--apply") args.apply = true;
    else if (value === "--accept-free-tier") args.acceptFreeTier = true;
    else if (value === "--skip-access") args.skipAccess = true;
    else if (value === "--rollback") args.rollback = true;
    else if (value === "--verify-only") args.verifyOnly = true;
    else if (value === "--yes") args.yes = true;
    else if (value === "--hostname") args.hostname = argv[++i];
    else if (value === "--tunnel") args.tunnelName = argv[++i];
    else if (value === "--account") args.accountId = argv[++i];
    else if (value === "--zone") args.zoneName = argv[++i];
    else if (value === "--aud") args.accessAud = argv[++i];
    else if (value === "--home") args.home = argv[++i];
  }
  return args;
}

function consoleLogger(event) {
  // Never emit a token/secret, even if an error message tried to.
  const safe = { ...event };
  if (typeof safe.detail === "string") {
    safe.detail = safe.detail.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  }
  process.stdout.write(`${JSON.stringify(safe)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    console.error("CLOUDFLARE_API_TOKEN is not set");
    process.exit(1);
  }
  const config = {
    apply: args.apply || (args.rollback && args.yes),
    verify: args.apply,
    probeEdge: args.apply || args.verifyOnly,
    rollback: args.rollback,
    verifyOnly: args.verifyOnly,
    acceptFreeTier: args.acceptFreeTier,
    skipAccess: args.skipAccess,
    hostname: args.hostname || "brain.litlabs.net",
    tunnelName: args.tunnelName || "litt-brain",
    accountId: args.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || null,
    zoneName: args.zoneName || "litlabs.net",
    accessAud: args.accessAud || null,
    home: args.home || TASK_HOME,
  };

  if (args.rollback) {
    const result = await runRollback({ config, api: createApi(token), cli: createCli(), fs: {}, log: consoleLogger });
    console.log(`\nrollback status: ${result.status}`);
    for (const action of result.ownerActions) console.log(`  - ${action}`);
    if (!args.yes) console.log("dry run — re-run with --rollback --yes to delete");
    process.exit(result.status === "error" ? 1 : 0);
  }

  if (args.verifyOnly) {
    const verification = await verifyAccessConfig({ config, api: createApi(token) });
    for (const step of verification.steps) console.log(`${step.status.padEnd(8)} ${step.step}: ${step.detail}`);
    for (const action of verification.ownerActions) console.log(`  - ${action}`);
    process.exit(verification.ok ? 0 : 2);
  }

  const result = await runProvision({
    config,
    api: createApi(token),
    cli: createCli(),
    fs: {},
    log: consoleLogger,
  });

  console.log(`\nstatus: ${result.status}`);
  if (result.ownerActions.length > 0) {
    console.log("owner actions:");
    for (const action of result.ownerActions) console.log(`  - ${action}`);
  }
  console.log(`artifacts written: ${result.artifacts.length}`);
  process.exit(result.status === "error" ? 1 : result.status === "blocked" && args.apply ? 2 : 0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((error) => {
    console.error(`provision crashed: ${error.message}`);
    process.exit(1);
  });
}
