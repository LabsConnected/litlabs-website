/**
 * Maps the API operations the provisioner actually performs to the Cloudflare
 * token permission that covers them. Used by the scope test so the owner
 * checklist cannot drift from the code: an unmapped operation fails the suite.
 *
 * A token with *Edit* covers the corresponding *Read* operation, which is why
 * reads and writes map to the same Edit permission here.
 */

export const PERMISSIONS = {
  ZONE_READ: "Zone:Read",
  DNS_EDIT: "Zone:DNS:Edit",
  ACCESS_APPS_EDIT: "Access: Apps and Policies:Edit",
  ACCESS_TOKENS_EDIT: "Access: Service Tokens:Edit",
  ACCESS_ORG_READ: "Access: Organizations, Identity Providers, and Groups:Read",
  ACCOUNT_READ: "Account Settings:Read (only when --account is omitted)",
};

/**
 * Returns:
 *   null        — no account/zone permission needed (token self-check)
 *   string      — required permission
 *   undefined   — unmapped operation (the audit fails)
 */
export function permissionFor(method, rawPath) {
  const path = String(rawPath).split("?")[0];
  const verb = String(method).toUpperCase();

  if (/^\/user\/tokens\/verify$/.test(path)) return null;
  if (/^\/accounts\/?$/.test(path)) return PERMISSIONS.ACCOUNT_READ;
  if (/^\/zones\/?$/.test(path) && verb === "GET") return PERMISSIONS.ZONE_READ;
  if (/^\/zones\/[^/]+\/dns_records(\/[^/]+)?$/.test(path)) return PERMISSIONS.DNS_EDIT;
  if (/^\/accounts\/[^/]+\/access\/organizations$/.test(path)) return PERMISSIONS.ACCESS_ORG_READ;
  if (/^\/accounts\/[^/]+\/access\/service_tokens(\/[^/]+)?$/.test(path)) {
    return PERMISSIONS.ACCESS_TOKENS_EDIT;
  }
  if (/^\/accounts\/[^/]+\/access\/apps(\/[^/]+)?(\/policies(\/[^/]+)?)?$/.test(path)) {
    return PERMISSIONS.ACCESS_APPS_EDIT;
  }
  return undefined;
}

export function auditOperations(operations) {
  const required = new Set();
  const unmapped = [];
  for (const operation of operations) {
    const permission = permissionFor(operation.method, operation.path);
    if (permission === undefined) {
      unmapped.push(`${operation.method} ${operation.path}`);
    } else if (permission) {
      required.add(permission);
    }
  }
  return { required: [...required].sort(), unmapped };
}

/** Tunnel operations run through the cloudflared CLI (cert.pem), not the API token. */
export const TUNNEL_OPERATIONS = [
  "cloudflared tunnel list",
  "cloudflared tunnel create litt-brain",
  "cloudflared tunnel token litt-brain",
  "cloudflared tunnel delete litt-brain",
];
