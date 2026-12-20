import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { redirectSignedInRootToStudio } from "@/proxy";

// ─── Signed-in return routing (Larry, 2026-12-19) ───
// A signed-in user returning to the front page was parked on the public
// marketing homepage even though his session was alive (header showed his
// name; /studio restored his project). The hop was missing. Signed-in
// root requests now redirect to /studio; signed-out visitors keep the
// marketing homepage; every non-root path is untouched.

function req(path: string): NextRequest {
  return new NextRequest(new URL(path, "https://www.litlabs.net"));
}

const USER = "user_123";

describe("redirectSignedInRootToStudio", () => {
  it("307-redirects a signed-in root request to /studio", () => {
    const res = redirectSignedInRootToStudio(req("/"), USER);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(307);
    expect(res!.headers.get("location")).toBe(
      "https://www.litlabs.net/studio",
    );
  });

  it("uses a temporary redirect, never a permanent one", () => {
    // The hop depends on session state; a cached 301/308 would strand a
    // user who later signs out.
    const res = redirectSignedInRootToStudio(req("/"), USER);
    expect(res!.status).not.toBe(301);
    expect(res!.status).not.toBe(308);
  });

  it("leaves a signed-out root request alone (marketing page renders)", () => {
    expect(redirectSignedInRootToStudio(req("/"), null)).toBeNull();
    expect(redirectSignedInRootToStudio(req("/"), "")).toBeNull();
  });

  it("leaves signed-in non-root paths alone", () => {
    expect(redirectSignedInRootToStudio(req("/pricing"), USER)).toBeNull();
    expect(redirectSignedInRootToStudio(req("/pricing/"), USER)).toBeNull();
    expect(redirectSignedInRootToStudio(req("/discover"), USER)).toBeNull();
  });

  it("never redirects /studio itself (no loop)", () => {
    expect(redirectSignedInRootToStudio(req("/studio"), USER)).toBeNull();
    expect(
      redirectSignedInRootToStudio(req("/studio?project=abc"), USER),
    ).toBeNull();
  });

  it("drops query strings instead of carrying them into Studio", () => {
    const res = redirectSignedInRootToStudio(req("/?utm_source=email"), USER);
    expect(res!.headers.get("location")).toBe(
      "https://www.litlabs.net/studio",
    );
  });

  it("builds the target from the request origin (host-preserving)", () => {
    const res = redirectSignedInRootToStudio(
      new NextRequest("https://litlabs.net/"),
      USER,
    );
    expect(res!.headers.get("location")).toBe("https://litlabs.net/studio");
  });
});
