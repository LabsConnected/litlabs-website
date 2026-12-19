/**
 * Authenticated identity context (Larry, 2026-12-18 live acceptance defect).
 *
 * Studio's UI knew "OWNER Larry" while the model answered "Who am I?"
 * with "I don't have any details about you yet." The display layer reads
 * Clerk client-side; the prompt pipeline never received any identity at
 * all: auth() returns only IDs, the owner check was consulted only for
 * entitlements/billing, and no prompt-assembly layer had an identity
 * block. This module is the one shared fix for every surface that
 * assembles a prompt through the LiTT runtime (Studio chat, Studio
 * voice via the same messages route, /api/gemini/chat, /api/litt/run):
 *
 *   - Identity is resolved SERVER-SIDE from the verified Clerk session
 *     ID only — never from client-supplied input.
 *   - The verified profile comes from the account's own server-side
 *     records: the Supabase `users` row for that Clerk ID, falling back
 *     to the Clerk Backend API (the same sources user-db already uses).
 *   - Owner status comes from the canonical isOwnerClerkId check.
 *   - FAIL CLOSED: owner context is emitted only when the authenticated
 *     Clerk ID is the owner's. A customer receives at most their OWN
 *     name/email — the customer block contains no owner data at all.
 *     An unverifiable identity resolves to null and injects nothing.
 *
 * The block is assembled per request, so it is present on every turn of
 * a session, including follow-ups — not a one-time greeting.
 */

import "server-only";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { getUserByClerkId } from "@/lib/user-db";

export interface ResolvedIdentity {
  clerkId: string;
  isOwner: boolean;
  fullName: string | null;
  preferredName: string | null;
  email: string | null;
}

/** Single-line, length-capped profile text — profile fields are data, never prompt structure. */
function cleanProfileText(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return cleaned ? cleaned : null;
}

export function preferredNameFrom(fullName: string | null): string | null {
  if (!fullName) return null;
  const first = fullName.trim().split(/\s+/)[0];
  return first ? first.slice(0, 40) : null;
}

interface ProfileFacts {
  fullName: string | null;
  email: string | null;
}

/**
 * Load the verified profile facts for a Clerk ID from the account's own
 * server-side records. Users-table row first; Clerk Backend API as the
 * fallback (the row is webhook-provisioned and can lag a first sign-in).
 * Never throws — any failure resolves to whatever was verified, or nulls.
 */
async function loadProfileFacts(clerkId: string): Promise<ProfileFacts> {
  let fullName: string | null = null;
  let email: string | null = null;
  try {
    const profile = await getUserByClerkId(clerkId);
    if (profile) {
      fullName = cleanProfileText(profile.name, 80);
      email = cleanProfileText(profile.email, 120);
    }
  } catch {
    // Fall through to the Clerk API below.
  }
  if (!fullName || !email) {
    try {
      const { clerkClient } = await import("@clerk/nextjs/server");
      const clerk = await clerkClient();
      const clerkUser = await clerk.users.getUser(clerkId);
      if (!fullName) {
        fullName = cleanProfileText(
          [clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(" "),
          80,
        );
      }
      if (!email) {
        const primary =
          clerkUser.emailAddresses.find(
            (e) => e.id === clerkUser.primaryEmailAddressId,
          ) ?? clerkUser.emailAddresses[0];
        email = cleanProfileText(primary?.emailAddress, 120);
      }
    } catch {
      // Clerk API unavailable — keep whatever the users row verified.
    }
  }
  return { fullName, email };
}

/**
 * Resolve the authenticated identity for a verified Clerk session ID.
 * Returns null when there is no session or nothing at all could be
 * verified — callers inject nothing in that case (fail closed).
 */
export async function resolveIdentityContext(
  clerkId: string | null | undefined,
): Promise<ResolvedIdentity | null> {
  if (!clerkId) return null;
  const isOwner = isOwnerClerkId(clerkId);
  const { fullName, email } = await loadProfileFacts(clerkId);
  if (!isOwner && !fullName && !email) return null;
  return {
    clerkId,
    isOwner,
    fullName,
    preferredName: preferredNameFrom(fullName),
    email,
  };
}

/**
 * The identity block injected into the system context of every turn.
 *
 * Owner block: name, preferred name, owner/founder role, verified email.
 * Customer block: the customer's OWN name/email only — it never names
 * the owner, the owner's role, or any owner detail.
 */
export function buildIdentityContextBlock(
  identity: ResolvedIdentity | null,
): string {
  if (!identity) return "";
  const lines: string[] = [
    "SIGNED-IN USER (server-verified identity — this is who you are talking with):",
  ];
  if (identity.fullName) lines.push(`  Name: ${identity.fullName}`);
  if (identity.preferredName) {
    lines.push(`  Preferred name: ${identity.preferredName}`);
  }
  if (identity.isOwner) {
    lines.push(
      "  Role: OWNER — this user is the owner and founder of LiTTree LabStudios, the platform you run on. He is not a customer.",
    );
  }
  if (identity.email) lines.push(`  Account email: ${identity.email}`);
  if (identity.preferredName) {
    lines.push(
      `Address ${identity.isOwner ? "him" : "them"} as "${identity.preferredName}" in natural conversation.`,
    );
  }
  lines.push(
    "When this user asks who they are, what their name is, or what you know about them, answer from this verified identity — never say you have no details about them.",
  );
  return lines.join("\n");
}

/**
 * One line naming the server-resolved project a conversation is attached
 * to. Empty when no project is resolved — never guess a project.
 */
export function buildProjectIdentityLine(
  projectName: string | null | undefined,
): string {
  const name = cleanProfileText(projectName, 120);
  if (!name) return "";
  return `Current project: "${name}" — this conversation is attached to this project.`;
}

/**
 * The compact context block for the simple-chat fast lane: the same
 * verified identity block as the full prompt, plus the resolved project
 * line when the conversation is attached to a project. Casual turns get
 * the same facts as build turns.
 */
export function buildFastLaneContextBlock(
  identity: ResolvedIdentity | null,
  projectName: string | null | undefined,
): string {
  return [buildIdentityContextBlock(identity), buildProjectIdentityLine(projectName)]
    .filter(Boolean)
    .join("\n");
}
