/**
 * bridge-relay protocol — agent auth verification and pairing codes.
 * Exercises the real Ed25519 signature path the relay uses before it
 * binds a device fingerprint to a connection.
 */

import { describe, it, expect } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  fingerprintForPublicKey,
  generatePairingCode,
  verifyAgentAuth,
} from "../bridge-relay/protocol";

const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const NONCE = "dGVzdC1ub25jZQ";

function authMsg(overrides: Record<string, unknown> = {}) {
  return {
    type: "auth" as const,
    publicKey,
    name: "test-pc",
    signature: cryptoSign(null, Buffer.from(NONCE, "utf-8"), privateKey).toString("base64"),
    ...overrides,
  };
}

describe("verifyAgentAuth", () => {
  it("accepts a valid signature over the relay-issued nonce", () => {
    const result = verifyAgentAuth(authMsg(), NONCE);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fingerprint).toBe(fingerprintForPublicKey(publicKey));
      expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("rejects a signature over a different nonce", () => {
    const result = verifyAgentAuth(authMsg(), "b3RoZXItbm9uY2U");
    expect(result.ok).toBe(false);
  });

  it("rejects a signature from a different key", () => {
    const other = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const forged = cryptoSign(null, Buffer.from(NONCE, "utf-8"), other.privateKey).toString("base64");
    const result = verifyAgentAuth(authMsg({ signature: forged }), NONCE);
    expect(result.ok).toBe(false);
  });

  it("rejects malformed public keys and missing fields", () => {
    expect(verifyAgentAuth(authMsg({ publicKey: "not-a-key" }), NONCE).ok).toBe(false);
    expect(verifyAgentAuth({ type: "auth", name: "x" } as never, NONCE).ok).toBe(false);
  });
});

describe("generatePairingCode", () => {
  it("produces unambiguous-alphabet codes of the requested length", () => {
    const code = generatePairingCode(8);
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    expect(generatePairingCode(8)).not.toBe(code);
  });
});
