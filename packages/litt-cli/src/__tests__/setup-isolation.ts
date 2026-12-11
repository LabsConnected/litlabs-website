/**
 * Vitest isolation guard — runs before every CLI test file.
 *
 * A suite must never be able to read, modify or delete the developer's real
 * credentials, config or personal workspaces. Historically one simulated
 * `auth_expired` path called the real `logout()` and wiped the keychain.
 * This guard removes the ambient state entirely:
 *
 *   - HOME/USERPROFILE/XDG_CONFIG_HOME/LITT_STATE_HOME point at a fresh
 *     temp directory, so file credential stores and state files land there.
 *   - LITT_AUTH_KEYCHAIN_SERVICE moves the keychain namespace away from
 *     `litt-cli-auth`, so even keychain access cannot see the real session.
 *   - Ambient Clerk tokens are removed so a shell export cannot leak in.
 *
 * The directory is intentionally not deleted: a failed test can be inspected.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "litt-vitest-home-"));

// Chrome refuses remote debugging when USERPROFILE is sandboxed. Preserve the
// real value for the browser process only (see lib/browser/cdp.ts).
process.env.LITT_BROWSER_USERPROFILE = process.env.USERPROFILE ?? "";

process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.XDG_CONFIG_HOME = join(sandbox, ".config");
process.env.LITT_STATE_HOME = join(sandbox, ".litt-state");
process.env.LITT_AUTH_KEYCHAIN_SERVICE = `litt-cli-auth-vitest-${process.pid}`;

for (const key of [
  "LITT_CLERK_TOKEN",
  "LITT_CLERK_ISSUER",
  "LITT_CLERK_OAUTH_CLIENT_ID",
  "LITT_TERMINAL_URL",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "GROQ_API_KEY",
]) {
  delete process.env[key];
}
