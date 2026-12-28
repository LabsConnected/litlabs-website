import { describe, expect, it } from "vitest";
import {
  claimPairing,
  createPairingCode,
  createRelayJob,
  deviceHeartbeat,
  getRelayJobForAccount,
  listDevices,
  pollRelayJob,
  revokeDevice,
  submitRelayResult,
  validateDeviceReport,
  type OllamaDeviceRow,
  type OllamaPairingStore,
  type RelayJobRow,
} from "./ollama-pairing";
import { defaultPreference, validatePreference } from "./provider-preferences";

const OWNER = "owner-account";
const CUSTOMER = "customer-account";
const OTHER = "other-account";
const T0 = new Date("2026-12-15T18:00:00.000Z");
const MODELS = [{ name: "llama3.1:8b", sizeBytes: 4_700_000_000, parameterSize: "8B", capabilities: { tools: true, vision: false } }];

function fakeStore(): OllamaPairingStore & { devices: Map<string, OllamaDeviceRow>; jobs: Map<string, RelayJobRow> } {
  const devices = new Map<string, OllamaDeviceRow>();
  const jobs = new Map<string, RelayJobRow>();
  return {
    devices,
    jobs,
    async insertDevice(row) { devices.set(row.id, row); },
    async updateDevice(row) { devices.set(row.id, row); },
    async getDevice(id) { return devices.get(id) ?? null; },
    async listDevices(accountId) { return [...devices.values()].filter((d) => d.accountId === accountId); },
    async findByPairingCodeHash(hash) { return [...devices.values()].find((d) => d.pairingCodeHash === hash) ?? null; },
    async findByTokenHash(hash) { return [...devices.values()].find((d) => d.tokenHash === hash) ?? null; },
    async insertJob(row) { jobs.set(row.id, row); },
    async updateJob(row) { jobs.set(row.id, row); },
    async getJob(id) { return jobs.get(id) ?? null; },
    async nextQueuedJob(deviceId) {
      return [...jobs.values()].filter((j) => j.deviceId === deviceId && j.status === "queued")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? null;
    },
  };
}

async function paired(store: ReturnType<typeof fakeStore>, account = CUSTOMER) {
  const created = await createPairingCode(store, account, "Larry PC", T0);
  if (!created.ok) throw new Error(created.error);
  const claimed = await claimPairing(store, created.pairingCode, { models: MODELS }, T0);
  if (!claimed.ok) throw new Error(claimed.error);
  return { created, claimed };
}

describe("Stage 3: Ollama pairing, discovery, relay", () => {
  it("pairing code is one-time, hashed at rest, and the token is shown once", async () => {
    const store = fakeStore();
    const { created, claimed } = await paired(store);
    const stored = [...store.devices.values()][0];
    expect(JSON.stringify(stored)).not.toContain(created.pairingCode.replace("-", ""));
    expect(JSON.stringify(stored)).not.toContain(claimed.deviceToken);
    expect(stored.status).toBe("active");
    expect(stored.pairingCodeHash).toBeNull();
    // Code cannot be claimed twice.
    expect((await claimPairing(store, created.pairingCode, { models: MODELS }, T0)).ok).toBe(false);
    const listed = await listDevices(store, CUSTOMER, T0);
    expect(listed[0].connection).toBe("online");
    expect(listed[0].models[0].name).toBe("llama3.1:8b");
    expect(listed[0].pricingLabel).toContain("Your hardware");
    expect(JSON.stringify(listed)).not.toContain(claimed.deviceToken);
  });

  it("expired codes and URL-bearing reports are refused; Ollama is never exposed", async () => {
    const store = fakeStore();
    const created = await createPairingCode(store, CUSTOMER, "PC", T0);
    if (!created.ok) throw new Error(created.error);
    const late = new Date(T0.getTime() + 11 * 60 * 1000);
    const expired = await claimPairing(store, created.pairingCode, { models: MODELS }, late);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error).toContain("expired");
    expect(validateDeviceReport({ ollamaUrl: "http://example.invalid:11434", models: MODELS }).ok).toBe(false);
    expect(validateDeviceReport({ host: "192.0.2.1", models: MODELS }).ok).toBe(false);
  });

  it("LOCAL ONLY relay runs only on the account's online device and completes via poll/result", async () => {
    const store = fakeStore();
    const { claimed } = await paired(store);
    const pref = { ...defaultPreference(CUSTOMER, false), mode: "LOCAL_ONLY" as const };
    const created = await createRelayJob(store, { accountId: CUSTOMER, preference: pref, model: "llama3.1:8b", prompt: "hi" }, T0);
    if (!created.ok) throw new Error(created.error);
    const polled = await pollRelayJob(store, claimed.deviceToken, T0);
    if (!polled.ok) throw new Error(polled.error);
    expect(polled.job?.id).toBe(created.job.id);
    expect((await submitRelayResult(store, claimed.deviceToken, created.job.id, { result: "hello" }, T0)).ok).toBe(true);
    const done = await getRelayJobForAccount(store, CUSTOMER, created.job.id, T0);
    expect(done?.status).toBe("completed");
    expect(done?.result).toBe("hello");
    // Another account cannot read the job or use the device.
    expect(await getRelayJobForAccount(store, OTHER, created.job.id, T0)).toBeNull();
    expect(await listDevices(store, OTHER, T0)).toEqual([]);
  });

  it("LOCAL ONLY offline fails plainly with no cloud/paid fallback; unknown model names what is installed", async () => {
    const store = fakeStore();
    await paired(store);
    const pref = { ...defaultPreference(CUSTOMER, false), mode: "LOCAL_ONLY" as const };
    const offlineAt = new Date(T0.getTime() + 10 * 60 * 1000);
    const offline = await createRelayJob(store, { accountId: CUSTOMER, preference: pref, model: "llama3.1:8b", prompt: "hi" }, offlineAt);
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.error).toContain("LOCAL ONLY");
      expect(offline.error).toContain("offline");
      expect(offline.error).toContain("will not switch to cloud or paid");
    }
    expect(store.jobs.size).toBe(0);
    const missing = await createRelayJob(store, { accountId: CUSTOMER, preference: pref, model: "nope:1b", prompt: "hi" }, T0);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("llama3.1:8b");
  });

  it("heartbeat refreshes discovery; revocation kills the token and relay immediately", async () => {
    const store = fakeStore();
    const { created, claimed } = await paired(store);
    const later = new Date(T0.getTime() + 5 * 60 * 1000);
    const beat = await deviceHeartbeat(store, claimed.deviceToken, { models: [{ name: "qwen2.5-coder:7b" }] }, later);
    if (!beat.ok) throw new Error(beat.error);
    expect(beat.device.connection).toBe("online");
    expect(beat.device.models[0].name).toBe("qwen2.5-coder:7b");
    // Cross-account revoke does nothing.
    expect((await revokeDevice(store, OTHER, created.deviceId, later)).revoked).toBe(false);
    expect((await revokeDevice(store, CUSTOMER, created.deviceId, later)).revoked).toBe(true);
    expect((await deviceHeartbeat(store, claimed.deviceToken, { models: MODELS }, later)).ok).toBe(false);
    expect((await pollRelayJob(store, claimed.deviceToken, later)).ok).toBe(false);
    const listed = await listDevices(store, CUSTOMER, later);
    expect(listed[0].connection).toBe("revoked");
    expect(listed[0].models).toEqual([]);
  });

  it("OWNER local lane is free-only hardware; preference mismatch is denied", async () => {
    const store = fakeStore();
    await paired(store, OWNER);
    const ownerPref = { ...defaultPreference(OWNER, true), mode: "LOCAL_ONLY" as const };
    expect(ownerPref.allowPaid).toBe(false);
    const job = await createRelayJob(store, { accountId: OWNER, preference: ownerPref, model: "llama3.1:8b", prompt: "hi" }, T0);
    expect(job.ok).toBe(true);
    const mismatched = await createRelayJob(store, {
      accountId: CUSTOMER,
      preference: ownerPref,
      model: "llama3.1:8b",
      prompt: "hi",
    }, T0);
    expect(mismatched.ok).toBe(false);
    expect(validatePreference({ mode: "PREMIUM", allowPaid: true, monthlySpendCapCents: 100 }, OWNER, true).ok).toBe(false);
  });
});
