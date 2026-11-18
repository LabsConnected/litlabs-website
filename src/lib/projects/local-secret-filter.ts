/**
 * Local Project Bridge — secret filtering for AI provider egress.
 *
 * File contents read from a device-bound (sourceType "local") project
 * are user-owned data that may contain credentials (.env files, keys,
 * tokens). Before such content is placed into a model prompt it passes
 * through redactLocalSecrets(): high-confidence secret patterns are
 * replaced with a placeholder and the redaction count is reported so
 * callers can surface "N secrets redacted" truthfully.
 *
 * This is a best-effort screen, not a guarantee — it complements the
 * explicit per-project AI consent gate, it does not replace it.
 */

export interface SecretRedactionResult {
  text: string;
  redactedCount: number;
}

const REDACTED = "[REDACTED:local-secret]";

/**
 * Ordered patterns. Each entry is a RegExp with the global flag; the
 * first capture group (or whole match) is replaced.
 */
const SECRET_PATTERNS: RegExp[] = [
  // PEM private keys (whole block)
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // OpenAI / Anthropic / generic sk- style keys
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  // Slack tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key ids
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Stripe live/test secret + restricted keys
  /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  // JWTs (three base64url segments, header starts eyJ)
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // Bearer tokens in text
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g,
  // KEY=/SECRET=/TOKEN=/PASSWORD= style assignments
  /\b[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\s*[:=]\s*["']?[^\s"'`,;]{8,}["']?/gi,
];

/**
 * Replace high-confidence secret patterns in `text`. Returns the
 * scrubbed text and how many replacements were made. Binary/base64
 * payloads must NOT be passed here — callers only redact utf-8 text.
 */
export function redactLocalSecrets(text: string): SecretRedactionResult {
  if (!text) return { text, redactedCount: 0 };
  let redactedCount = 0;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, () => {
      redactedCount++;
      return REDACTED;
    });
  }
  return { text: out, redactedCount };
}
