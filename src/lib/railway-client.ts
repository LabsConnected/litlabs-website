/**
 * Centralized Railway API authentication — the one place that decides
 * which header a Railway token goes in.
 *
 * Railway has two token types with different header requirements
 * (confirmed against docs.railway.com/reference/public-api, 2026-12-01):
 *   - Account/workspace/OAuth tokens: `Authorization: Bearer <token>`.
 *   - Project tokens (bound to one project+environment): a
 *     `Project-Access-Token` header. Sending a project token as a Bearer
 *     token fails with "Project Token not found" — it does not degrade
 *     gracefully, so guessing wrong is not a safe default.
 *
 * Every Railway GraphQL call in this codebase (deploy.ts,
 * railway-backend.ts, /api/deploy/trigger) must build its auth header
 * through this module, not inline `Authorization: Bearer`, so there is
 * exactly one place to get this right and exactly one place to extend
 * when Railway's token model changes again.
 */
import "server-only";

export type RailwayTokenType = "account" | "project";

export interface RailwayAuthResolution {
  ok: true;
  tokenType: RailwayTokenType;
  headers: Record<string, string>;
}

export interface RailwayAuthFailure {
  ok: false;
  error: string;
}

/**
 * Resolve the Railway token type from `RAILWAY_TOKEN_TYPE`. Unset means
 * "account" — this is the type every token in this codebase has used
 * until 2026-12-01's credential-separation work, so an unset value must
 * keep today's behavior rather than refusing deploys that were already
 * working. An explicitly set but unrecognized value is never guessed at;
 * it fails closed.
 */
export function resolveRailwayTokenType(
  env: Record<string, string | undefined> = process.env,
): { ok: true; tokenType: RailwayTokenType } | { ok: false; error: string } {
  const raw = env.RAILWAY_TOKEN_TYPE;
  if (!raw) return { ok: true, tokenType: "account" };
  if (raw === "account" || raw === "project") return { ok: true, tokenType: raw };
  return {
    ok: false,
    error: `RAILWAY_TOKEN_TYPE="${raw}" is not "account" or "project" — refusing to guess which auth header to use.`,
  };
}

/**
 * Build the auth header(s) for a Railway API request given a resolved
 * token type. Never both headers at once — Railway token validation is
 * documented as type-specific, and sending the wrong header for a given
 * token type is the actual failure mode this module exists to prevent.
 */
export function railwayAuthHeaders(
  token: string,
  tokenType: RailwayTokenType,
): Record<string, string> {
  if (tokenType === "project") {
    return { "Project-Access-Token": token };
  }
  return { Authorization: `Bearer ${token}` };
}

/**
 * One-call resolution: token + env → either the headers to send, or a
 * fail-closed error. Every call site should go through this rather than
 * composing resolveRailwayTokenType + railwayAuthHeaders itself, so a
 * missing token can never silently produce an unauthenticated request.
 */
export function resolveRailwayAuth(
  token: string | undefined,
  env: Record<string, string | undefined> = process.env,
): RailwayAuthResolution | RailwayAuthFailure {
  if (!token) {
    return { ok: false, error: "No Railway token provided." };
  }
  const resolved = resolveRailwayTokenType(env);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    tokenType: resolved.tokenType,
    headers: railwayAuthHeaders(token, resolved.tokenType),
  };
}
