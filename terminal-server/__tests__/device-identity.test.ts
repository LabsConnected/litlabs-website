import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, verify as cryptoVerify } from "node:crypto";
import {
  consumeEnrollmentNonce,
  ENROLLMENT_NONCE_TTL_MS,
  getDeviceIdentity,
  issueEnrollmentNonce,
  signDeviceNonce,
} from "../device-identity";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "litt-device-id-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("device-identity", () => {
  it("generates a stable Ed25519 identity per workspace root", () => {
    const a = getDeviceIdentity(dir);
    const b = getDeviceIdentity(dir);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.publicKeyPem).toBe(b.publicKeyPem);
    expect(a.fingerprint).toBe(
      createHash("sha256").update(`litt-local-device:${a.publicKeyPem}`).digest("hex"),
    );
    expect(a.publicKeyPem).toContain("BEGIN PUBLIC KEY");
  });

  it("persists the keypair so identity survives a module reload", async () => {
    const first = getDeviceIdentity(dir);
    const keyFile = join(dir, ".litt-device-key.json");
    expect(existsSync(keyFile)).toBe(true);
    const persisted = JSON.parse(readFileSync(keyFile, "utf-8")) as {
      privateKey: string;
      publicKey: string;
    };
    expect(persisted.publicKey).toBe(first.publicKeyPem);

    // Drop the in-memory cache and re-import: identity must come back
    // from the persisted key file, not a fresh keypair.
    vi.resetModules();
    const reloaded = await import("../device-identity");
    const second = reloaded.getDeviceIdentity(dir);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.publicKeyPem).toBe(first.publicKeyPem);

    const nonce = "test-nonce-123";
    const sig = reloaded.signDeviceNonce(dir, nonce);
    expect(
      cryptoVerify(null, Buffer.from(nonce, "utf-8"), second.publicKeyPem, Buffer.from(sig, "base64")),
    ).toBe(true);
  });

  it("different roots produce different identities", () => {
    const other = mkdtempSync(join(tmpdir(), "litt-device-id-other-"));
    try {
      expect(getDeviceIdentity(dir).fingerprint).not.toBe(getDeviceIdentity(other).fingerprint);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("rejects a signature over a different nonce", () => {
    const identity = getDeviceIdentity(dir);
    const sig = signDeviceNonce(dir, "nonce-a");
    expect(
      cryptoVerify(null, Buffer.from("nonce-b", "utf-8"), identity.publicKeyPem, Buffer.from(sig, "base64")),
    ).toBe(false);
  });
});

describe("enrollment nonce store", () => {
  it("consumes an issued nonce exactly once", () => {
    const nonce = issueEnrollmentNonce();
    expect(consumeEnrollmentNonce(nonce)).toBe(true);
    // Replay of the same nonce must fail — single-use.
    expect(consumeEnrollmentNonce(nonce)).toBe(false);
  });

  it("rejects self-chosen nonces the device never issued", () => {
    expect(consumeEnrollmentNonce("attacker-chosen")).toBe(false);
    expect(consumeEnrollmentNonce("")).toBe(false);
  });

  it("rejects expired nonces and issues unique values", () => {
    const t0 = 1_000_000;
    const nonce = issueEnrollmentNonce(t0);
    expect(consumeEnrollmentNonce(nonce, t0 + ENROLLMENT_NONCE_TTL_MS + 1)).toBe(false);
    const a = issueEnrollmentNonce();
    const b = issueEnrollmentNonce();
    expect(a).not.toBe(b);
  });
});
