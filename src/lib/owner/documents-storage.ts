import type { SupabaseClient } from "@supabase/supabase-js";

export const OWNER_DOCUMENTS_BUCKET = "owner-documents";

function isMissingBucketError(error: { message?: string }): boolean {
  return /bucket not found|bucket.*does not exist|related resource does not exist/i
    .test(error.message ?? "");
}

/**
 * Ensures the private owner-documents bucket exists. Unlike the public
 * "media" bucket (created by hand, self-provisioned on first signed-URL
 * request), this bucket is owner-only and MUST be created private —
 * never pass { public: true } here.
 */
export async function ensureOwnerDocumentsBucket(
  sb: SupabaseClient,
): Promise<void> {
  const { error } = await sb.storage.getBucket(OWNER_DOCUMENTS_BUCKET);
  if (!error) return;
  if (!isMissingBucketError(error)) throw error;
  const { error: createError } = await sb.storage.createBucket(
    OWNER_DOCUMENTS_BUCKET,
    { public: false },
  );
  if (createError && !/already exists|duplicate/i.test(createError.message)) {
    throw createError;
  }
}
