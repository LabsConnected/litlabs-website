import { createHash } from "node:crypto";

/** SHA-256 hex digest of file bytes — used for duplicate-upload detection. */
export function computeContentHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
