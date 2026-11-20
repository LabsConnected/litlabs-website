/**
 * Relay durable state store.
 *
 * Three kinds of relay state, with different consistency needs:
 *
 *   - Revocation: MUST survive restarts and multi-instance failover —
 *     a revoked device that reconnects to a fresh relay instance must
 *     still be rejected. Fail-closed: store errors deny access.
 *   - Pairing codes/claims: short-lived but must be visible to ANY
 *     instance, because the Studio pairing-code POST, the agent WS
 *     connect, and the claim poll can each land on different instances
 *     behind a load balancer.
 *   - Device presence: which relay instance owns each live agent
 *     socket. Shared so any instance can forward calls for a device
 *     connected elsewhere (authenticated inter-instance forwarding).
 *
 * Backends:
 *   - BRIDGE_RELAY_DATABASE_URL set  → Postgres (shared, multi-instance,
 *                                     `clustered` = true)
 *   - otherwise                     → in-memory (single instance only;
 *                                     BRIDGE_RELAY_STATE_FILE persists
 *                                     revocations across restarts but
 *                                     does NOT cluster)
 */

import { Client } from "pg";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PairingClaimRecord {
  fingerprint: string;
  publicKey: string;
  name: string;
  claimedAt: number;
}

export interface DeviceOwner {
  instanceId: string;
  instanceUrl: string;
  lastSeen: number;
}

export type RelayStoreBackend = "postgres" | "file" | "memory";

export interface RelayStateStore {
  readonly backend: RelayStoreBackend;
  /** True when state is shared across relay instances (Postgres). */
  readonly clustered: boolean;
  /** All currently-revoked device fingerprints. */
  loadRevoked(): Promise<Set<string>>;
  /** Authoritative check — clustered backends query the shared table so
   *  revocations written by ANY relay instance are honored. */
  isRevoked(fingerprint: string): Promise<boolean>;
  setRevoked(fingerprint: string, revoked: boolean): Promise<void>;

  /* ---- pairing codes + claims (shared when clustered) ---- */
  /** Register a single-use pairing code hash. */
  createPairingCode(codeHash: string, expiresAtMs: number): Promise<void>;
  /** Atomically consume an unexpired, unclaimed code and record the
   *  claim. Returns true iff this call consumed the code. */
  consumePairingCode(
    codeHash: string,
    claim: { fingerprint: string; publicKey: string; name: string },
    nowMs: number,
  ): Promise<boolean>;
  /** Single-read claim fetch — first poll consumes it. */
  takeClaim(codeHash: string): Promise<PairingClaimRecord | null>;

  /* ---- device presence (which instance owns the live socket) ---- */
  registerPresence(fingerprint: string, instanceId: string, instanceUrl: string, nowMs: number): Promise<void>;
  /** Refresh last_seen — no-op if another instance now owns the device. */
  heartbeatPresence(fingerprint: string, instanceId: string, nowMs: number): Promise<void>;
  /** Remove presence. Pass instanceId to only clear OUR registration. */
  clearPresence(fingerprint: string, instanceId?: string): Promise<void>;
  /** Owner lookup; only returns registrations fresher than maxAgeMs. */
  findOwner(fingerprint: string, maxAgeMs: number, nowMs: number): Promise<DeviceOwner | null>;

  close(): Promise<void>;
}

const FP_RE = /^[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

/* ---------------- in-memory/file backend (single instance) ---------------- */

class JsonFileStore implements RelayStateStore {
  readonly backend: RelayStoreBackend;
  readonly clustered = false;

  private readonly revoked = new Set<string>();
  private writeTimer: NodeJS.Timeout | null = null;

  // Pairing + presence are ephemeral — always in-memory even when
  // revocations persist to the JSON file (single-instance semantics).
  private readonly pairing = new Map<
    string,
    { expiresAtMs: number; claim: PairingClaimRecord | null }
  >();
  private readonly presence = new Map<
    string,
    { instanceId: string; instanceUrl: string; lastSeen: number }
  >();

  constructor(private readonly stateFile: string) {
    this.backend = stateFile ? "file" : "memory";
    if (stateFile) {
      try {
        const raw = JSON.parse(readFileSync(stateFile, "utf-8")) as { revoked?: string[] };
        for (const fp of raw.revoked ?? []) {
          if (FP_RE.test(fp)) this.revoked.add(fp);
        }
      } catch {
        // Missing/corrupt state → start empty; Next re-pushes authz on
        // the next revoke/re-pair event.
      }
    }
  }

  async loadRevoked(): Promise<Set<string>> {
    return new Set(this.revoked);
  }

  async isRevoked(fingerprint: string): Promise<boolean> {
    return this.revoked.has(fingerprint);
  }

  async setRevoked(fingerprint: string, revoked: boolean): Promise<void> {
    if (revoked) this.revoked.add(fingerprint);
    else this.revoked.delete(fingerprint);
    this.persist();
  }

  private persist(): void {
    if (!this.stateFile || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try {
        mkdirSync(dirname(this.stateFile), { recursive: true });
        writeFileSync(
          this.stateFile,
          JSON.stringify({ revoked: [...this.revoked] }, null, 2),
          { mode: 0o600 },
        );
      } catch {
        // Best-effort; the in-memory set still enforces.
      }
    }, 250);
    this.writeTimer.unref();
  }

  async createPairingCode(codeHash: string, expiresAtMs: number): Promise<void> {
    const now = Date.now();
    for (const [h, p] of this.pairing) {
      if (p.expiresAtMs <= now && !p.claim) this.pairing.delete(h);
    }
    this.pairing.set(codeHash, { expiresAtMs, claim: null });
  }

  async consumePairingCode(
    codeHash: string,
    claim: { fingerprint: string; publicKey: string; name: string },
    nowMs: number,
  ): Promise<boolean> {
    const p = this.pairing.get(codeHash);
    if (!p || p.claim || p.expiresAtMs <= nowMs) return false;
    p.claim = { ...claim, claimedAt: nowMs };
    return true;
  }

  async takeClaim(codeHash: string): Promise<PairingClaimRecord | null> {
    const p = this.pairing.get(codeHash);
    if (!p?.claim) return null;
    this.pairing.delete(codeHash);
    return p.claim;
  }

  async registerPresence(
    fingerprint: string,
    instanceId: string,
    instanceUrl: string,
    nowMs: number,
  ): Promise<void> {
    this.presence.set(fingerprint, { instanceId, instanceUrl, lastSeen: nowMs });
  }

  async heartbeatPresence(fingerprint: string, instanceId: string, nowMs: number): Promise<void> {
    const p = this.presence.get(fingerprint);
    if (p && p.instanceId === instanceId) p.lastSeen = nowMs;
  }

  async clearPresence(fingerprint: string, instanceId?: string): Promise<void> {
    const p = this.presence.get(fingerprint);
    if (p && (!instanceId || p.instanceId === instanceId)) this.presence.delete(fingerprint);
  }

  async findOwner(
    fingerprint: string,
    maxAgeMs: number,
    nowMs: number,
  ): Promise<DeviceOwner | null> {
    const p = this.presence.get(fingerprint);
    if (!p || nowMs - p.lastSeen > maxAgeMs) return null;
    return { instanceId: p.instanceId, instanceUrl: p.instanceUrl, lastSeen: p.lastSeen };
  }

  async close(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
  }
}

/* ---------------- Postgres backend (shared, multi-instance) ---------------- */

const REVOKED_TABLE = "bridge_relay_revoked";
const PAIRING_TABLE = "bridge_relay_pairing";
const PRESENCE_TABLE = "bridge_relay_presence";

class PostgresStore implements RelayStateStore {
  readonly backend = "postgres" as const;
  readonly clustered = true;

  private client: Client | null = null;
  private ready: Promise<Client> | null = null;

  constructor(private readonly connectionString: string) {}

  private db(): Promise<Client> {
    if (!this.ready) {
      this.ready = (async () => {
        const client = new Client({ connectionString: this.connectionString });
        await client.connect();
        await client.query(
          `CREATE TABLE IF NOT EXISTS ${REVOKED_TABLE} (
             fingerprint text PRIMARY KEY,
             revoked boolean NOT NULL,
             updated_at timestamptz NOT NULL DEFAULT now()
           )`,
        );
        await client.query(
          `CREATE TABLE IF NOT EXISTS ${PAIRING_TABLE} (
             code_hash text PRIMARY KEY,
             expires_at_ms bigint NOT NULL,
             claimed_at_ms bigint,
             fingerprint text,
             public_key text,
             name text
           )`,
        );
        await client.query(
          `CREATE TABLE IF NOT EXISTS ${PRESENCE_TABLE} (
             fingerprint text PRIMARY KEY,
             instance_id text NOT NULL,
             instance_url text NOT NULL,
             connected_at_ms bigint NOT NULL,
             last_seen_ms bigint NOT NULL
           )`,
        );
        this.client = client;
        return client;
      })();
      this.ready.catch(() => {
        this.ready = null; // allow retry on next call
      });
    }
    return this.ready;
  }

  async loadRevoked(): Promise<Set<string>> {
    const c = await this.db();
    const { rows } = await c.query<{ fingerprint: string }>(
      `SELECT fingerprint FROM ${REVOKED_TABLE} WHERE revoked`,
    );
    return new Set(rows.map((r) => r.fingerprint));
  }

  async isRevoked(fingerprint: string): Promise<boolean> {
    if (!FP_RE.test(fingerprint)) return false;
    const c = await this.db();
    const { rows } = await c.query<{ revoked: boolean }>(
      `SELECT revoked FROM ${REVOKED_TABLE} WHERE fingerprint = $1`,
      [fingerprint],
    );
    return rows[0]?.revoked === true;
  }

  async setRevoked(fingerprint: string, revoked: boolean): Promise<void> {
    if (!FP_RE.test(fingerprint)) return;
    const c = await this.db();
    await c.query(
      `INSERT INTO ${REVOKED_TABLE} (fingerprint, revoked, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (fingerprint)
       DO UPDATE SET revoked = EXCLUDED.revoked, updated_at = now()`,
      [fingerprint, revoked],
    );
  }

  async createPairingCode(codeHash: string, expiresAtMs: number): Promise<void> {
    if (!HASH_RE.test(codeHash)) return;
    const c = await this.db();
    await c.query(`DELETE FROM ${PAIRING_TABLE} WHERE expires_at_ms < $1`, [Date.now() - 60_000]);
    await c.query(
      `INSERT INTO ${PAIRING_TABLE} (code_hash, expires_at_ms)
       VALUES ($1, $2)
       ON CONFLICT (code_hash) DO NOTHING`,
      [codeHash, expiresAtMs],
    );
  }

  async consumePairingCode(
    codeHash: string,
    claim: { fingerprint: string; publicKey: string; name: string },
    nowMs: number,
  ): Promise<boolean> {
    if (!HASH_RE.test(codeHash) || !FP_RE.test(claim.fingerprint)) return false;
    const c = await this.db();
    const { rowCount } = await c.query(
      `UPDATE ${PAIRING_TABLE}
       SET claimed_at_ms = $2, fingerprint = $3, public_key = $4, name = $5
       WHERE code_hash = $1 AND claimed_at_ms IS NULL AND expires_at_ms > $2`,
      [codeHash, nowMs, claim.fingerprint, claim.publicKey, claim.name],
    );
    return (rowCount ?? 0) > 0;
  }

  async takeClaim(codeHash: string): Promise<PairingClaimRecord | null> {
    if (!HASH_RE.test(codeHash)) return null;
    const c = await this.db();
    const { rows } = await c.query<{
      fingerprint: string;
      public_key: string;
      name: string;
      claimed_at_ms: string;
    }>(
      `DELETE FROM ${PAIRING_TABLE}
       WHERE code_hash = $1 AND claimed_at_ms IS NOT NULL
       RETURNING fingerprint, public_key, name, claimed_at_ms`,
      [codeHash],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      fingerprint: r.fingerprint,
      publicKey: r.public_key,
      name: r.name,
      claimedAt: Number(r.claimed_at_ms),
    };
  }

  async registerPresence(
    fingerprint: string,
    instanceId: string,
    instanceUrl: string,
    nowMs: number,
  ): Promise<void> {
    if (!FP_RE.test(fingerprint)) return;
    const c = await this.db();
    await c.query(
      `INSERT INTO ${PRESENCE_TABLE} (fingerprint, instance_id, instance_url, connected_at_ms, last_seen_ms)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (fingerprint)
       DO UPDATE SET instance_id = EXCLUDED.instance_id,
                     instance_url = EXCLUDED.instance_url,
                     connected_at_ms = EXCLUDED.connected_at_ms,
                     last_seen_ms = EXCLUDED.last_seen_ms`,
      [fingerprint, instanceId, instanceUrl, nowMs],
    );
  }

  async heartbeatPresence(fingerprint: string, instanceId: string, nowMs: number): Promise<void> {
    if (!FP_RE.test(fingerprint)) return;
    const c = await this.db();
    // instance_id guard: if the device reconnected to another instance,
    // our stale heartbeat must not resurrect our ownership.
    await c.query(
      `UPDATE ${PRESENCE_TABLE} SET last_seen_ms = $3
       WHERE fingerprint = $1 AND instance_id = $2`,
      [fingerprint, instanceId, nowMs],
    );
  }

  async clearPresence(fingerprint: string, instanceId?: string): Promise<void> {
    if (!FP_RE.test(fingerprint)) return;
    const c = await this.db();
    if (instanceId) {
      await c.query(
        `DELETE FROM ${PRESENCE_TABLE} WHERE fingerprint = $1 AND instance_id = $2`,
        [fingerprint, instanceId],
      );
    } else {
      await c.query(`DELETE FROM ${PRESENCE_TABLE} WHERE fingerprint = $1`, [fingerprint]);
    }
  }

  async findOwner(
    fingerprint: string,
    maxAgeMs: number,
    nowMs: number,
  ): Promise<DeviceOwner | null> {
    if (!FP_RE.test(fingerprint)) return null;
    const c = await this.db();
    const { rows } = await c.query<{
      instance_id: string;
      instance_url: string;
      last_seen_ms: string;
    }>(
      `SELECT instance_id, instance_url, last_seen_ms FROM ${PRESENCE_TABLE}
       WHERE fingerprint = $1 AND last_seen_ms > $2`,
      [fingerprint, nowMs - maxAgeMs],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      instanceId: r.instance_id,
      instanceUrl: r.instance_url,
      lastSeen: Number(r.last_seen_ms),
    };
  }

  async close(): Promise<void> {
    await this.client?.end().catch(() => {});
    this.client = null;
    this.ready = null;
  }
}

/* ---------------- factory ---------------- */

export function createRelayStore(): RelayStateStore {
  const databaseUrl = process.env.BRIDGE_RELAY_DATABASE_URL ?? "";
  const stateFile = process.env.BRIDGE_RELAY_STATE_FILE ?? "";
  if (databaseUrl) return new PostgresStore(databaseUrl);
  if (stateFile) return new JsonFileStore(stateFile);
  // In-memory state loses revocations on restart and cannot coordinate
  // across instances — acceptable for local dev/tests only. Production
  // must configure durable storage and fail closed at startup instead.
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "BRIDGE_RELAY_DATABASE_URL (or BRIDGE_RELAY_STATE_FILE) is required in production — refusing to run with in-memory relay state",
    );
  }
  return new JsonFileStore("");
}
