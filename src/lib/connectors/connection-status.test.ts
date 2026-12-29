import { describe, expect, it } from "vitest";
import { findActiveUserConnection } from "./connection-status";

const row = (id: string, status: string, revoked = false) => ({
  id,
  provider: "netlify",
  status,
  revoked,
});

describe("findActiveUserConnection", () => {
  it("returns no connection when the only record is revoked", () => {
    expect(findActiveUserConnection([row("new", "revoked")], "netlify")).toBeUndefined();
  });

  it("prefers an older active record over a newer revoked record", () => {
    const active = row("old", "connected");
    expect(findActiveUserConnection([row("new", "revoked"), active], "netlify")).toBe(active);
  });

  it("excludes disconnected and revoked-flagged records", () => {
    expect(
      findActiveUserConnection(
        [row("a", "disconnected"), row("b", "connected", true)],
        "netlify",
      ),
    ).toBeUndefined();
  });
});
