/**
 * Local Project Bridge — cryptographic device identity.
 *
 * The terminal server holds a persistent Ed25519 keypair (generated on
 * first use, stored under the workspace root with owner-only perms).
 * The public key is the device's identity: the pairing fingerprint is
 * sha256("litt-local-device:" + publicKeyPem), so it is unique per
 * install, cannot be derived from the service URL, and survives URL or
 * port changes. The private key never leaves this process/directory.
 *
 * Pairing proves possession: Next.js asks this server to sign a random
 * nonce and verifies the signature against the advertised public key.
 */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DeviceIdentity {
  /** sha256("litt-local-device:" + publicKeyPem). */
  fingerprint: string;
  /** Ed25519 public key, SPKI PEM. */
  publicKeyPem: string;
}

interface PersistedKeyPair {
  privateKey: string;
  publicKey: string;
}

const cache = new Map<string, { privateKey: KeyObject; identity: DeviceIdentity }>();

function keyPath(workspaceRoot: string): string {
  return join(workspaceRoot, ".litt-device-key.json");
}

function loadOrCreateKeyPair(workspaceRoot: string): { privateKey: KeyObject; publicKeyPem: string } {
  const hit = cache.get(workspaceRoot);
  if (hit) return { privateKey: hit.privateKey, publicKeyPem: hit.identity.publicKeyPem };

  const file = keyPath(workspaceRoot);
  let persisted: PersistedKeyPair | null = null;
  if (existsSync(file)) {
    try {
      persisted = JSON.parse(readFileSync(file, "utf-8")) as PersistedKeyPair;
    } catch {
      persisted = null;
    }
  }

  let privateKeyPem: string;
  let publicKeyPem: string;
  if (persisted?.privateKey && persisted?.publicKey) {
    privateKeyPem = persisted.privateKey;
    publicKeyPem = persisted.publicKey;
  } else {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    privateKeyPem = privateKey;
    publicKeyPem = publicKey;
    mkdirSync(dirname(file), { recursive: true });
    // Owner-only: this file IS the device identity. mode 0600 on POSIX;
    // on Windows the ACL still restricts to the service account.
    writeFileSync(
      file,
      JSON.stringify({ privateKey: privateKeyPem, publicKey: publicKeyPem } satisfies PersistedKeyPair),
      { mode: 0o600 },
    );
  }

  const privateKey = createPrivateKey(privateKeyPem);
  const fingerprint = createHash("sha256")
    .update(`litt-local-device:${publicKeyPem}`)
    .digest("hex");
  const identity: DeviceIdentity = { fingerprint, publicKeyPem };
  cache.set(workspaceRoot, { privateKey, identity });
  return { privateKey, publicKeyPem };
}

/** Public identity of this device. */
export function getDeviceIdentity(workspaceRoot: string): DeviceIdentity {
  loadOrCreateKeyPair(workspaceRoot);
  return cache.get(workspaceRoot)!.identity;
}

/** Sign an arbitrary nonce with the device private key (base64). */
export function signDeviceNonce(workspaceRoot: string, nonce: string): string {
  const { privateKey } = loadOrCreateKeyPair(workspaceRoot);
  return cryptoSign(null, Buffer.from(nonce, "utf-8"), privateKey).toString("base64");
}

/**
 * Device-enrollment nonce store. The device only signs nonces it
 * issued itself, so a stolen service key alone cannot turn the sign
 * endpoint into a general signing oracle. Nonces are single-use and
 * expire after ENROLLMENT_NONCE_TTL_MS.
 */
const enrollmentNonces = new Map<string, number>();
export const ENROLLMENT_NONCE_TTL_MS = 2 * 60 * 1000;
const ENROLLMENT_NONCE_MAX = 256;

/** Issue a fresh single-use enrollment nonce. */
export function issueEnrollmentNonce(now: number = Date.now()): string {
  // Opportunistic sweep so the map cannot grow unboundedly.
  for (const [n, exp] of enrollmentNonces) {
    if (exp <= now) enrollmentNonces.delete(n);
  }
  if (enrollmentNonces.size >= ENROLLMENT_NONCE_MAX) {
    enrollmentNonces.clear();
  }
  const nonce = randomBytes(24).toString("base64url");
  enrollmentNonces.set(nonce, now + ENROLLMENT_NONCE_TTL_MS);
  return nonce;
}

/**
 * Consume an enrollment nonce. Returns true exactly once per issued,
 * unexpired nonce — replayed, self-chosen, and expired nonces all
 * return false.
 */
export function consumeEnrollmentNonce(nonce: string, now: number = Date.now()): boolean {
  const expiresAt = enrollmentNonces.get(nonce);
  if (expiresAt === undefined) return false;
  enrollmentNonces.delete(nonce);
  return expiresAt > now;
}
