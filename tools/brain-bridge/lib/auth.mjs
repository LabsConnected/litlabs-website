/**
 * The two authentication layers for the Bridge.
 *
 *  1. Cloudflare Access service-token JWT (`Cf-Access-Jwt-Assertion`). Verified
 *     locally against the Access certificate set, including signature, issuer,
 *     audience and expiry. Cloudflare validates it at the edge too; verifying
 *     here means a misconfigured Access app cannot silently open the bridge.
 *  2. Shared secret (`X-LiTT-Bridge-Secret`), compared in constant time.
 *
 * Both must pass. Verification failures never fall through to allow.
 */

import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from "node:crypto";

export class AccessUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = "AccessUnavailable";
  }
}

/**
 * Constant-time comparison. Hashing both sides first removes the length side
 * channel that a direct timingSafeEqual call would expose.
 */
export function secretMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function b64urlToBuffer(part) {
  return Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function decodeJsonSegment(segment) {
  try {
    const parsed = JSON.parse(b64urlToBuffer(segment).toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Builds a verifier for Cloudflare Access JWTs.
 *
 * @param {object} options
 * @param {string} options.teamDomain    e.g. "master-lit.cloudflareaccess.com"
 * @param {string} options.aud           Access application audience (AUD) tag
 * @param {string} options.certsUrl      Access certs endpoint (overridable for tests)
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now]
 */
export function createAccessVerifier({
  teamDomain,
  aud,
  certsUrl,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheMs = 3600000,
}) {
  let cache = null;
  let cacheAt = 0;
  let inflight = null;

  async function fetchKeys() {
    let response;
    try {
      response = await fetchImpl(certsUrl, { signal: AbortSignal.timeout(5000) });
    } catch (err) {
      throw new AccessUnavailable(`Access certs fetch failed: ${err?.message ?? "network error"}`);
    }
    if (!response || !response.ok) {
      throw new AccessUnavailable(`Access certs endpoint returned ${response?.status ?? "no response"}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new AccessUnavailable("Access certs response was not JSON");
    }
    const keys = Array.isArray(payload?.keys) ? payload.keys : [];
    if (keys.length === 0) throw new AccessUnavailable("Access certs response contained no keys");
    return keys;
  }

  async function getKeys() {
    const at = now();
    if (cache && at - cacheAt < cacheMs) return cache;
    if (!inflight) {
      inflight = fetchKeys()
        .then((keys) => {
          cache = keys;
          cacheAt = now();
          return keys;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  return async function verifyAccessAssertion(token) {
    if (typeof token !== "string" || token.trim() === "") {
      return { ok: false, code: "access_missing" };
    }
    const parts = token.trim().split(".");
    if (parts.length !== 3) return { ok: false, code: "access_malformed" };

    const header = decodeJsonSegment(parts[0]);
    const claims = decodeJsonSegment(parts[1]);
    if (!header || !claims) return { ok: false, code: "access_malformed" };

    // Only RS256 is issued by Cloudflare Access. Reject "none", HS* and
    // algorithm confusion before any key material is touched.
    if (header.alg !== "RS256") return { ok: false, code: "access_bad_alg" };
    if (typeof header.kid !== "string" || !header.kid) return { ok: false, code: "access_missing_kid" };

    const keys = await getKeys();
    const jwk = keys.find((candidate) => candidate && candidate.kid === header.kid);
    if (!jwk) return { ok: false, code: "access_unknown_key" };

    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk, format: "jwk" });
    } catch {
      return { ok: false, code: "access_key_invalid" };
    }

    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    let valid = false;
    try {
      valid = verifySignature("RSA-SHA256", signingInput, publicKey, b64urlToBuffer(parts[2]));
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, code: "access_bad_signature" };

    const seconds = Math.floor(now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp <= seconds) {
      return { ok: false, code: "access_expired" };
    }
    if (typeof claims.nbf === "number" && claims.nbf > seconds + 60) {
      return { ok: false, code: "access_not_yet_valid" };
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(aud)) return { ok: false, code: "access_bad_audience" };
    if (claims.iss !== `https://${teamDomain}`) return { ok: false, code: "access_bad_issuer" };

    return {
      ok: true,
      claims: { sub: claims.sub, email: claims.email, type: claims.type },
    };
  };
}
