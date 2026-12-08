#!/usr/bin/env node
/**
 * Brain Bridge — idempotent, resumable Cloudflare provisioning.
 *
 *   node tools/brain-bridge/cloudflare/provision.mjs                  # plan (reads only)
 *   node tools/brain-bridge/cloudflare/provision.mjs --diagnose       # permission + error-code report
 *   node tools/brain-bridge/cloudflare/provision.mjs --apply --accept-free-tier
 *   node tools/brain-bridge/cloudflare/provision.mjs --verify-only    # audit only
 *
 * Ordering is deliberate: the Access application + service-auth-only policy are
 * created and verified BEFORE any DNS record is written, and the tunnel
 * connector is never started by this tool. A public hostname can therefore not
 * become reachable while Access is missing or misconfigured.
 *
 * Existing objects are reused. The dedicated `litt-brain` tunnel is never
 * recreated, and `litlabs-tunnel` / the cloudflared service are never touched.
 * Partial runs persist non-secret state under the bridge home so the next run
 * resumes instead of duplicating work.
 *
 * Never points the tunnel at Ollama (origin is 127.0.0.1:11435).
 * Exit codes: 0 done/planned, 2 blocked on owner authorization, 1 error.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PERMISSIONS } from "../lib/scopes.mjs";

const API_BASE = "https://api.cloudflare.com/client/v4";
const TASK_HOME = process.env.BRAIN_BRIDGE_HOME || "C:\\ProgramData\\LiTT\\brain-bridge";
const SERVICE_TOKEN_NAME = "n8n-brain-bridge";

/**
 * Endpoints where an empty-body POST is rejected during validation, before
 * anything is created, so a probe can only prove authorization.
 *
 * `POST /accounts/{id}/access/service_tokens` is deliberately absent: an empty
 * body is a *valid* create (Cloudflare answers 201 and mints a permanent
 * service token). Probing that endpoint is a credential-creating operation, not
 * a permission check. That capability is proven instead by the single
 * idempotent create the provisioner performs during apply, which runs before
 * any DNS write.
 */
const PROBE_SAFE_PATHS = [
  /^\/zones\/[^/]+\/dns_records$/,
  /^\/accounts\/[^/]+\/access\/apps$/,
];

export function isProbeSafe(path) {
  const value = String(path).split("?")[0];
  return PROBE_SAFE_PATHS.some((pattern) => pattern.test(value));
}

export const APP_NAME = "LiTT Brain Bridge";
export const DNS_COMMENT = "LiTT Brain Bridge (loopback proxy origin)";
export const STATE_FILE = "provision-state.json";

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
    /**
     * Write-permission probe for endpoints that validate the body before
     * creating anything. POSTing an empty body yields 400 (authorized) or
     * 401/403 (denied) and cannot persist an object.
     *
     * Any other endpoint is refused locally without a network call: a probe
     * must never be able to mint a credential as a side effect.
     */
    probeWrite: (path) => {
      if (!isProbeSafe(path)) {
        return Promise.resolve({
          ok: false,
          status: 0,
          result: null,
          errors: [{ code: null, message: "write probe refused: endpoint can create a persistent credential" }],
          refused: true,
        });
      }
      return call("POST", path, {});
    },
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

/** Cloudflare error codes/messages are safe to report; tokens and bodies are not. */
export function sanitizeErrors(errors) {
  return (Array.isArray(errors) ? errors : [])
    .slice(0, 5)
    .map((error) => ({
      code: error?.code ?? null,
      message: String(error?.message ?? "")
        .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
        .replace(/(client_secret|token)\s*[:=]\s*\S+/gi, "$1=[redacted]")
        .slice(0, 200),
    }))
    .filter((error) => error.code !== null || error.message);
}

export function describeFailure(prefix, result) {
  const errors = sanitizeErrors(result?.errors);
  const codes = errors
    .map((error) => `code ${error.code ?? "?"}${error.message && error.message !== "undefined" ? `: ${error.message}` : ""}`)
    .join("; ");
  return `${prefix} (HTTP ${result?.status || 0}${codes ? `, ${codes}` : ""})`;
}

/**
 * Classifies a `probeWrite` result. A validation error proves authorization;
 * an auth error proves the permission is missing.
 */
export function classifyWriteProbe(result) {
  if (!result) return { status: "unknown", detail: "no probe result", code: null };
  const code = sanitizeErrors(result.errors)[0]?.code ?? null;
  if (result.refused) {
    return {
      status: "unverified",
      httpStatus: null,
      detail: "not probed: a probe here would create a persistent credential; the idempotent create verifies it during apply",
      code,
    };
  }
  if (result.ok) {
    // Should be impossible with an empty body; surface it rather than assume.
    return { status: "unknown", httpStatus: result.status, detail: `probe unexpectedly succeeded (HTTP ${result.status})`, code };
  }
  if ([400, 422].includes(result.status)) {
    return { status: "granted", httpStatus: result.status, detail: `write allowed (validation rejected empty body, HTTP ${result.status})`, code };
  }
  if ([401, 403].includes(result.status)) {
    return { status: "denied", httpStatus: result.status, detail: `write denied (HTTP ${result.status}${code !== null ? `, code ${code}` : ""})`, code };
  }
  return { status: "unknown", httpStatus: result.status, detail: `write probe inconclusive (HTTP ${result.status || 0}${code !== null ? `, code ${code}` : ""})`, code };
}

function permissionState(result) {
  if (!result) return "unknown";
  if (result.ok) return "pass";
  if ([401, 403].includes(result.status)) return "blocked";
  return "error";
}

/** The credentials file cloudflared will actually read for this tunnel. */
export function resolveCredentialsPath(home, tunnelId) {
  const candidates = [
    join(home, "cloudflared", `${tunnelId}.json`),
    join(process.env.USERPROFILE || process.env.HOME || "", ".cloudflared", `${tunnelId}.json`),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export function connectorCommand(home, tunnelName) {
  const config = join(home, "cloudflared", "config.yml");
  return `cloudflared tunnel --config "${config}" run ${tunnelName}`;
}

/**
 * Writes the local ingress file (origin is always the proxy). This is safe to
 * do before Access is ready: the file does nothing until a connector runs, and
 * repairing a stale credentials path keeps a resumed run usable.
 */
function writeIngress({ config, fs, tunnelId, artifacts, record, apply }) {
  const configPath = join(config.home, "cloudflared", "config.yml");
  const credentialsFile = resolveCredentialsPath(config.home, tunnelId);
  const ingress = [
    `tunnel: ${tunnelId}`,
    `credentials-file: ${credentialsFile}`,
    "ingress:",
    `  - hostname: ${config.hostname}`,
    "    service: http://127.0.0.1:11435",
    "  - service: http_status:404",
    "",
  ].join("\n");
  if (!apply) {
    record("ingress", "planned", `would write ${configPath} (origin 127.0.0.1:11435)`);
    return;
  }
  const read = fs.readFile ?? ((path) => (existsSync(path) ? readFileSync(path, "utf8") : ""));
  const existing = read(configPath) ?? "";
  if (existing === ingress) {
    record("ingress", "pass", "ingress config already current");
  } else {
    (fs.writeSecret ?? defaultWriteSecret)(configPath, ingress);
    artifacts.push(configPath);
    record("ingress", "created", `wrote ${configPath}`);
  }
}

function loadState(config, fs) {
  const file = join(config.home, STATE_FILE);
  try {
    const read = fs.readFile ?? ((path) => (existsSync(path) ? readFileSync(path, "utf8") : null));
    const raw = read(file);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveState(config, fs, state) {
  const file = join(config.home, STATE_FILE);
  const write = fs.writeState ?? fs.writeSecret ?? defaultWriteSecret;
  try {
    write(file, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
  } catch {
    // State is an optimization; a read-only home must not fail provisioning.
  }
}

async function probePermissions({ api, zoneId, accountId, hostname, probeWrites }) {
  const permissions = {};
  const dnsRead = await api.get(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
  permissions.dns = { read: dnsRead.ok, status: dnsRead.status, errors: sanitizeErrors(dnsRead.errors) };

  const appsRead = await api.get(`/accounts/${accountId}/access/apps`);
  permissions.accessApps = { read: appsRead.ok, status: appsRead.status, errors: sanitizeErrors(appsRead.errors) };

  const tokensRead = await api.get(`/accounts/${accountId}/access/service_tokens`);
  const tokenInventory = Array.isArray(tokensRead.result) ? tokensRead.result : null;
  permissions.accessTokens = {
    read: tokensRead.ok,
    status: tokensRead.status,
    errors: sanitizeErrors(tokensRead.errors),
    inventory: tokenInventory ? tokenInventory.length : null,
    // Never probed with a POST: an empty body creates a real service token.
    // The capability is proven by the idempotent create in the apply path,
    // which is ordered before DNS and before connector activation.
    write: {
      status: "unverified",
      detail: "not probed (a probe would create a persistent service token); proven by the idempotent create during apply, before DNS",
    },
  };

  if (probeWrites && typeof api.probeWrite === "function") {
    permissions.dns.write = classifyWriteProbe(await api.probeWrite(`/zones/${zoneId}/dns_records`));
    permissions.accessApps.write = classifyWriteProbe(await api.probeWrite(`/accounts/${accountId}/access/apps`));
  }
  return permissions;
}

function permissionVerdict(permission) {
  if (!permission) return "unknown";
  if (permission.write?.status === "denied") return "blocked";
  if (permission.write?.status === "unverified") {
    if (permission.read) return "unverified";
    return [401, 403].includes(permission.status) ? "blocked" : "error";
  }
  if (permission.write?.status === "granted") return "pass";
  if (permission.read) return "pass";
  if ([401, 403].includes(permission.status)) return "blocked";
  return "error";
}

function permissionDetail(permission) {
  if (!permission) return "not probed";
  const parts = [];
  if (permission.read) parts.push("read allowed");
  else parts.push(`read denied (HTTP ${permission.status || 0}${permission.errors?.[0]?.code ? `, code ${permission.errors[0].code}` : ""})`);
  if (permission.write) parts.push(permission.write.detail);
  if (typeof permission.inventory === "number") parts.push(`${permission.inventory} existing token(s) on the account`);
  return parts.join("; ");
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
    record("token", "error", describeFailure("CLOUDFLARE_API_TOKEN is missing or invalid", verify));
    return { status: "error", steps, ownerActions, artifacts };
  }
  record("token", "pass", "API token active");

  const zoneLookup = await api.get(`/zones?name=${encodeURIComponent(config.zoneName)}`);
  const zone = Array.isArray(zoneLookup.result) ? zoneLookup.result[0] : null;
  if (!zone) {
    record("zone", "error", describeFailure(`zone ${config.zoneName} not visible to this token`, zoneLookup));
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

  const priorState = loadState(config, fs);

  // ── Tunnel (reuse first; never recreate, never touch the shared tunnel) ──
  const tunnels = cli.tunnelList();
  let tunnel = findByName(tunnels, config.tunnelName);
  if (tunnel) {
    const connections = Array.isArray(tunnel.connections) ? tunnel.connections.length : 0;
    record("tunnel", "pass", `reusing existing tunnel ${config.tunnelName} (${tunnel.id}, ${connections} connector${connections === 1 ? "" : "s"})`);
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
  const tunnelId = tunnel?.id ?? priorState.tunnel?.id ?? "<tunnel-id>";

  // ── Permission preflight: verify before any write ──────────────
  const probeWrites = apply || config.diagnose === true;
  const permissions = await probePermissions({
    api,
    zoneId: zone.id,
    accountId,
    hostname: config.hostname,
    probeWrites,
  });

  const permissionChecks = [
    ["permission_dns", permissions.dns, PERMISSIONS.DNS_EDIT, `Create/verify the proxied CNAME ${config.hostname}.`],
    ["permission_access_apps", permissions.accessApps, PERMISSIONS.ACCESS_APPS_EDIT, `Create the Access app ${APP_NAME} and its service-auth-only policy.`],
    ["permission_access_tokens", permissions.accessTokens, PERMISSIONS.ACCESS_TOKENS_EDIT, `Create the Access service token ${SERVICE_TOKEN_NAME}.`],
  ];
  const deniedPermissions = [];
  for (const [step, permission, required, purpose] of permissionChecks) {
    const verdict = permissionVerdict(permission);
    record(step, verdict, `${required} — ${permissionDetail(permission)}`);
    if (verdict === "blocked") {
      deniedPermissions.push(required);
      ownerActions.push(
        `Cloudflare token permission — ${required} (Edit)${permission?.write?.code ? `; observed HTTP ${permission.write.httpStatus ?? 403}, code ${permission.write.code}` : permission?.errors?.[0]?.code ? `; observed code ${permission.errors[0].code}` : ""}. ${purpose}`,
      );
    }
  }

  // Zero Trust organisation read is optional; its failure never gates writes.
  const zeroTrust = await api.get(`/accounts/${accountId}/access/organizations`);
  if (zeroTrust.ok) {
    record("zero_trust", "pass", `access organization ${zeroTrust.result?.auth_domain ?? "resolved"}`);
  } else {
    record(
      "zero_trust",
      "warn",
      `${describeFailure("organization endpoint unreadable", zeroTrust)} — optional; app/policy checks decide`,
    );
  }

  if (apply && !config.acceptFreeTier) {
    record("free_tier", "error", "Zero Trust provisioning needs --accept-free-tier (Free plan: up to 50 users)");
    return { status: "blocked", steps, ownerActions, artifacts };
  }

  if (config.diagnose) {
    return { status: "diagnosed", steps, ownerActions, artifacts, permissions };
  }

  writeIngress({ config, fs, tunnelId, artifacts, record, apply });

  if (apply && deniedPermissions.length > 0) {
    record("write_gate", "blocked", `no writes attempted; missing ${deniedPermissions.length} required permission${deniedPermissions.length === 1 ? "" : "s"}`);
    // Persist what is already true locally so the next run resumes from the
    // existing tunnel instead of rediscovering (or recreating) it.
    saveState(config, fs, {
      version: 1,
      hostname: config.hostname,
      zone: config.zoneName,
      accountId,
      permissions: Object.fromEntries(
        Object.entries(permissions).map(([key, value]) => [
          key,
          { read: Boolean(value?.read), status: value?.status ?? 0, write: value?.write?.status ?? null },
        ]),
      ),
      tunnel: tunnel
        ? { name: config.tunnelName, id: tunnelId, credentials: resolveCredentialsPath(config.home, tunnelId), status: "ready" }
        : { status: "pending" },
      access: { status: "blocked" },
      dns: { status: "blocked" },
      connector: { status: "stopped", startCommand: connectorCommand(config.home, config.tunnelName) },
    });
    record("state", "stored", `resume state written to ${join(config.home, STATE_FILE)} (no secrets)`);
    return { status: "blocked", steps, ownerActions, artifacts, permissions };
  }
  record("write_gate", "pass", apply ? "required write permissions verified" : "plan only (no writes)");

  // ── Tunnel token (reuse an existing file; never rewrite needlessly) ──
  if (apply && tunnel) {
    const tokenFile = join(config.home, "cloudflared", "tunnel.token");
    if (existsSync(tokenFile)) {
      record("tunnel_token", "pass", `tunnel token already stored at ${tokenFile} (value not logged)`);
    } else {
      try {
        const token = cli.tunnelToken(config.tunnelName);
        if (token) {
          (fs.writeSecret ?? defaultWriteSecret)(tokenFile, token);
          artifacts.push(tokenFile);
          record("tunnel_token", "stored", `tunnel token stored at ${tokenFile} (value not logged)`);
        }
      } catch (error) {
        record("tunnel_token", "warn", `could not read tunnel token: ${error.message}`);
      }
    }
  }

  // ── Access application + service-token-only policy (before DNS) ──
  let accessApp = null;
  let accessAud = config.accessAud ?? priorState.access?.aud ?? null;
  let accessProtected = false;
  let accessStatus = "pending";
  let serviceTokenId = priorState.access?.tokenId ?? null;

  if (config.skipAccess) {
    record("access_app", "skipped", "--skip-access set (public hostname will not be created)");
  } else {
    const appsLookup = await api.get(`/accounts/${accountId}/access/apps`);
    if (!appsLookup.ok) {
      record("access_app", "blocked", describeFailure("token cannot read Access applications", appsLookup));
      ownerActions.push(
        `Cloudflare token permission — ${PERMISSIONS.ACCESS_APPS_EDIT}; then create Access app ${APP_NAME} for ${config.hostname}.`,
      );
      accessStatus = "blocked";
    } else {
      const apps = Array.isArray(appsLookup.result) ? appsLookup.result : [];
      accessApp = apps.find((candidate) => candidate.domain === config.hostname) ?? null;
      if (accessApp) {
        record("access_app", "pass", `reusing Access app ${accessApp.id}`);
        accessAud = accessAud ?? accessApp.aud ?? null;
      } else if (!apply) {
        record("access_app", "planned", `would create self-hosted Access app for ${config.hostname}`);
      } else {
        const created = await api.post(`/accounts/${accountId}/access/apps`, {
          name: APP_NAME,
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
          accessApp = created.result;
          accessAud = accessApp.aud ?? null;
          record("access_app", "created", `Access app ${accessApp.id} created`);
        } else {
          record("access_app", "error", describeFailure("Access app create failed", created));
          ownerActions.push(
            `Cloudflare token permission — ${PERMISSIONS.ACCESS_APPS_EDIT}; Access app POST returned ${created.status || 0}${sanitizeErrors(created.errors)[0]?.code ? `, code ${sanitizeErrors(created.errors)[0].code}` : ""}.`,
          );
          accessStatus = "blocked";
        }
      }

      if (accessApp) {
        const policies = await api.get(`/accounts/${accountId}/access/apps/${accessApp.id}/policies`);
        const list = Array.isArray(policies.result) ? policies.result : [];
        if (!policies.ok) {
          record("access_policy", "blocked", describeFailure("cannot read Access policies", policies));
          accessStatus = "blocked";
        } else if (hasBypassPolicy(list)) {
          record("access_policy", "conflict", "an allow/bypass policy exists — service-auth-only violated");
          accessStatus = "conflict";
        } else if (hasServiceAuthPolicy(list)) {
          accessProtected = true;
          accessStatus = "ready";
          record("access_policy", "pass", "service-token-only policy present");
        } else if (!apply) {
          record("access_policy", "planned", "would add a Service Auth-only policy");
        } else {
          const tokens = await api.get(`/accounts/${accountId}/access/service_tokens`);
          if (!tokens.ok) {
            record("service_token", "blocked", describeFailure("cannot read Access service tokens", tokens));
            ownerActions.push(`Cloudflare token permission — ${PERMISSIONS.ACCESS_TOKENS_EDIT}.`);
            accessStatus = "blocked";
          } else {
            const existingToken = findByName(tokens.result, SERVICE_TOKEN_NAME);
            if (existingToken) {
              serviceTokenId = existingToken.id;
              record("service_token", "pass", `reusing service token ${SERVICE_TOKEN_NAME}`);
              const tokenFile = join(config.home, "cloudflare", "access-token.json");
              if (!existsSync(tokenFile)) {
                record("service_token", "warn", "service token exists but its client secret is not stored locally; rotate it or copy it from the dashboard");
              }
            } else {
              const createdToken = await api.post(`/accounts/${accountId}/access/service_tokens`, {
                name: SERVICE_TOKEN_NAME,
              });
              if (createdToken.ok) {
                serviceTokenId = createdToken.result.id;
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
                record("service_token", "error", describeFailure("service token create failed", createdToken));
                ownerActions.push(
                  `Cloudflare token permission — ${PERMISSIONS.ACCESS_TOKENS_EDIT}; service token POST returned ${createdToken.status || 0}${sanitizeErrors(createdToken.errors)[0]?.code ? `, code ${sanitizeErrors(createdToken.errors)[0].code}` : ""}.`,
                );
                accessStatus = "blocked";
              }
            }

            if (serviceTokenId) {
              const policy = await api.post(`/accounts/${accountId}/access/apps/${accessApp.id}/policies`, {
                name: "service-auth-only",
                decision: "non_identity",
                include: [{ service_token: { token_id: serviceTokenId } }],
                exclude: [],
                require: [],
              });
              if (policy.ok) {
                accessProtected = true;
                accessStatus = "ready";
                record("access_policy", "created", "service-auth-only policy created");
              } else {
                record("access_policy", "error", describeFailure("policy create failed", policy));
                accessStatus = "blocked";
              }
            }
          }
        }
      }
    }
  }

  // ── DNS: only after Access protection is verified ──────────────
  let dnsStatus = "pending";
  let dnsRecordId = priorState.dns?.recordId ?? null;
  const expectedTarget = `${tunnelId}.cfargotunnel.com`;
  if (config.skipAccess) {
    record("dns", "blocked", "not attempted — --skip-access would expose the brain without protection");
    dnsStatus = "blocked";
    ownerActions.push(`Remove --skip-access before creating ${config.hostname}.`);
  } else if (!apply) {
    record("dns", "planned", `would create proxied CNAME ${config.hostname} -> ${expectedTarget} after Access verification`);
    dnsStatus = "planned";
  } else if (!accessProtected) {
    record("dns", "blocked", "not attempted — Access protection is not verified; public hostname stays inactive");
    dnsStatus = "blocked";
  } else {
    const dnsLookup = await api.get(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(config.hostname)}`);
    if (!dnsLookup.ok) {
      record("dns", "blocked", describeFailure("token cannot read DNS records", dnsLookup));
      ownerActions.push(`Cloudflare token permission — ${PERMISSIONS.DNS_EDIT}; create the proxied CNAME ${config.hostname} -> ${expectedTarget}.`);
      dnsStatus = "blocked";
    } else {
      const existing = (Array.isArray(dnsLookup.result) ? dnsLookup.result : []).find(
        (candidate) => candidate.name === config.hostname,
      );
      if (existing) {
        dnsRecordId = existing.id ?? dnsRecordId;
        if (existing.type === "CNAME" && existing.content === expectedTarget && existing.proxied) {
          record("dns", "pass", "CNAME already points at the brain tunnel");
          dnsStatus = "ready";
        } else if (existing.content === expectedTarget) {
          record("dns", "warn", "CNAME target correct but not proxied; enable the orange cloud");
          dnsStatus = "warn";
        } else {
          record("dns", "conflict", `existing ${existing.type} ${existing.name} -> ${existing.content}; not overwriting`);
          dnsStatus = "conflict";
        }
      } else {
        const created = await api.post(`/zones/${zone.id}/dns_records`, {
          type: "CNAME",
          name: config.hostname,
          content: expectedTarget,
          proxied: true,
          ttl: 1,
          comment: DNS_COMMENT,
        });
        if (created.ok) {
          dnsRecordId = created.result?.id ?? null;
          record("dns", "created", "CNAME created (Access was verified first)");
          dnsStatus = "ready";
        } else {
          record("dns", "error", describeFailure("CNAME create failed", created));
          ownerActions.push(`Cloudflare token permission — ${PERMISSIONS.DNS_EDIT}; CNAME POST returned ${created.status || 0}${sanitizeErrors(created.errors)[0]?.code ? `, code ${sanitizeErrors(created.errors)[0].code}` : ""}.`);
          dnsStatus = "blocked";
        }
      }
    }
  }

  // ── Connector is never started by provisioning ──
  const startCommand = connectorCommand(config.home, config.tunnelName);
  const connectorReady = accessProtected && dnsStatus === "ready";
  record(
    "connector",
    connectorReady ? "pending" : "blocked",
    connectorReady
      ? `not started by this tool; start it separately after review: ${startCommand}`
      : "not started — Access/DNS must be ready before the connector is activated",
  );

  if (accessAud && apply) {
    const meta = join(config.home, "cloudflare", "access.json");
    (fs.writeSecret ?? defaultWriteSecret)(
      meta,
      JSON.stringify({ hostname: config.hostname, aud: accessAud }, null, 2),
    );
    artifacts.push(meta);
    record("access_meta", "stored", "AUD stored for the installer (not secret)");
  }

  // Persist non-secret resume state (no secrets, no tokens).
  if (apply) {
    saveState(config, fs, {
      version: 1,
      hostname: config.hostname,
      zone: config.zoneName,
      accountId,
      permissions: Object.fromEntries(
        Object.entries(permissions).map(([key, value]) => [
          key,
          { read: Boolean(value?.read), status: value?.status ?? 0, write: value?.write?.status ?? null },
        ]),
      ),
      tunnel: tunnel
        ? { name: config.tunnelName, id: tunnelId, credentials: resolveCredentialsPath(config.home, tunnelId), status: "ready" }
        : { status: "pending" },
      access: {
        appId: accessApp?.id ?? priorState.access?.appId ?? null,
        aud: accessAud,
        tokenId: serviceTokenId,
        policy: accessProtected ? "service-auth-only" : "pending",
        status: accessStatus,
      },
      dns: { status: dnsStatus, recordId: dnsRecordId },
      connector: { status: "stopped", startCommand },
      ingress: { path: join(config.home, "cloudflared", "config.yml") },
    });
    record("state", "stored", `resume state written to ${join(config.home, STATE_FILE)} (no secrets)`);
  }

  // Post-provision verification (opt-in so unit tests can isolate planning).
  if (apply && config.verify === true && !config.skipAccess) {
    const verification = await verifyAccessConfig({
      config: { ...config, accountId },
      api,
      fetchImpl: config.fetchImpl,
      localFetchImpl: config.localFetchImpl,
    });
    for (const step of verification.steps) record(`verify_${step.step}`, step.status, step.detail);
    ownerActions.push(...verification.ownerActions);
  }

  const status = ownerActions.length > 0 ? "blocked" : apply ? "ok" : "planned";
  return { status, steps, ownerActions, artifacts, permissions };
}

/**
 * Verifies the provisioned Access surface. Reads app, policy and token, checks
 * that the local proxy rejects unauthenticated requests, then probes the public
 * hostname. A 200 without credentials is a hard failure.
 */
export async function verifyAccessConfig({
  config,
  api,
  fetchImpl = globalThis.fetch,
  localFetchImpl = globalThis.fetch,
}) {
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
    add("access_app", "blocked", describeFailure("cannot read Access applications", apps));
    ownerActions.push(`Cloudflare token permission — ${PERMISSIONS.ACCESS_APPS_EDIT}.`);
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
    add("access_policy", "blocked", describeFailure("cannot read Access policies", policies));
    ownerActions.push(`Cloudflare token permission — ${PERMISSIONS.ACCESS_APPS_EDIT}.`);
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

  // Local layer: the proxy itself must reject an unauthenticated request.
  if (config.probeLocal !== false) {
    let status = 0;
    try {
      const response = await localFetchImpl("http://127.0.0.1:11435/api/tags", {
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      status = response.status;
    } catch {
      status = 0;
    }
    if (status === 0) add("local_edge", "pending", "local proxy not listening yet");
    else if (status === 401) add("local_edge", "pass", "local proxy rejects unauthenticated requests (401)");
    else if (status === 200) {
      add("local_edge", "fail", "local proxy answered 200 without credentials");
      ownerActions.push("CRITICAL: the local bridge answered without auth; stop it and fix config");
    } else add("local_edge", "warn", `local proxy returned ${status}`);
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
    } else if (status === 0) {
      add("edge", "pending", "public hostname not active yet (no DNS/connector)");
    } else {
      add("edge", "warn", `edge probe returned ${status}`);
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
      add("dns", "blocked", describeFailure("cannot read DNS records; remove the CNAME manually", records));
    } else {
      const record = (Array.isArray(records.result) ? records.result : []).find(
        (candidate) => candidate.name === config.hostname,
      );
      if (!record) add("dns", "pass", "no record to remove");
      else if (record.comment !== DNS_COMMENT) {
        add("dns", "skipped", "record was not created by the bridge; left untouched");
      } else if (!apply) {
        add("dns", "planned", `would delete CNAME ${config.hostname}`);
      } else {
        const deleted = await api.delete(`/zones/${zoneId}/dns_records/${record.id}`);
        add("dns", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge CNAME removed" : describeFailure("DNS delete failed", deleted));
      }
    }
  } else {
    add("dns", "blocked", "zone unresolved; remove the CNAME manually");
  }

  if (accountId) {
    const apps = await api.get(`/accounts/${accountId}/access/apps`);
    if (!apps.ok) {
      add("access_app", "blocked", describeFailure("cannot read Access applications; remove manually", apps));
    } else {
      const app = (Array.isArray(apps.result) ? apps.result : []).find(
        (candidate) => candidate.name === APP_NAME && candidate.domain === config.hostname,
      );
      if (!app) add("access_app", "pass", "no bridge application to remove");
      else if (!apply) add("access_app", "planned", `would delete Access application ${app.id}`);
      else {
        const deleted = await api.delete(`/accounts/${accountId}/access/apps/${app.id}`);
        add("access_app", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge application removed" : describeFailure("app delete failed", deleted));
      }
    }

    const tokens = await api.get(`/accounts/${accountId}/access/service_tokens`);
    if (!tokens.ok) {
      add("service_token", "blocked", describeFailure("cannot read Access service tokens; remove manually", tokens));
    } else {
      const token = findByName(tokens.result, SERVICE_TOKEN_NAME);
      if (!token) add("service_token", "pass", "no bridge token to remove");
      else if (!apply) add("service_token", "planned", `would delete service token ${token.id}`);
      else {
        const deleted = await api.delete(`/accounts/${accountId}/access/service_tokens/${token.id}`);
        add("service_token", deleted.ok ? "deleted" : "error", deleted.ok ? "bridge token removed" : describeFailure("token delete failed", deleted));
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

  const localFiles = [
    "cloudflared/config.yml",
    "cloudflared/tunnel.token",
    "cloudflare/access-token.json",
    "cloudflare/access.json",
    STATE_FILE,
    "health.json",
  ];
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
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
}

function parseArgs(argv) {
  const args = {
    apply: false,
    acceptFreeTier: false,
    skipAccess: false,
    rollback: false,
    verifyOnly: false,
    diagnose: false,
    yes: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--apply") args.apply = true;
    else if (value === "--accept-free-tier") args.acceptFreeTier = true;
    else if (value === "--skip-access") args.skipAccess = true;
    else if (value === "--rollback") args.rollback = true;
    else if (value === "--verify-only") args.verifyOnly = true;
    else if (value === "--diagnose") args.diagnose = true;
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
    diagnose: args.diagnose,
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
  if (result.status === "diagnosed") process.exit(0);
  process.exit(result.status === "error" ? 1 : result.status === "blocked" && args.apply ? 2 : 0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((error) => {
    console.error(`provision crashed: ${error.message}`);
    process.exit(1);
  });
}
