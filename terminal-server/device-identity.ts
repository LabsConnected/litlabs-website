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

import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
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
