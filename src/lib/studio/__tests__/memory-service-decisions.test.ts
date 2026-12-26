import { describe, it, expect, vi, beforeEach } from "vitest";

// LiTT Brain V1, Slice 1 — decision discipline on top of the existing
// memories store (persistMemory/recallMemories). Uses the same in-memory
// fake-Supabase-client pattern as src/__tests__/billing-state-machine.test.ts
// so this stays consistent with the rest of the repo's test style.

interface FakeRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  conversation_id: string | null;
  agent_slug: string | null;
  memory_type: string | null;
  dedupe_key: string | null;
  content: string;
  metadata: Record<string, unknown>;
  decided_at: string | null;
  scope_statement: string | null;
  superseded_by: string | null;
  sync_status: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

function makeFakeSupabase() {
  const rows: FakeRow[] = [];
  let nextId = 1;

  function matches(row: FakeRow, filters: Array<[string, string, unknown]>) {
    return filters.every(([op, col, val]) => {
      if (op === "eq") return row[col] === val;
      if (op === "in") return (val as unknown[]).includes(row[col]);
      if (op === "ilike") {
        const needle = String(val).replace(/%/g, "").toLowerCase();
        return String(row[col] ?? "").toLowerCase().includes(needle);
      }
      if (op === "is") return val === null ? row[col] == null : row[col] === val;
      return true;
    });
  }

  function builder(table: string) {
    const filters: Array<[string, string, unknown]> = [];
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpdate: Record<string, unknown> | null = null;
    let pendingUpsert: Record<string, unknown> | null = null;
    let wantsSingle = false;

    function resolveRows(): FakeRow[] {
      return rows.filter((r) => matches(r, filters));
    }

    const api: any = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push(["eq", col, val]);
        return api;
      },
      in: (col: string, val: unknown[]) => {
        filters.push(["in", col, val]);
        return api;
      },
      is: (col: string, val: unknown) => {
        filters.push(["is", col, val]);
        return api;
      },
      ilike: (col: string, val: unknown) => {
        filters.push(["ilike", col, val]);
        return api;
      },
      order: () => api,
      limit: () => api,
      single: () => {
        wantsSingle = true;
        return api;
      },
      insert: (payload: Record<string, unknown>) => {
        pendingInsert = payload;
        return api;
      },
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return api;
      },
      upsert: (payload: Record<string, unknown>) => {
        pendingUpsert = payload;
        return api;
      },
      then: (resolve: (v: any) => void) => {
        if (table !== "memories") {
          resolve({ data: wantsSingle ? null : [], error: null });
          return;
        }

        if (pendingInsert) {
          const now = new Date().toISOString();
          const row: FakeRow = {
            id: String(nextId++),
            owner_id: null as unknown as string,
            project_id: null,
            conversation_id: null,
            agent_slug: null,
            memory_type: null,
            dedupe_key: null,
            content: "",
            metadata: {},
            decided_at: null,
            scope_statement: null,
            superseded_by: null,
            sync_status: "pending",
            created_at: now,
            updated_at: now,
            ...pendingInsert,
          } as FakeRow;
          rows.push(row);
          resolve({ data: row, error: null });
          return;
        }

        if (pendingUpsert) {
          const existing = rows.find(
            (r) =>
              r.owner_id === pendingUpsert!.owner_id &&
              r.project_id === pendingUpsert!.project_id &&
              r.agent_slug === (pendingUpsert!.agent_slug ?? null) &&
              r.memory_type === pendingUpsert!.memory_type &&
              r.dedupe_key === pendingUpsert!.dedupe_key,
          );
          const now = new Date().toISOString();
          if (existing) {
            Object.assign(existing, pendingUpsert, { updated_at: now });
            resolve({ data: existing, error: null });
          } else {
            const row: FakeRow = {
              id: String(nextId++),
              owner_id: null as unknown as string,
              project_id: null,
              conversation_id: null,
              agent_slug: null,
              memory_type: null,
              dedupe_key: null,
              content: "",
              metadata: {},
              decided_at: null,
              scope_statement: null,
              superseded_by: null,
              sync_status: "pending",
              created_at: now,
              updated_at: now,
              ...pendingUpsert,
            } as FakeRow;
            rows.push(row);
            resolve({ data: row, error: null });
          }
          return;
        }

        if (pendingUpdate) {
          const targets = resolveRows();
          for (const t of targets) Object.assign(t, pendingUpdate, { updated_at: new Date().toISOString() });
          // Real Supabase .update().select() (no .single()) resolves to an
          // array of the updated rows, not a single object — matters for
          // code that checks `.length` to detect a zero-row update (e.g.
          // an optimistic-concurrency guard that didn't match anything).
          resolve({ data: targets, error: null });
          return;
        }

        // select
        const matched = resolveRows();
        resolve({ data: wantsSingle ? matched[0] ?? null : matched, error: null });
      },
    };
    return api;
  }

  const client = {
    from: vi.fn((table: string) => builder(table)),
    __rows: rows,
  };
  return client;
}

let fakeSupabase: ReturnType<typeof makeFakeSupabase>;

vi.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return fakeSupabase;
  },
}));

describe("memory-service decisions (Slice 1)", () => {
  beforeEach(() => {
    fakeSupabase = makeFakeSupabase();
  });

  it("captureDecision writes a project_decision memory with decided_at and scope_statement", async () => {
    const { captureDecision } = await import("../memory-service");
    const result = await captureDecision("Hybrid Board is the only Studio layout.", "owner_1", "proj_1", {
      scopeStatement: "Applies to all Studio layout decisions going forward.",
    });

    expect(result.blocked).toBe(false);
    expect(result.id).not.toBeNull();

    const row = fakeSupabase.__rows.find((r) => r.id === result.id);
    expect(row?.memory_type).toBe("project_decision");
    expect(row?.scope_statement).toBe("Applies to all Studio layout decisions going forward.");
    expect(row?.decided_at).toBeTruthy();
  });

  it("captureDecision with supersedesId marks the old record superseded_by the new one", async () => {
    const { captureDecision } = await import("../memory-service");
    const first = await captureDecision("No production deploy without explicit approval.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule.",
    });
    expect(first.id).not.toBeNull();

    const second = await captureDecision("No production deploy without explicit approval — amended to include staging.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule, amended.",
      supersedesId: first.id!,
    });
    expect(second.id).not.toBeNull();

    const oldRow = fakeSupabase.__rows.find((r) => r.id === first.id);
    expect(oldRow?.superseded_by).toBe(second.id);
  });

  it("successful supersede carries no warning", async () => {
    const { captureDecision } = await import("../memory-service");
    const first = await captureDecision("Free-first only.", "owner_1", "proj_1", { scopeStatement: "Standing rule." });
    const second = await captureDecision("Free-first only — amended.", "owner_1", "proj_1", {
      scopeStatement: "Amended.",
      supersedesId: first.id!,
    });
    expect(second.supersedeWarning).toBeFalsy();
  });

  it("a concurrent-write race on the same old record is detected, not silently lost", async () => {
    const { captureDecision } = await import("../memory-service");
    const original = await captureDecision("Theme follows the brief.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule.",
    });
    expect(original.id).not.toBeNull();

    // Simulate a second writer already having superseded `original` a moment
    // earlier, racing with this call — the fake row is mutated directly to
    // model that outside write, rather than issuing a second real
    // captureDecision call, so the race's outcome is deterministic in the test.
    const oldRow = fakeSupabase.__rows.find((r) => r.id === original.id)!;
    oldRow.superseded_by = "some-other-winning-decision-id";

    const loser = await captureDecision("Theme follows the brief — a losing race.", "owner_1", "proj_1", {
      scopeStatement: "Attempted amendment.",
      supersedesId: original.id!,
    });

    // The new decision is still written — losing the supersede race must
    // not lose the new content, only the supersede link.
    expect(loser.id).not.toBeNull();
    expect(loser.supersedeWarning).toBeTruthy();
    expect(loser.supersedeWarning).toMatch(/not marked superseded/i);
    // The original row must still point at whoever actually won the race,
    // never silently overwritten by the loser.
    expect(oldRow.superseded_by).toBe("some-other-winning-decision-id");
  });

  it("a supersede target that does not exist is reported, not silently ignored", async () => {
    const { captureDecision } = await import("../memory-service");
    const result = await captureDecision("A decision superseding a made-up id.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule.",
      supersedesId: "does-not-exist",
    });
    expect(result.id).not.toBeNull();
    expect(result.supersedeWarning).toBeTruthy();
  });

  it("recallMemories excludes superseded decisions by default", async () => {
    const { captureDecision, recallMemories } = await import("../memory-service");
    const first = await captureDecision("Free-first providers only.", "owner_1", "proj_1", { scopeStatement: "Standing rule." });
    await captureDecision("Free-first providers only — amended.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule, amended.",
      supersedesId: first.id!,
    });

    const results = await recallMemories("free-first", "owner_1", "proj_1", { limit: 10 });
    const contents = results.map((r) => r.content);
    expect(contents).toContain("Free-first providers only — amended.");
    expect(contents).not.toContain("Free-first providers only.");
  });

  it("recallMemories with includeSuperseded returns the old ruling too, still labeled", async () => {
    const { captureDecision, recallMemories } = await import("../memory-service");
    const first = await captureDecision("Theme follows the brief.", "owner_1", "proj_1", { scopeStatement: "Standing rule." });
    const second = await captureDecision("Theme follows the brief — clarified.", "owner_1", "proj_1", {
      scopeStatement: "Standing rule, clarified.",
      supersedesId: first.id!,
    });

    const results = await recallMemories("theme follows the brief", "owner_1", "proj_1", {
      limit: 10,
      includeSuperseded: true,
    });
    const old = results.find((r) => r.id === first.id);
    expect(old).toBeTruthy();
    expect((old as unknown as { superseded_by: string | null }).superseded_by).toBe(second.id);
  });

  it("captureDecision still blocks content containing secrets", async () => {
    const { captureDecision } = await import("../memory-service");
    const fakeStripeLive = ["sk", "live", "abc123def456ghi789jkl012mno345pqr"].join("_");
    const result = await captureDecision(`Use this key: ${fakeStripeLive}`, "owner_1", "proj_1", {
      scopeStatement: "Should never be stored.",
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });

  it("persistMemory blocks when the secret is in metadata, not content", async () => {
    const { persistMemory } = await import("../memory-service");
    const fakeGoogleKey = "AIza" + "SyA1234567890_-abcdefghijklmnopqrstuvwxyz";
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { note: `leftover key ${fakeGoogleKey}` },
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });

  it("persistMemory blocks a bare keyword-labeled secret in metadata ({password: 'hunter2'}) — the JSON.stringify approach missed this", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { password: "hunter2" },
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });

  it("persistMemory blocks a secret nested inside an array inside metadata", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { history: [{ note: "fine" }, { token: "abc123supersecretvalue" }] },
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });

  it("persistMemory blocks a secret in extraColumns, not just content/metadata", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      skipLengthFilter: true,
      extraColumns: { reason: "secret: hunter2", source: "studio" },
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });

  it("persistMemory blocks a secret value nested inside an array under a credential-named key", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { password: ["hunter2"] },
    });
    expect(result.blocked).toBe(true);
  });

  it("persistMemory blocks a secret value nested inside an object under a credential-named key", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { password: { value: "hunter2" } },
    });
    expect(result.blocked).toBe(true);
  });

  it.each(["accessToken", "client_secret", "dbPassword", "access_token", "apiKey", "privateKey"])(
    "persistMemory blocks a compound credential-shaped key name: %s",
    async (key) => {
      const { persistMemory } = await import("../memory-service");
      const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
        metadata: { [key]: "whatever-the-value-is" },
      });
      expect(result.blocked).toBe(true);
    },
  );

  it("does not block the allowlisted 'token_count' key even though it contains the word 'token'", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { token_count: 42, tokenCount: "a plain string value" },
    });
    expect(result.blocked).toBe(false);
  });

  it("persistMemory never blocks ordinary short-field content with no secret-like key or value", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      metadata: { note: "just a regular note about scheduling", count: 3, enabled: true },
    });
    expect(result.blocked).toBe(false);
  });

  it("extraColumns cannot override owner_id/project_id/content/memory_type/dedupe_key", async () => {
    const { persistMemory } = await import("../memory-service");
    const result = await persistMemory("Ordinary, perfectly fine content here, long enough to pass.", "owner_1", "proj_1", {
      extraColumns: {
        owner_id: "attacker",
        project_id: "someone-elses-project",
        content: "overwritten content",
        memory_type: "architecture",
        dedupe_key: "forced-key",
        reason: "legitimate extra field",
      },
    });
    expect(result.id).not.toBeNull();
    const row = fakeSupabase.__rows.find((r) => r.id === result.id);
    expect(row?.owner_id).toBe("owner_1");
    expect(row?.project_id).toBe("proj_1");
    expect(row?.content).toBe("Ordinary, perfectly fine content here, long enough to pass.");
    expect(row?.memory_type).toBe("agent_note");
    expect(row?.reason).toBe("legitimate extra field");
  });

  it("captureDecision blocks when the secret is in scopeStatement, not content", async () => {
    const { captureDecision } = await import("../memory-service");
    const fakeGithubPat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz123456"].join("_");
    const result = await captureDecision("Rotate CI credentials quarterly.", "owner_1", "proj_1", {
      scopeStatement: `Old token was ${fakeGithubPat}`,
    });
    expect(result.blocked).toBe(true);
    expect(result.id).toBeNull();
  });
});

describe("isCredentialKey", () => {
  it.each([
    "password", "accessToken", "client_secret", "dbPassword", "access_token", "apiKey", "api_key",
    "privateKey", "authToken", "APIKey", "apikey", "db.password", "secretKey", "secrets", "passwords",
  ])("treats %s as a credential-shaped key", async (key) => {
    const { isCredentialKey } = await import("../memory-service");
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(["token_count", "tokenCount", "note", "city", "confidence", "maxTokens", "max_token", "tokenBudget"])(
    "does not treat %s as a credential-shaped key",
    async (key) => {
      const { isCredentialKey } = await import("../memory-service");
      expect(isCredentialKey(key)).toBe(false);
    },
  );
});

describe("scanForSecrets — bounded traversal (DoS fix)", () => {
  it("fails closed (treated as containing a secret) past the max node count", async () => {
    const { scanForSecrets } = await import("../memory-service");
    const wide: Record<string, string> = {};
    for (let i = 0; i < 5000; i++) wide[`field_${i}`] = "ordinary value";
    expect(scanForSecrets(wide)).toBe(true);
  });

  it("fails closed (treated as containing a secret) past the max depth", async () => {
    const { scanForSecrets } = await import("../memory-service");
    let deep: Record<string, unknown> = { leaf: "ordinary value" };
    for (let i = 0; i < 30; i++) deep = { nested: deep };
    expect(scanForSecrets(deep)).toBe(true);
  });

  it("does not block an ordinary, reasonably-sized nested object", async () => {
    const { scanForSecrets } = await import("../memory-service");
    expect(scanForSecrets({ a: { b: { c: "fine" } }, list: ["x", "y", "z"] })).toBe(false);
  });

  it("fails closed on a single pathologically long string leaf", async () => {
    const { scanForSecrets } = await import("../memory-service");
    expect(scanForSecrets({ note: "x".repeat(60_000) })).toBe(true);
  });

  it("does not fail closed on a long-but-reasonable string leaf", async () => {
    const { scanForSecrets } = await import("../memory-service");
    expect(scanForSecrets({ note: "a reasonable sentence. ".repeat(500) })).toBe(false);
  });
});

describe("Supabase service-role-key pattern — bounded separator, not unbounded wildcard", () => {
  it("still matches the real env-var form", async () => {
    const { containsSecrets } = await import("../memory-service");
    expect(containsSecrets("SUPABASE_SERVICE_ROLE_KEY=eyJ...")).toBe(true);
    expect(containsSecrets("supabase service role key")).toBe(true);
    expect(containsSecrets("Supabase-Service-Role-Key: abc")).toBe(true);
  });

  it("does not catastrophically backtrack against a long non-matching string", async () => {
    const { containsSecrets } = await import("../memory-service");
    const adversarial = "supabase ".repeat(5000) + "no role key here at all";
    const start = Date.now();
    const result = containsSecrets(adversarial);
    expect(Date.now() - start).toBeLessThan(500);
    expect(result).toBe(false);
  });

  it("still matches dotted and parenthesised prose forms, not just space/underscore/hyphen gaps", async () => {
    const { containsSecrets } = await import("../memory-service");
    expect(containsSecrets("the supabase (service) [role] key value is abc")).toBe(true);
    expect(containsSecrets("supabase.service.role.key=abc")).toBe(true);
  });

  it("matches the current sb_secret_ value format even with no nearby keywords", async () => {
    const { containsSecrets } = await import("../memory-service");
    expect(containsSecrets(["sb", "secret"].join("_") + "_abcdefghijklmnopqrstuvwxyz123456")).toBe(true);
  });
});

describe("JWT pattern — bounded segment lengths, not a left-boundary lookbehind", () => {
  it("still matches a real JWT-shaped string", async () => {
    const { containsSecrets } = await import("../memory-service");
    const fakeJwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9","eyJzdWIiOiIxMjM0NTY3ODkwIn0","dozjgNryP-xJ_lLxI3yBpQM"].join(".");
    expect(containsSecrets(fakeJwt)).toBe(true);
  });

  it.each([
    ["URL-encoded prefix", "%3D" + ["eyJhbGciOiJIUzI1NiJ9","eyJzdWIiOiIxMjM0In0","dozjgNryP-xJ_lLxI3yBpQM"].join(".") + ""],
    ["underscore-prefixed variable name", "jwt_" + ["eyJhbGciOiJIUzI1NiJ9","eyJzdWIiOiIxMjM0In0","dozjgNryP-xJ_lLxI3yBpQM"].join(".") + ""],
    ["hyphen-prefixed header-style name", "x-" + ["eyJhbGciOiJIUzI1NiJ9","eyJzdWIiOiIxMjM0In0","dozjgNryP-xJ_lLxI3yBpQM"].join(".") + ""],
  ])("matches a JWT even right after a %s — the left-boundary lookbehind regressed this", async (_label, text) => {
    const { containsSecrets } = await import("../memory-service");
    expect(containsSecrets(text)).toBe(true);
  });

  it("does not run away against a long base64-like string containing no real JWT", async () => {
    const { containsSecrets } = await import("../memory-service");
    const adversarial = "a".repeat(49_000) + "eyJ" + "b".repeat(900);
    const start = Date.now();
    containsSecrets(adversarial);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("does not run away against many repeated eyJ near-misses in one long string", async () => {
    const { containsSecrets } = await import("../memory-service");
    const adversarial = ("eyJabc." + "x".repeat(50)).repeat(1000);
    const start = Date.now();
    containsSecrets(adversarial);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
