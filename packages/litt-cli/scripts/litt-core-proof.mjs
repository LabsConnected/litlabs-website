#!/usr/bin/env node
/**
 * CORE-FUNCTIONALITY PROOF — drives the REAL `litt` Ink cockpit through a
 * real PTY (ConPTY on Windows) and submits the acceptance requests the way
 * a user does: type into the composer, press Enter, read the transcript.
 *
 *   1. "read README.md"                      → the README's real bytes
 *   2. "List the actual directory contents." → real entry names
 *   3. "Read and summarize README.md."       → model summary over real content
 *
 * Each request runs in its OWN cockpit process. A shared process made the
 * harness racy (a second prompt typed while the first turn still held the
 * composer), and the product behavior under test is per-turn anyway.
 *
 * Assertions are made against the ANSI-stripped byte stream the cockpit
 * actually painted — not against a mock. Exit 0 = every check passed.
 *
 * Usage (from packages/litt-cli, after `pnpm build`):
 *   node scripts/litt-core-proof.mjs
 */
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");

const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const COLS = 120;
const ROWS = 34;
const BOOT_TIMEOUT_MS = 60_000;
const SUMMARY_TIMEOUT_MS = Number(process.env.LITT_PROOF_SUMMARY_MS ?? 240_000);

const results = [];
const evidence = [];

function log(line) {
  console.log(line);
  evidence.push(line);
}

function check(name, ok, detail = "") {
  results.push({ name, ok });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Strip ANSI/OSC sequences and carriage-return redraws. */
function plain(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/\r/g, "\n");
}

const env = { ...process.env };
for (const k of [
  "LITT_TERMINAL_URL", "LITT_CLERK_TOKEN", "LITT_CLERK_ISSUER",
  "LITT_CLERK_OAUTH_CLIENT_ID", "OPENROUTER_API_KEY", "OPENAI_API_KEY",
  "GROQ_API_KEY", "LITT_MODE",
]) delete env[k];
env.TERM = "xterm-256color";
env.COLORTERM = "truecolor";

/**
 * Boot one cockpit, submit ONE prompt, wait for `expect`, return the
 * ANSI-stripped transcript. Always kills the process.
 */
async function runOne(prompt, expect, timeoutMs) {
  const child = pty.spawn(process.execPath, ["dist/index.js"], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: cliRoot,
    env,
    useConpty: true,
  });
  let raw = "";
  child.onData((data) => {
    raw += data;
    if (raw.length > 600_000) raw = raw.slice(-400_000);
  });

  try {
    const bootStart = Date.now();
    while (Date.now() - bootStart < BOOT_TIMEOUT_MS) {
      if (/Ask LiTT anything/.test(plain(raw))) break;
      await sleep(250);
    }
    const booted = /Ask LiTT anything/.test(plain(raw));
    if (!booted) return { booted: false, matched: false, transcript: plain(raw) };

    await sleep(1500);
    child.write(prompt);
    await sleep(500);
    child.write("\r");

    const start = Date.now();
    let matched = false;
    while (Date.now() - start < timeoutMs) {
      if (expect.test(plain(raw))) { matched = true; break; }
      await sleep(300);
    }
    // Let the final frame settle so the transcript includes the footer.
    await sleep(1500);
    return { booted: true, matched, transcript: plain(raw) };
  } finally {
    try { child.write("\x03"); } catch { /* gone */ }
    await sleep(400);
    try { child.kill(); } catch { /* gone */ }
  }
}

async function main() {
  // ─── 1. read README.md ───────────────────────────────────────────
  // A long answer is tail-clipped at the TOP ("earlier text clipped ·
  // PgUp"), so assert on lines from the middle/end of the README that the
  // painted transcript actually contains.
  const read = await runOne("read README.md", /(Railway|Codespaces|\.env\.local)/, 90_000);
  check("cockpit boots in a real PTY", read.booted);
  check("read README.md returns the file's real content", read.matched);
  check(
    "read README.md is served by read tools, not a model",
    /Read Tools|read-tools/i.test(read.transcript),
  );
  check(
    "read README.md does not answer with a byte count only",
    !/^\s*\d+ chars from/m.test(read.transcript),
  );
  check(
    "read README.md reports the tool actions it ran",
    /\d+ actions this turn/.test(read.transcript),
  );
  log("---- read transcript tail ----\n" + read.transcript.slice(-2500));

  // ─── 2. List the actual directory contents ───────────────────────
  const list = await runOne("List the actual directory contents.", /packages\//, 90_000);
  check("directory listing returns real entries", list.matched);
  check(
    "directory listing includes directories and files",
    /packages\//.test(list.transcript) && /package\.json/.test(list.transcript),
  );
  // The rendered listing is width-budgeted, so WHICH entries fit the
  // window varies with terminal size — requiring one specific name made
  // this check flaky (docs/ fell outside the window on a 2026-12-09 run
  // while the same build passed earlier). The invariant is: directories
  // are marked with a trailing slash and the hidden remainder is stated.
  const dirMarkers = list.transcript.match(/\b[a-zA-Z0-9._-]+\//g) ?? [];
  // The remainder line only exists when the directory is LARGER than the
  // rendered window. Asserting it unconditionally made the check depend on
  // how many entries this checkout happens to have (a fresh worktree root
  // landed on exactly 100 and had nothing to truncate).
  const shownCount = Number(/Top-level entries \((\d+)\)/.exec(list.transcript)?.[1] ?? 0);
  check(
    "directory listing marks directories and reports the remainder",
    dirMarkers.length >= 3 && (shownCount <= 100 || /and \d+ more/.test(list.transcript)),
  );
  check(
    "directory listing is not a bare match count",
    !/^\s*\d+ entr(y|ies)\s*$/m.test(list.transcript),
  );
  log("---- listing transcript tail ----\n" + list.transcript.slice(-2000));

  // ─── 3. Read and summarize README.md ─────────────────────────────
  const summary = await runOne(
    "Read and summarize README.md.",
    /(Railway|Codespaces|Supabase|Clerk|Stripe|pnpm dev)/i,
    SUMMARY_TIMEOUT_MS,
  );
  check("summarize request produces a grounded summary", summary.matched);
  check(
    "summarize request is served by the local model",
    /litt-(builder|coder|opencode|tools|hermes)/i.test(summary.transcript),
  );
  check(
    "summary does not claim the filesystem is inaccessible",
    !/(cannot|can't|unable to)\s+(access|read)\s+(the\s+)?(file|filesystem|files)/i.test(summary.transcript),
  );
  log("---- summary transcript tail ----\n" + summary.transcript.slice(-3000));

  return finish(results.every((r) => r.ok) ? 0 : 1);
}

function finish(code) {
  fs.writeFileSync(
    path.join(cliRoot, "litt-core-proof-evidence.txt"),
    evidence.join("\n") + "\n",
    "utf8",
  );
  process.exit(code);
}

main().catch((err) => {
  log("HARNESS ERROR: " + (err && err.stack ? err.stack : String(err)));
  finish(2);
});
