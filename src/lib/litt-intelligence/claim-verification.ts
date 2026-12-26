/**
 * Slice 6 — claim verification (Brain V1, 89 lane).
 *
 * Pure, dependency-free verification of conversational status claims
 * against an evidence record supplied by the caller (release ledger,
 * CI results, live health). Built / merged / deployed / live-proven are
 * distinct states and are never conflated: a claim is only "supported"
 * when evidence for that exact state exists. Absent evidence is
 * "unverified", never assumed true; evidence for a lower state than
 * claimed is "contradicted" with a plain correction.
 *
 * Wiring into the chat loop is Slice 4 code (Claude-owned); this module
 * is the verification core plus its acceptance surface.
 */

export type ClaimState = "built" | "merged" | "deployed" | "live-proven";

export const CLAIM_STATE_ORDER: readonly ClaimState[] = [
  "built",
  "merged",
  "deployed",
  "live-proven",
];

export interface EvidenceRecord {
  /** Subject the evidence is about, e.g. "PR #1371" or "Mobile Board". */
  subject: string;
  /** Highest state the evidence actually proves for this subject. */
  provenState: ClaimState | null;
  /** Merge commit SHA, when merged. */
  mergeCommit?: string;
  /** Commit reported by live health, when deployed. */
  healthCommit?: string;
  /** Fraction results actually recorded, e.g. { passed: 2, total: 2 }. */
  recordedFraction?: { passed: number; total: number; label: string };
  /** Source of the evidence, for attribution. */
  source: string;
  /** ISO timestamp the evidence was observed. */
  observedAt: string;
}

export interface StatusClaim {
  subject: string;
  claimedState: ClaimState;
  /** Claimed fraction, e.g. "10/10", when the claim states one. */
  claimedFraction?: { passed: number; total: number };
  rawText: string;
}

export type ClaimVerdictKind = "supported" | "contradicted" | "unverified";

export interface ClaimVerdict {
  kind: ClaimVerdictKind;
  claim: StatusClaim;
  /** Plain-language correction or confirmation, safe to show the user. */
  message: string;
  /** Evidence used, when any matched. */
  evidence?: EvidenceRecord;
}

const STATE_PATTERNS: Array<{ state: ClaimState; pattern: RegExp }> = [
  { state: "live-proven", pattern: /\b(live[- ]proven|proven live|works live|verified live)\b/i },
  { state: "deployed", pattern: /\b(deployed|live on (www|production)|in production)\b/i },
  { state: "merged", pattern: /\bmerged\b/i },
  { state: "built", pattern: /\b(built|implemented|done building)\b/i },
];

const FRACTION_PATTERN = /\b(\d+)\s*\/\s*(\d+)\b/;

/**
 * Extract a status claim from one sentence of assistant/user text.
 * Returns null when the text makes no state claim — ordinary prose is
 * never flagged. Subject matching is left to the caller-supplied
 * subject list so no topic classifier is introduced.
 */
export function extractStatusClaim(
  text: string,
  knownSubjects: readonly string[],
): StatusClaim | null {
  const subject = knownSubjects.find((s) =>
    text.toLowerCase().includes(s.toLowerCase()),
  );
  if (!subject) return null;

  // Highest claimed state wins: "merged and deployed" claims deployed.
  // Denied or conditional mentions assert nothing: "has not been
  // deployed", "if it is merged" must not become claims.
  const negatedOrConditional = (index: number): boolean => {
    const before = text.slice(0, index).toLowerCase();
    const clause = before.split(/[,;]|\bbut\b|\band\b/).pop() ?? before;
    return /\b(not|never|no|hasn'?t|haven'?t|isn'?t|wasn'?t|aren'?t|weren'?t|didn'?t|doesn'?t|won'?t|without)\b/.test(clause)
      || /^\s*(if|when|once|until|unless)\b/.test(text.toLowerCase())
      || /\b(if|when|once|until|unless|would|could|should)\b[^.]*$/.test(clause);
  };
  let claimedState: ClaimState | null = null;
  for (const { state, pattern } of STATE_PATTERNS) {
    const global = new RegExp(pattern.source, "gi");
    let m: RegExpExecArray | null;
    let asserted = false;
    while ((m = global.exec(text)) !== null) {
      if (!negatedOrConditional(m.index)) { asserted = true; break; }
    }
    if (asserted) {
      claimedState = state;
      break;
    }
  }

  const fractionMatch = text.match(FRACTION_PATTERN);
  const claimedFraction = fractionMatch
    ? { passed: Number(fractionMatch[1]), total: Number(fractionMatch[2]) }
    : undefined;

  // A bare fraction with a pass word is a live-proven style claim.
  if (!claimedState && claimedFraction && /\b(pass|passed|passing)\b/i.test(text)) {
    claimedState = "live-proven";
  }
  if (!claimedState) return null;

  return { subject, claimedState, claimedFraction, rawText: text };
}

function stateIndex(state: ClaimState | null): number {
  return state === null ? -1 : CLAIM_STATE_ORDER.indexOf(state);
}

export function verifyClaim(
  claim: StatusClaim,
  evidence: readonly EvidenceRecord[],
): ClaimVerdict {
  const match = evidence.find(
    (e) => e.subject.toLowerCase() === claim.subject.toLowerCase(),
  );

  if (!match || match.provenState === null) {
    return {
      kind: "unverified",
      claim,
      message: `No record proves ${claim.subject} is ${claim.claimedState}. Treat that as unverified until evidence exists.`,
      evidence: match,
    };
  }

  // Fraction claims are checked against the recorded fraction exactly;
  // "10/10" is contradicted by a recorded 2/2 or 6/10 alike.
  if (claim.claimedFraction && match.recordedFraction) {
    const c = claim.claimedFraction;
    const r = match.recordedFraction;
    if (c.passed !== r.passed || c.total !== r.total) {
      return {
        kind: "contradicted",
        claim,
        message: `Record shows ${r.passed}/${r.total} for ${r.label}, not ${c.passed}/${c.total}.`,
        evidence: match,
      };
    }
  } else if (claim.claimedFraction && !match.recordedFraction) {
    return {
      kind: "unverified",
      claim,
      message: `No recorded fraction proves ${claim.claimedFraction.passed}/${claim.claimedFraction.total} for ${claim.subject}.`,
      evidence: match,
    };
  }

  if (stateIndex(match.provenState) >= stateIndex(claim.claimedState)) {
    return {
      kind: "supported",
      claim,
      message: `${claim.subject} is ${match.provenState} per ${match.source} (${match.observedAt}).`,
      evidence: match,
    };
  }

  return {
    kind: "contradicted",
    claim,
    message: `${claim.subject} is ${match.provenState}, not ${claim.claimedState}, per ${match.source} (${match.observedAt}).`,
    evidence: match,
  };
}

/** Verify every claim extractable from a block of text, sentence by sentence. */
export function verifyText(
  text: string,
  knownSubjects: readonly string[],
  evidence: readonly EvidenceRecord[],
): ClaimVerdict[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => extractStatusClaim(sentence, knownSubjects))
    .filter((c): c is StatusClaim => c !== null)
    .map((claim) => verifyClaim(claim, evidence));
}
