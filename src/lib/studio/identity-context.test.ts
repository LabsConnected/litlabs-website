import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Authenticated identity context (Larry, 2026-12-18).
 *
 * Locks the contract that fixes the live "Who am I?" defect:
 *  - the OWNER session's assembled context carries the verified owner
 *    identity block (name, preferred name, owner/founder role, email);
 *  - a CUSTOMER session's block carries only the customer's own facts
 *    and NO owner data of any kind;
 *  - an unverifiable identity resolves to null and injects nothing
 *    (fail closed);
 *  - identity is resolved server-side from the Clerk session ID only —
 *    the users-table row for that ID, or the Clerk Backend API.
 */

const OWNER_CLERK_ID = "user_owner_larry";
const CUSTOMER_CLERK_ID = "user_customer_casey";

const getUserByClerkIdMock = vi.fn();
vi.mock("@/lib/user-db", () => ({
  getUserByClerkId: (...args: unknown[]) => getUserByClerkIdMock(...args),
}));

const clerkGetUserMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: vi.fn(async () => ({
    users: { getUser: (...args: unknown[]) => clerkGetUserMock(...args) },
  })),
}));

import {
  buildFastLaneContextBlock,
  buildIdentityContextBlock,
  buildProjectIdentityLine,
  preferredNameFrom,
  resolveIdentityContext,
} from "./identity-context";

const OWNER_PROFILE = {
  id: "db-owner",
  clerk_id: OWNER_CLERK_ID,
  email: "larry@litlabs.example",
  name: "Larry Bol",
  username: "larry",
  avatar_url: null,
  cover_url: null,
  bio: null,
  website: null,
  location: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const CUSTOMER_PROFILE = {
  ...OWNER_PROFILE,
  id: "db-customer",
  clerk_id: CUSTOMER_CLERK_ID,
  email: "casey@customer.example",
  name: "Casey Customer",
  username: "casey",
};

beforeEach(() => {
  getUserByClerkIdMock.mockReset();
  clerkGetUserMock.mockReset();
  process.env.LITTLABS_VAPI_OWNER_CLERK_ID = OWNER_CLERK_ID;
  delete process.env.ADMIN_CLERK_IDS;
});

afterEach(() => {
  delete process.env.LITTLABS_VAPI_OWNER_CLERK_ID;
  delete process.env.ADMIN_CLERK_IDS;
});

describe("resolveIdentityContext", () => {
  it("returns null without a session ID", async () => {
    expect(await resolveIdentityContext(null)).toBeNull();
    expect(await resolveIdentityContext(undefined)).toBeNull();
    expect(await resolveIdentityContext("")).toBeNull();
    expect(getUserByClerkIdMock).not.toHaveBeenCalled();
  });

  it("resolves the owner from the verified users-table row", async () => {
    getUserByClerkIdMock.mockResolvedValue(OWNER_PROFILE);
    const identity = await resolveIdentityContext(OWNER_CLERK_ID);
    expect(identity).toMatchObject({
      clerkId: OWNER_CLERK_ID,
      isOwner: true,
      fullName: "Larry Bol",
      preferredName: "Larry",
      email: "larry@litlabs.example",
    });
    // The row was enough — no Clerk API call needed.
    expect(clerkGetUserMock).not.toHaveBeenCalled();
  });

  it("resolves a customer as NOT the owner", async () => {
    getUserByClerkIdMock.mockResolvedValue(CUSTOMER_PROFILE);
    const identity = await resolveIdentityContext(CUSTOMER_CLERK_ID);
    expect(identity).toMatchObject({
      clerkId: CUSTOMER_CLERK_ID,
      isOwner: false,
      fullName: "Casey Customer",
      preferredName: "Casey",
      email: "casey@customer.example",
    });
  });

  it("falls back to the Clerk Backend API when no users row exists yet", async () => {
    getUserByClerkIdMock.mockResolvedValue(null);
    clerkGetUserMock.mockResolvedValue({
      firstName: "Casey",
      lastName: "Customer",
      primaryEmailAddressId: "email_1",
      emailAddresses: [{ id: "email_1", emailAddress: "casey@customer.example" }],
    });
    const identity = await resolveIdentityContext(CUSTOMER_CLERK_ID);
    expect(identity).toMatchObject({
      isOwner: false,
      fullName: "Casey Customer",
      preferredName: "Casey",
      email: "casey@customer.example",
    });
  });

  it("fails closed: unknown identity with no verifiable profile resolves to null", async () => {
    getUserByClerkIdMock.mockResolvedValue(null);
    clerkGetUserMock.mockRejectedValue(new Error("clerk unavailable"));
    expect(await resolveIdentityContext("user_unknown")).toBeNull();
  });

  it("owner role is verified by the session ID even before a profile exists", async () => {
    getUserByClerkIdMock.mockResolvedValue(null);
    clerkGetUserMock.mockRejectedValue(new Error("clerk unavailable"));
    const identity = await resolveIdentityContext(OWNER_CLERK_ID);
    expect(identity?.isOwner).toBe(true);
    expect(identity?.fullName).toBeNull();
  });
});

describe("buildIdentityContextBlock", () => {
  it("(a) owner block carries name, preferred name, owner/founder role, and email", async () => {
    getUserByClerkIdMock.mockResolvedValue(OWNER_PROFILE);
    const identity = await resolveIdentityContext(OWNER_CLERK_ID);
    const block = buildIdentityContextBlock(identity);
    expect(block).toContain("Larry Bol");
    expect(block).toContain("Preferred name: Larry");
    expect(block).toContain("OWNER");
    expect(block).toContain("owner and founder of LiTTree LabStudios");
    expect(block).toContain("larry@litlabs.example");
    // The model must answer identity questions from this block.
    expect(block).toContain("never say you have no details about them");
  });

  it("(b) customer block carries ONLY the customer's own facts — no owner data", async () => {
    getUserByClerkIdMock.mockResolvedValue(CUSTOMER_PROFILE);
    const identity = await resolveIdentityContext(CUSTOMER_CLERK_ID);
    const block = buildIdentityContextBlock(identity);
    expect(block).toContain("Casey Customer");
    expect(block).toContain("casey@customer.example");
    expect(block).not.toContain("Larry");
    expect(block).not.toContain("OWNER");
    expect(block).not.toContain("founder");
    expect(block).not.toContain("larry@litlabs.example");
  });

  it("(c) no identity → no block", () => {
    expect(buildIdentityContextBlock(null)).toBe("");
  });
});

describe("project identity line + fast-lane block", () => {
  it("names the resolved project; empty when none is resolved", () => {
    expect(buildProjectIdentityLine("Dog Grooming Site")).toContain("Dog Grooming Site");
    expect(buildProjectIdentityLine(null)).toBe("");
    expect(buildProjectIdentityLine(undefined)).toBe("");
    expect(buildProjectIdentityLine("")).toBe("");
  });

  it("fast-lane block combines identity and project; omits project when unresolved", async () => {
    getUserByClerkIdMock.mockResolvedValue(OWNER_PROFILE);
    const identity = await resolveIdentityContext(OWNER_CLERK_ID);
    const withProject = buildFastLaneContextBlock(identity, "Dog Grooming Site");
    expect(withProject).toContain("Larry Bol");
    expect(withProject).toContain("Dog Grooming Site");
    const withoutProject = buildFastLaneContextBlock(identity, null);
    expect(withoutProject).toContain("Larry Bol");
    expect(withoutProject).not.toContain("Current project");
    expect(buildFastLaneContextBlock(null, null)).toBe("");
  });
});

describe("preferredNameFrom", () => {
  it("takes the first name token", () => {
    expect(preferredNameFrom("Larry Bol")).toBe("Larry");
    expect(preferredNameFrom("Casey")).toBe("Casey");
    expect(preferredNameFrom(null)).toBeNull();
    expect(preferredNameFrom("")).toBeNull();
  });
});
