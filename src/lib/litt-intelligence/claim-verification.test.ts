import { describe, expect, it } from "vitest";
import {
  extractStatusClaim,
  verifyClaim,
  verifyText,
  type EvidenceRecord,
} from "./claim-verification";

const evidence: EvidenceRecord[] = [
  {
    subject: "Mobile Board",
    provenState: "deployed",
    mergeCommit: "38b94d52",
    healthCommit: "38b94d52",
    source: "release ledger + live health",
    observedAt: "2026-12-25T10:54:00Z",
  },
  {
    subject: "P0-4",
    provenState: "built",
    source: "PR #1372 open, review failed",
    observedAt: "2026-12-25T14:29:00Z",
  },
  {
    subject: "voice",
    provenState: "deployed",
    recordedFraction: { passed: 6, total: 10, label: "voice turns answered aloud" },
    source: "acceptance checklist",
    observedAt: "2026-12-23T00:00:00Z",
  },
];

describe("extractStatusClaim", () => {
  it("extracts the highest claimed state", () => {
    const claim = extractStatusClaim("Mobile Board is merged and deployed.", ["Mobile Board"]);
    expect(claim?.claimedState).toBe("deployed");
  });

  it("returns null for ordinary prose and unknown subjects", () => {
    expect(extractStatusClaim("Mobile Board looks cleaner now.", ["Mobile Board"])).toBeNull();
    expect(extractStatusClaim("The weather is deployed.", ["Mobile Board"])).toBeNull();
  });

  it("treats a bare pass fraction as a live-proven claim", () => {
    const claim = extractStatusClaim("voice passed 10/10 turns.", ["voice"]);
    expect(claim?.claimedState).toBe("live-proven");
    expect(claim?.claimedFraction).toEqual({ passed: 10, total: 10 });
  });
});

describe("verifyClaim", () => {
  it("supports a claim at or below the proven state", () => {
    const claim = extractStatusClaim("Mobile Board is merged.", ["Mobile Board"])!;
    expect(verifyClaim(claim, evidence).kind).toBe("supported");
  });

  it("contradicts deployed-but-not-live-proven conflation", () => {
    const claim = extractStatusClaim("Mobile Board is live-proven.", ["Mobile Board"])!;
    const verdict = verifyClaim(claim, evidence);
    expect(verdict.kind).toBe("contradicted");
    expect(verdict.message).toContain("deployed, not live-proven");
  });

  it("contradicts a merged claim for parked built-only work", () => {
    const claim = extractStatusClaim("P0-4 is merged.", ["P0-4"])!;
    expect(verifyClaim(claim, evidence).kind).toBe("contradicted");
  });

  it("corrects a false fraction from the record", () => {
    const claim = extractStatusClaim("voice passed 10/10 turns.", ["voice"])!;
    const verdict = verifyClaim(claim, evidence);
    expect(verdict.kind).toBe("contradicted");
    expect(verdict.message).toContain("6/10");
  });

  it("marks claims without evidence unverified, never supported", () => {
    const claim = extractStatusClaim("Mobile Board is deployed.", ["Mobile Board"])!;
    expect(verifyClaim(claim, []).kind).toBe("unverified");
  });
});

describe("verifyText", () => {
  it("verifies each claim sentence and ignores the rest", () => {
    const verdicts = verifyText(
      "Mobile Board is deployed. It looks great. P0-4 is merged and deployed.",
      ["Mobile Board", "P0-4"],
      evidence,
    );
    expect(verdicts.map((v) => v.kind)).toEqual(["supported", "contradicted"]);
  });
});

describe("denials and conditionals are not claims", () => {
  it("ignores negated and conditional status words", () => {
    expect(extractStatusClaim("Mobile Board has not been deployed.", ["Mobile Board"])).toBeNull();
    expect(extractStatusClaim("If Mobile Board is merged, tell me.", ["Mobile Board"])).toBeNull();
    expect(extractStatusClaim("Mobile Board is deployed.", ["Mobile Board"])?.claimedState).toBe("deployed");
  });
});
