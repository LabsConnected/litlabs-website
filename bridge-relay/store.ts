/**
 * Relay durable state store.
 *
 * Revocation is the one piece of relay state that MUST survive process
 * restarts and multi-instance failover: a revoked device that reconnects
 * to a fresh relay instance must still be rejected. Pairing codes and
 * claims are intentionally in-memory — they are short-lived and
 * instance-affine (operators pin relay instances or use sticky routing
 * for the pairing hop).
 *
 * Backends:
 *   - BRIDGE_RELAY_DATABASE_URL set  → Postgres (shared, multi-instance)
 *   - otherwise                     → JSON state file (single instance,
 *                                     BRIDGE_RELAY_STATE_FILE; disabled
 *                                     when unset → in-memory only)
 */

import { Client } from "pg";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RelayStateStore {
  /** All currently-revoked device fingerprints. */
  loadRevoked(): Promise<Set<string>>;
  /** Authoritative check — Postgres backend queries the shared table so
   *  revocations written by ANY relay instance are honored. */
  isRevoked(fingerprint: string): Promise<boolean>;
  setRevoked(fingerprint: string, revoked: boolean): Promise<void>;
  close(): Promise<void>;
}

const FP_RE = /^[0-9a-f]{64}$/;

/* ---------------- JSON file backend (single instance) ---------------- */

class JsonFileStore implements RelayStateStore {
  private readonly revoked = new Set<string>();
  private writeTimer: NodeJS.Timeout | null = null;

  constructor(private readonly stateFile: string) {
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

  async close(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
  }
}

/* ---------------- Postgres backend (shared, multi-instance) ---------------- */

const TABLE = "bridge_relay_revoked";

class PostgresStore implements RelayStateStore {
  private client: Client | null = null;
  private ready: Promise<Client> | null = null;

  constructor(private readonly connectionString: string) {}

  private db(): Promise<Client> {
    if (!this.ready) {
      this.ready = (async () => {
        const client = new Client({ connectionString: this.connectionString });
        await client.connect();
        await client.query(
          `CREATE TABLE IF NOT EXISTS ${TABLE} (
             fingerprint text PRIMARY KEY,
             revoked boolean NOT NULL,
             updated_at timestamptz NOT NULL DEFAULT now()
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
      `SELECT fingerprint FROM ${TABLE} WHERE revoked`,
    );
    return new Set(rows.map((r) => r.fingerprint));
  }

  async isRevoked(fingerprint: string): Promise<boolean> {
    if (!FP_RE.test(fingerprint)) return false;
    const c = await this.db();
    const { rows } = await c.query<{ revoked: boolean }>(
      `SELECT revoked FROM ${TABLE} WHERE fingerprint = $1`,
      [fingerprint],
    );
    return rows[0]?.revoked === true;
  }

  async setRevoked(fingerprint: string, revoked: boolean): Promise<void> {
    if (!FP_RE.test(fingerprint)) return;
    const c = await this.db();
    await c.query(
      `INSERT INTO ${TABLE} (fingerprint, revoked, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (fingerprint)
       DO UPDATE SET revoked = EXCLUDED.revoked, updated_at = now()`,
      [fingerprint, revoked],
    );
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
