/**
 * local-devices — pairing, listing, revocation, and the active-pairing
 * check that gates local project registration.
 *
 * supabaseAdmin is replaced by an in-memory table fake that implements
 * just the query shapes this module uses (eq/is/not filters, maybeSingle,
 * single, order, insert, update). The terminal-internal client is mocked
 * with a real Ed25519 keypair. The device fingerprint is sha256 over the
 * terminal server's public key — proof-of-possession pairing replaces the
 * old URL-derived identity, and the signature verification path is
 * genuinely exercised.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { generateKeyPairSync, createHash, sign as cryptoSign } from "node:crypto";

interface Row {
  id: string;
  user_id: string;
  name: string;
  fingerprint: string;
  paired_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  updated_at?: string;
}

const store: { rows: Row[] } = { rows: [] };
let idSeq = 0;

function applyFilters(rows: Row[], filters: Array<[string, unknown]>) {
  return rows.filter((r) =>
    filters.every(([col, val]) => (r as unknown as Record<string, unknown>)[col] === val),
  );
}

function makeQuery(_table: "local_devices") {
  const filters: Array<[string, unknown]> = [];
  let op: "select" | "insert" | "update" = "select";
  let insertRow: Partial<Row> | null = null;
  let updatePatch: Partial<Row> | null = null;
  let isNullCol: string | null = null;
  const notNullCols: string[] = [];
  let orderCol: string | null = null;
  let orderAsc = true;

  const run = () => {
    if (op === "insert" && insertRow) {
      const row: Row = {
        id: `dev-${++idSeq}`,
        user_id: "",
        name: "",
        fingerprint: "",
        paired_at: new Date().toISOString(),
        last_seen_at: null,
        revoked_at: null,
        ...insertRow,
      } as Row;
      store.rows.push(row);
      return { data: row, error: null };
    }
    let rows = applyFilters(store.rows, filters);
    if (isNullCol) {
      rows = rows.filter(
        (r) => (r as unknown as Record<string, unknown>)[isNullCol!] === null,
      );
    }
    for (const col of notNullCols) {
      rows = rows.filter(
        (r) => (r as unknown as Record<string, unknown>)[col] !== null &&
          (r as unknown as Record<string, unknown>)[col] !== undefined,
      );
    }
    if (op === "update" && updatePatch) {
      for (const r of rows) Object.assign(r, updatePatch);
      return { data: rows, error: null };
    }
    if (orderCol) {
      rows = [...rows].sort((a, b) =>
        orderAsc
          ? String((a as any)[orderCol!]).localeCompare(String((b as any)[orderCol!]))
          : String((b as any)[orderCol!]).localeCompare(String((a as any)[orderCol!])),
      );
    }
    return { data: rows, error: null };
  };

  const q: Record<string, unknown> = {
    select: () => q,
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return q;
    },
    is: (col: string, val: unknown) => {
      if (val === null) isNullCol = col;
      return q;
    },
    not: (col: string, operator: string, val: unknown) => {
      // Only the shape this module uses: .not(col, "is", null) → col IS NOT NULL.
      if (operator === "is" && val === null) {
        notNullCols.push(col);
      }
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderCol = col;
      orderAsc = opts?.ascending !== false;
      return q;
    },
    insert: (row: Partial<Row>) => {
      op = "insert";
      insertRow = row;
      return q;
    },
    update: (patch: Partial<Row>) => {
      op = "update";
      updatePatch = patch;
      return q;
    },
    maybeSingle: async () => {
      const { data } = run() as { data: Row[] | Row | null };
      const rows = Array.isArray(data) ? data : data ? [data] : [];
      return { data: rows[0] ?? null, error: null };
    },
    single: async () => {
      const { data } = run() as { data: Row[] | Row | null };
      const rows = Array.isArray(data) ? data : data ? [data] : [];
      return { data: rows[0] ?? null, error: rows[0] ? null : { message: "not found" } };
    },
    then: (resolve: (v: unknown) => void) => resolve(run()),
  };
  return q;
}

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: () => makeQuery("local_devices") },
}));

// The device identity is cryptographic: pairLocalDevice fetches the
// device pubkey, asks it to sign a nonce, and verifies. The mock below
// stands in for the terminal server with a real Ed25519 keypair so the
// signature check exercises the genuine verification path.
const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const TEST_PUBLIC_KEY = publicKey;
const TEST_PRIVATE_KEY = privateKey;
const TEST_FINGERPRINT = createHash("sha256")
  .update(`litt-local-device:${TEST_PUBLIC_KEY}`)
  .digest("hex");

// Mutable stand-ins so individual tests can simulate a wrong key,
// a bad signature, or a lying fingerprint.
let mockIdentity: { fingerprint: string; publicKey: string } = {
  fingerprint: TEST_FINGERPRINT,
  publicKey: TEST_PUBLIC_KEY,
};
let mockSign: (nonce: string) => Promise<string> = async (nonce: string) =>
  cryptoSign(null, Buffer.from(nonce, "utf-8"), TEST_PRIVATE_KEY).toString("base64");

vi.mock("@/lib/terminal-internal-client", () => ({
  getLocalDeviceIdentityInternal: async () => mockIdentity,
  requestDeviceEnrollmentChallengeInternal: async () => "test-enrollment-nonce",
  signLocalDeviceNonceInternal: (nonce: string) => mockSign(nonce),
  setLocalWorkspaceDeviceAccessInternal: async () => {},
}));

import {
  pairLocalDevice,
  pairLocalDeviceFromRelayClaim,
  listLocalDevices,
  revokeLocalDevice,
  getActivePairedDevice,
} from "./local-devices";

const USER = "user_abc";
const OTHER = "user_xyz";

beforeEach(() => {
  store.rows = [];
  idSeq = 0;
  mockIdentity = { fingerprint: TEST_FINGERPRINT, publicKey: TEST_PUBLIC_KEY };
  mockSign = async (nonce: string) =>
    cryptoSign(null, Buffer.from(nonce, "utf-8"), TEST_PRIVATE_KEY).toString("base64");
});

describe("pairLocalDevice", () => {
  it("creates a pairing with a server-derived fingerprint", async () => {
    const device = await pairLocalDevice(USER, "my-pc");
    expect(device.userId).toBe(USER);
    expect(device.name).toBe("my-pc");
    expect(device.fingerprint).toBe(TEST_FINGERPRINT);
    expect(device.publicKey).toBe(TEST_PUBLIC_KEY);
    expect(device.revokedAt).toBeNull();
  });

  it("re-pairing the same fingerprint updates, never duplicates", async () => {
    const a = await pairLocalDevice(USER);
    const b = await pairLocalDevice(USER, "renamed");
    expect(b.id).toBe(a.id);
    expect(b.name).toBe("renamed");
    expect(store.rows).toHaveLength(1);
  });

  it("restores a revoked pairing on re-pair", async () => {
    const a = await pairLocalDevice(USER);
    await revokeLocalDevice(USER, a.id);
    const b = await pairLocalDevice(USER);
    expect(b.id).toBe(a.id);
    expect(b.revokedAt).toBeNull();
    expect(store.rows).toHaveLength(1);
  });

  it("rejects a device that cannot prove possession of its keypair", async () => {
    // A MITM or foreign terminal-server answers identity fetches but
    // signs with a different key — the signature must not verify.
    const other = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    mockSign = async (nonce: string) =>
      cryptoSign(null, Buffer.from(nonce, "utf-8"), other.privateKey).toString("base64");
    await expect(pairLocalDevice(USER)).rejects.toThrow(/identity proof failed/i);
    expect(store.rows).toHaveLength(0);
  });

  it("rejects a fingerprint that is not the hash of the advertised public key", async () => {
    mockIdentity = {
      fingerprint: "0".repeat(64),
      publicKey: TEST_PUBLIC_KEY,
    };
    await expect(pairLocalDevice(USER)).rejects.toThrow(/fingerprint does not match/i);
    expect(store.rows).toHaveLength(0);
  });

  it("rejects a signature over the wrong nonce", async () => {
    // Signs a fixed attacker-chosen string instead of the issued nonce.
    mockSign = async () =>
      cryptoSign(null, Buffer.from("forged", "utf-8"), TEST_PRIVATE_KEY).toString("base64");
    await expect(pairLocalDevice(USER)).rejects.toThrow(/identity proof failed/i);
    expect(store.rows).toHaveLength(0);
  });
});

describe("revokeLocalDevice", () => {
  it("revokes only for the owning user", async () => {
    const device = await pairLocalDevice(USER);
    expect(await revokeLocalDevice(OTHER, device.id)).toBe(false);
    expect((await getActivePairedDevice(USER, device.id))?.revokedAt).toBeNull();
    expect(await revokeLocalDevice(USER, device.id)).toBe(true);
    expect(await getActivePairedDevice(USER, device.id)).toBeNull();
  });

  it("returns false for unknown devices", async () => {
    expect(await revokeLocalDevice(USER, "dev-nope")).toBe(false);
  });
});

describe("getActivePairedDevice", () => {
  it("returns the device only when paired, owned, and not revoked", async () => {
    const device = await pairLocalDevice(USER);
    expect((await getActivePairedDevice(USER, device.id))?.id).toBe(device.id);
    expect(await getActivePairedDevice(OTHER, device.id)).toBeNull();
    await revokeLocalDevice(USER, device.id);
    expect(await getActivePairedDevice(USER, device.id)).toBeNull();
  });
});

describe("listLocalDevices", () => {
  it("lists only the caller's devices, newest first", async () => {
    await pairLocalDevice(USER, "one");
    await pairLocalDevice(OTHER, "theirs");
    const list = await listLocalDevices(USER);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("one");
  });
});

describe("pairLocalDeviceFromRelayClaim", () => {
  const relayClaim = {
    fingerprint: TEST_FINGERPRINT,
    publicKey: TEST_PUBLIC_KEY,
    name: "remote-pc",
    claimedAt: new Date().toISOString(),
  };

  it("registers a relay device for the claiming user", async () => {
    const device = await pairLocalDeviceFromRelayClaim(USER, relayClaim);
    expect(device.userId).toBe(USER);
    expect(device.transport).toBe("relay");
    expect(device.fingerprint).toBe(TEST_FINGERPRINT);
    expect(device.revokedAt).toBeNull();
    // LAN pairing of the same fingerprint is a different transport —
    // the relay claim must not be reachable by another user.
    expect(await getActivePairedDevice(OTHER, device.id)).toBeNull();
  });

  it("re-claiming the same fingerprint updates, never duplicates", async () => {
    const a = await pairLocalDeviceFromRelayClaim(USER, relayClaim);
    const b = await pairLocalDeviceFromRelayClaim(USER, { ...relayClaim, name: "renamed" });
    expect(b.id).toBe(a.id);
    expect(b.name).toBe("renamed");
    expect(store.rows).toHaveLength(1);
  });

  it("restores a revoked relay device on re-claim", async () => {
    const a = await pairLocalDeviceFromRelayClaim(USER, relayClaim);
    await revokeLocalDevice(USER, a.id);
    const b = await pairLocalDeviceFromRelayClaim(USER, relayClaim);
    expect(b.id).toBe(a.id);
    expect(b.revokedAt).toBeNull();
  });

  it("rejects a claim whose fingerprint is not the public-key hash", async () => {
    await expect(
      pairLocalDeviceFromRelayClaim(USER, { ...relayClaim, fingerprint: "f".repeat(64) }),
    ).rejects.toThrow(/fingerprint does not match/i);
    expect(store.rows).toHaveLength(0);
  });
});
