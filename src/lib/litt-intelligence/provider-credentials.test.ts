import { describe, expect, it, vi } from "vitest";
import {
  decryptCredential,
  deleteCredential,
  refreshCredentialStatuses,
  revokeCredential,
  encryptCredential,
  listCredentials,
  mockCredentialTester,
  redactSecret,
  resolveCredentialForUse,
  saveCredential,
  testCredential,
  type CredentialAuditEvent,
  type CredentialProvider,
  type CredentialRow,
  type CredentialStore,
} from "./provider-credentials";
import { defaultPreference, validatePreference } from "./provider-preferences";

const OWNER = "owner-account";
const CUSTOMER = "customer-account";
const OTHER = "other-account";
// Test-only key material, not a real credential.
const KEY_MATERIAL = ["fake", "encryption", "material", "for", "tests", "only", "padding"].join("-");
const FAKE_KEY = ["fake", "customer", "key", "value"].join("-");

function fakeStore(): CredentialStore & {
  rows: Map<string, CredentialRow>;
  audits: CredentialAuditEvent[];
} {
  const rows = new Map<string, CredentialRow>();
  const audits: CredentialAuditEvent[] = [];
  const id = (accountId: string, provider: CredentialProvider) => `${accountId}:${provider}`;
  return {
    rows,
    audits,
    async get(accountId, provider) {
      return rows.get(id(accountId, provider)) ?? null;
    },
    async list(accountId) {
      return [...rows.values()].filter((r) => r.accountId === accountId);
    },
    async upsert(row) {
      rows.set(id(row.accountId, row.provider), row);
    },
    async delete(accountId, provider) {
      return rows.delete(id(accountId, provider));
    },
    async audit(event) {
      audits.push(event);
    },
  };
}

// Stage 1 gate: vault isolation, redaction, owner free-only, mocked vs live.
describe("provider credential vault (BYOK PR B)", () => {
  it("encrypts at rest and decrypts only for the bound account+provider", () => {
    const encrypted = encryptCredential(CUSTOMER, "claude", FAKE_KEY, KEY_MATERIAL);
    expect(encrypted.ciphertext).not.toContain(FAKE_KEY);
    const row: CredentialRow = {
      accountId: CUSTOMER,
      provider: "claude",
      ...encrypted,
      fingerprint: "x",
      verification: "unverified",
      lastValidationMode: "none",
      revokedAt: null,
      lastTestedAt: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    };
    expect(decryptCredential(row, KEY_MATERIAL)).toBe(FAKE_KEY);
    // AAD binding: transplanting the row to another account fails closed.
    expect(() => decryptCredential({ ...row, accountId: OTHER }, KEY_MATERIAL)).toThrow();
    expect(() => decryptCredential({ ...row, provider: "openai" }, KEY_MATERIAL)).toThrow();
  });

  it("save/list return metadata only — the secret never appears", async () => {
    const store = fakeStore();
    const saved = await saveCredential(store, { provider: "groq", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    if (!saved.ok) throw new Error(saved.error);
    expect(saved.metadata.configured).toBe(true);
    expect(saved.metadata.maskedLabel).toContain("••••");
    const listed = await listCredentials(store, CUSTOMER);
    expect(listed).toHaveLength(6);
    expect(JSON.stringify({ saved, listed, audits: store.audits })).not.toContain(FAKE_KEY);
    expect(store.audits.map((a) => a.action)).toEqual(["credential_saved"]);
    // Stored row holds ciphertext, not plaintext.
    expect(JSON.stringify([...store.rows.values()])).not.toContain(FAKE_KEY);
  });

  it("OWNER stays free-only: premium keys are refused, free keys save", async () => {
    const store = fakeStore();
    for (const provider of ["openai", "claude", "deepseek", "openrouter"] as const) {
      const result = await saveCredential(store, { provider, apiKey: FAKE_KEY }, OWNER, true, KEY_MATERIAL);
      expect(result.ok).toBe(false);
    }
    const free = await saveCredential(store, { provider: "gemini", apiKey: FAKE_KEY }, OWNER, true, KEY_MATERIAL);
    expect(free.ok).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  it("cross-account denial: payload, list, delete and resolve are isolated", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "claude", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);

    const forged = await saveCredential(
      store,
      { accountId: CUSTOMER, provider: "claude", apiKey: ["fake", "other", "key", "value"].join("-") },
      OTHER,
      false,
      KEY_MATERIAL,
    );
    expect(forged.ok).toBe(false);

    const otherList = await listCredentials(store, OTHER);
    expect(otherList.every((c) => !c.configured)).toBe(true);

    expect(await deleteCredential(store, OTHER, "claude")).toEqual({ deleted: false });
    expect(store.rows.size).toBe(1);

    // Customer usage can never resolve Larry's (or anyone else's) key.
    const stolen = await resolveCredentialForUse(
      store,
      { requestingAccountId: OTHER, credentialAccountId: CUSTOMER, provider: "claude" },
      KEY_MATERIAL,
    );
    expect(stolen.ok).toBe(false);
    expect(store.audits.some((a) => a.action === "credential_access_denied" && a.accountId === OTHER)).toBe(true);
  });

  it("resolve honors PR A lanes: FREE_ONLY blocks paid, AUTO own-key within cap runs", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "claude", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);

    const freeOnly = await resolveCredentialForUse(
      store,
      {
        requestingAccountId: CUSTOMER,
        credentialAccountId: CUSTOMER,
        provider: "claude",
        preference: defaultPreference(CUSTOMER, false),
      },
      KEY_MATERIAL,
    );
    expect(freeOnly.ok).toBe(false);

    const auto = validatePreference(
      { mode: "AUTO", allowPaid: true, monthlySpendCapCents: 1000 },
      CUSTOMER,
      false,
    );
    if (!auto.ok) throw new Error(auto.error);
    const allowed = await resolveCredentialForUse(
      store,
      {
        requestingAccountId: CUSTOMER,
        credentialAccountId: CUSTOMER,
        provider: "claude",
        preference: auto.preference,
        spentThisMonthCents: 100,
        estimatedCostCents: 50,
      },
      KEY_MATERIAL,
    );
    expect(allowed).toEqual({ ok: true, secret: FAKE_KEY });

    const overCap = await resolveCredentialForUse(
      store,
      {
        requestingAccountId: CUSTOMER,
        credentialAccountId: CUSTOMER,
        provider: "claude",
        preference: auto.preference,
        spentThisMonthCents: 990,
        estimatedCostCents: 50,
      },
      KEY_MATERIAL,
    );
    expect(overCap.ok).toBe(false);
  });

  it("mocked premium test stays unverified; real test verifies and audits", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "openai", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);

    const mocked = await testCredential(store, CUSTOMER, "openai", mockCredentialTester(true), KEY_MATERIAL);
    expect(mocked.ok).toBe(true);
    expect(mocked.mocked).toBe(true);
    expect(mocked.unverified).toBe(true);
    expect(mocked.message).toContain("unverified");
    let listed = await listCredentials(store, CUSTOMER);
    expect(listed.find((c) => c.provider === "openai")?.verification).toBe("unverified");

    const realTester = vi.fn(async () => ({
      ok: true,
      mocked: false,
      httpStatus: 200,
      message: "OpenAI accepted your key",
    }));
    const real = await testCredential(store, CUSTOMER, "openai", realTester, KEY_MATERIAL);
    expect(realTester).toHaveBeenCalledWith("openai", FAKE_KEY);
    expect(real.unverified).toBe(false);
    listed = await listCredentials(store, CUSTOMER);
    expect(listed.find((c) => c.provider === "openai")?.verification).toBe("verified");
    expect(store.audits.filter((a) => a.action === "credential_tested")).toHaveLength(2);
  });

  it("failed test marks failed and redacts any secret echo", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "deepseek", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    const leakyTester = async () => ({
      ok: false,
      mocked: false,
      httpStatus: 401,
      message: `rejected key ${FAKE_KEY}`,
    });
    const result = await testCredential(store, CUSTOMER, "deepseek", leakyTester, KEY_MATERIAL);
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(FAKE_KEY);
    expect(result.message).toContain("[redacted]");
    const listed = await listCredentials(store, CUSTOMER);
    expect(listed.find((c) => c.provider === "deepseek")?.verification).toBe("failed");
  });

  it("rotation resets verification; delete removes and audits", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "groq", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    await testCredential(
      store,
      CUSTOMER,
      "groq",
      async () => ({ ok: true, mocked: false, httpStatus: 200, message: "ok" }),
      KEY_MATERIAL,
    );
    const rotated = await saveCredential(
      store,
      { provider: "groq", apiKey: ["fake", "rotated", "key", "value"].join("-") },
      CUSTOMER,
      false,
      KEY_MATERIAL,
    );
    if (!rotated.ok) throw new Error(rotated.error);
    expect(rotated.metadata.verification).toBe("unverified");
    expect(store.audits.map((a) => a.action)).toContain("credential_rotated");

    expect(await deleteCredential(store, CUSTOMER, "groq")).toEqual({ deleted: true });
    // Stage 2: delete is revocation — tombstone kept, ciphertext wiped.
    expect(store.rows.size).toBe(1);
    expect([...store.rows.values()][0].ciphertext).toBe("");
    expect(store.audits.map((a) => a.action)).toContain("credential_revoked");
    expect(JSON.stringify(store.audits)).not.toContain(FAKE_KEY);
  });

  it("validation: ollama, unknown providers and malformed keys are refused", async () => {
    const store = fakeStore();
    expect((await saveCredential(store, { provider: "ollama", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL)).ok).toBe(false);
    expect((await saveCredential(store, { provider: "mistral", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL)).ok).toBe(false);
    expect((await saveCredential(store, { provider: "groq", apiKey: "has spaces in it" }, CUSTOMER, false, KEY_MATERIAL)).ok).toBe(false);
    expect((await saveCredential(store, { provider: "groq", apiKey: "short" }, CUSTOMER, false, KEY_MATERIAL)).ok).toBe(false);
    expect(store.rows.size).toBe(0);
  });

  it("redactSecret strips every occurrence", () => {
    expect(redactSecret(`a ${FAKE_KEY} b ${FAKE_KEY}`, FAKE_KEY)).toBe("a [redacted] b [redacted]");
    expect(redactSecret("plain", null)).toBe("plain");
  });

});

describe("Stage 2: revocation, status refresh, live vs mocked labels", () => {
  it("revoke wipes ciphertext, blocks resolve/test plainly, re-save reactivates unverified", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "groq", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    const pref = defaultPreference(CUSTOMER, false);
    const revoked = await revokeCredential(store, CUSTOMER, "groq");
    expect(revoked.revoked).toBe(true);
    expect(revoked.metadata.connectionStatus).toBe("revoked");
    expect(revoked.metadata.configured).toBe(false);
    expect(revoked.metadata.fingerprint).toBeNull();
    const resolved = await resolveCredentialForUse(store, {
      requestingAccountId: CUSTOMER, credentialAccountId: CUSTOMER, provider: "groq", preference: pref,
    }, KEY_MATERIAL);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toContain("revoked");
    const tested = await testCredential(store, CUSTOMER, "groq", mockCredentialTester(true), KEY_MATERIAL);
    expect(tested.ok).toBe(false);
    expect(tested.validationMode).toBe("none");
    expect(tested.message).toContain("revoked");
    // Idempotent, and another account cannot revoke or see it.
    expect((await revokeCredential(store, CUSTOMER, "groq")).revoked).toBe(false);
    expect((await revokeCredential(store, OTHER, "groq")).revoked).toBe(false);
    const otherList = await listCredentials(store, OTHER);
    expect(otherList.find((c) => c.provider === "groq")?.connectionStatus).toBe("not_configured");
    const resaved = await saveCredential(store, { provider: "groq", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    if (!resaved.ok) throw new Error(resaved.error);
    expect(resaved.metadata.connectionStatus).toBe("configured_unverified");
    expect(resaved.metadata.revokedAt).toBeNull();
  });

  it("refresh labels mocked vs live and only live verifies; failed live blocks resolve", async () => {
    const store = fakeStore();
    await saveCredential(store, { provider: "openai", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    await saveCredential(store, { provider: "groq", apiKey: FAKE_KEY }, CUSTOMER, false, KEY_MATERIAL);
    const mockedRefresh = await refreshCredentialStatuses(store, CUSTOMER, mockCredentialTester(true), KEY_MATERIAL);
    expect(mockedRefresh.tests).toHaveLength(2);
    expect(mockedRefresh.tests.every((t) => t.validationMode === "mocked" && t.mocked)).toBe(true);
    expect(mockedRefresh.credentials.find((c) => c.provider === "openai")?.connectionStatus).toBe("configured_unverified");
    expect(mockedRefresh.credentials.find((c) => c.provider === "openai")?.lastValidationMode).toBe("mocked");
    expect(mockedRefresh.credentials.find((c) => c.provider === "openai")?.unverified).toBe(true);

    const liveRefresh = await refreshCredentialStatuses(store, CUSTOMER, async (provider) => ({
      ok: provider === "groq", mocked: false, httpStatus: provider === "groq" ? 200 : 401, message: "live",
    }), KEY_MATERIAL);
    expect(liveRefresh.tests.every((t) => t.validationMode === "live" && !t.mocked)).toBe(true);
    expect(liveRefresh.credentials.find((c) => c.provider === "groq")?.connectionStatus).toBe("verified");
    expect(liveRefresh.credentials.find((c) => c.provider === "openai")?.connectionStatus).toBe("failed");
    const pref = { ...defaultPreference(CUSTOMER, false), mode: "AUTO" as const, allowPaid: true, monthlySpendCapCents: 500 };
    const resolved = await resolveCredentialForUse(store, {
      requestingAccountId: CUSTOMER, credentialAccountId: CUSTOMER, provider: "openai", preference: pref,
    }, KEY_MATERIAL);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toContain("failed its last live test");
  });
});

