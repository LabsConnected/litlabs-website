import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { withRateLimit } from "@/lib/rate-limiter";
import {
  CREDENTIAL_PROVIDERS,
  listCredentials,
  refreshCredentialStatuses,
  revokeCredential,
  saveCredential,
  supabaseCredentialStore,
  testCredential,
  type CredentialProvider,
} from "@/lib/litt-intelligence/provider-credentials";

// BYOK PR B — account-scoped provider credential vault API.
// Secrets are write-only here: no response ever contains a key.
//   GET    list metadata for every provider (configured, fingerprint, status)
//   POST   { provider, apiKey } save or rotate a key
//   PUT    { provider } live-test the saved key; { refreshAll: true } refreshes every status
//   DELETE ?provider= revoke the saved key (ciphertext wiped, tombstone kept)

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

type AccountContext =
  | { error: NextResponse }
  | { error?: undefined; userId: string; store: NonNullable<ReturnType<typeof supabaseCredentialStore>>; isOwner: boolean };

async function requireAccount(req: NextRequest): Promise<AccountContext> {
  const { userId } = await auth(req);
  if (!userId) return { error: json({ error: "Unauthorized" }, 401) };
  const store = supabaseCredentialStore();
  if (!store) return { error: json({ error: "Credential vault is not configured" }, 503) };
  return { userId, store, isOwner: isOwnerClerkId(userId) };
}

function parseProvider(value: unknown): CredentialProvider | null {
  return CREDENTIAL_PROVIDERS.includes(value as CredentialProvider)
    ? (value as CredentialProvider)
    : null;
}

async function getHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  try {
    return json({ credentials: await listCredentials(ctx.store, ctx.userId) });
  } catch {
    return json({ error: "Failed to load provider credentials" }, 500);
  }
}

async function postHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Request body must be JSON" }, 400);
  }
  try {
    const result = await saveCredential(ctx.store, body, ctx.userId, ctx.isOwner);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ credential: result.metadata }, 201);
  } catch {
    // Never echo the submitted key or internal error detail.
    return json({ error: "Failed to save provider credential" }, 500);
  }
}

async function putHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Request body must be JSON" }, 400);
  }
  try {
    if ((body as Record<string, unknown>)?.refreshAll === true) {
      // Live validation only here; mocked tests never run from the API.
      return json(await refreshCredentialStatuses(ctx.store, ctx.userId));
    }
    const provider = parseProvider((body as Record<string, unknown>)?.provider);
    if (!provider) {
      return json({ error: `provider must be one of ${CREDENTIAL_PROVIDERS.join(", ")}` }, 400);
    }
    const result = await testCredential(ctx.store, ctx.userId, provider);
    return json({ test: result }, result.ok ? 200 : 422);
  } catch {
    return json({ error: "Failed to test provider credential" }, 500);
  }
}

async function deleteHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  const provider = parseProvider(new URL(req.url).searchParams.get("provider"));
  if (!provider) {
    return json({ error: `provider must be one of ${CREDENTIAL_PROVIDERS.join(", ")}` }, 400);
  }
  try {
    const result = await revokeCredential(ctx.store, ctx.userId, provider);
    return json(result);
  } catch {
    return json({ error: "Failed to revoke provider credential" }, 500);
  }
}

export const GET = withRateLimit(getHandler);
export const POST = withRateLimit(postHandler);
export const PUT = withRateLimit(putHandler);
export const DELETE = withRateLimit(deleteHandler);
