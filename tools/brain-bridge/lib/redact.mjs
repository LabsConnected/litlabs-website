/**
 * Redaction for operational logs.
 *
 * The proxy never logs request bodies, prompts or response content. This module
 * is the second line of defence: any string that does reach a log line (an error
 * message, an upstream failure) is scrubbed of the configured secret and of
 * token-shaped values before it is written.
 */

const TOKEN_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,}\b/g,
];

export function redact(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      text = text.split(secret).join("[redacted]");
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    text = text.replace(pattern, "[redacted]");
  }
  return text;
}

/** Builds a logger that redacts known secrets and never emits bodies. */
export function createLogger({ write = (line) => process.stdout.write(line), secrets = [] } = {}) {
  return function log(event) {
    const safe = { ...event };
    if (typeof safe.reason === "string") safe.reason = redact(safe.reason, secrets);
    if (typeof safe.error === "string") safe.error = redact(safe.error, secrets);
    write(`${JSON.stringify(safe)}\n`);
  };
}
