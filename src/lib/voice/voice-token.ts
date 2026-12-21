import { createHash, createHmac } from "crypto";

/**
 * Voice token minting — the ONLY place voice tokens are built.
 *
 * The token payload is a closed shape: `sub`, `iat`, `exp`. Nothing else
 * can be added through this helper — in particular, provider credentials
 * (e.g. INWORLD_API_KEY) must never travel inside the token. The payload
 * is base64url-encoded, not encrypted, so anything placed in it is
 * readable by whoever holds the token. The voice server
 * (voice-server/server.mjs) reads only `sub` and `exp` and uses its own
 * INWORLD_API_KEY environment variable.
 */

export const VOICE_TOKEN_TTL_SECONDS = 3 * 60;

export interface VoiceTokenPayload {
  sub: string;
  iat: number;
  exp: number;
}

export interface MintedVoiceToken {
  token: string;
  payload: VoiceTokenPayload;
  /** Token expiry as epoch milliseconds (payload.exp * 1000). */
  expiresAt: number;
}

/**
 * Read and validate VOICE_AUTH_SECRET. Throws when it is missing or
 * shorter than 32 characters (the voice server enforces the same floor).
 */
export function getVoiceAuthSecret(): string {
  const secret = process.env.VOICE_AUTH_SECRET ?? "";
  if (secret.length < 32) {
    throw new Error("VOICE_AUTH_SECRET must contain at least 32 characters");
  }
  return secret;
}

/**
 * Build the token payload for a user. The returned object has exactly
 * three keys — `sub`, `iat`, `exp` — by construction.
 */
export function buildVoiceTokenPayload(
  userId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  ttlSeconds: number = VOICE_TOKEN_TTL_SECONDS,
): VoiceTokenPayload {
  return {
    sub: userId,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
}

/**
 * Mint a signed voice token: `<base64url(payload)>.<base64url(hmac)>`,
 * HMAC-SHA256 keyed with the supplied VOICE_AUTH_SECRET — the same
 * scheme the voice server verifies.
 */
export function mintVoiceToken(
  userId: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  ttlSeconds: number = VOICE_TOKEN_TTL_SECONDS,
): MintedVoiceToken {
  const payload = buildVoiceTokenPayload(userId, nowSeconds, ttlSeconds);
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return {
    token: `${encoded}.${sig}`,
    payload,
    expiresAt: payload.exp * 1000,
  };
}

/**
 * Non-reversible fingerprint of the signing secret. Lets the client
 * compare it against the voice proxy's own fingerprint to detect a
 * VOICE_AUTH_SECRET mismatch — the #1 cause of WebSocket close 4001.
 * 12 hex chars of SHA-256: enough to compare, useless for recovering
 * a >= 32-char secret.
 */
export function voiceSecretFingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}
