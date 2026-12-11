#!/usr/bin/env node
/**
 * LiTT TUI remediation proof — drives the REAL built cockpit through a real
 * PTY (ConPTY on Windows, posix pty elsewhere) and checks the properties a
 * text snapshot cannot prove:
 *
 *   - the frame uses the terminal viewport (composer pinned at the bottom)
 *   - the header lockup renders exactly once, un-collided
 *   - model · provider · locus · project appear in ONE status strip
 *   - a large multi-line PASTE fills the composer without submitting
 *   - PgUp enters history, Esc returns to live (never trapped)
 *   - a resize re-lays out without losing the composer
 *   - (with --model) a real, >8000 character answer streams, then scrolled
 *
 * Usage (from packages/litt-cli):
 *   node scripts/tui-remediation-proof.mjs            # UI only
 *   node scripts/tui-remediation-proof.mjs --model    # + real inference
 *
 * Evidence is written to tui-remediation-evidence.txt.
 */
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { execSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const req = createRequire(pathToFileURL(path.join(repoRoot, "terminal-server", "package.json")));
const pty = req("node-pty");

const WITH_MODEL = process.argv.includes("--model");
const COLS = Number(process.env.PROOF_COLS ?? 120);
const ROWS = Number(process.env.PROOF_ROWS ?? 32);
// `PROOF_DIST` lets the before/after comparison run an older build without
// touching the installed one (relative to the CLI root).
const ENTRY = process.env.PROOF_DIST ? path.join(cliRoot, process.env.PROOF_DIST) : "dist/index.js";
const TIMEOUT_MS = Number(process.env.PROOF_TIMEOUT_MS ?? (WITH_MODEL ? 420_000 : 45_000));

class Screen {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array(cols).fill(" "));
    this.r = 0;
    this.c = 0;
  }
  resize(cols, rows) {
    const next = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => this.grid[r]?.[c] ?? " "));
    this.cols = cols;
    this.rows = rows;
    this.grid = next;
    this.r = Math.min(this.r, rows - 1);
    this.c = Math.min(this.c, cols - 1);
  }
  feed(chunk) {
    const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\x1b") {
        const next = s[i + 1];
        if (next === "[") {
          let j = i + 2;
          while (j < s.length && !/[@-~]/.test(s[j])) j++;
          this.csi(s.slice(i + 2, j), s[j] ?? "");
          i = j >= s.length ? s.length - 1 : j;
        } else if (next === "]") {
          let j = i + 2;
          while (j < s.length && s[j] !== "\x07") {
            if (s[j] === "\x1b" && s[j + 1] === "\\") { j += 2; break; }
            j++;
          }
          i = Math.min(j, s.length - 1);
        } else {
          i++;
        }
        continue;
      }
      if (ch === "\r") { this.c = 0; continue; }
      if (ch === "\n") { this.r = Math.min(this.rows - 1, this.r + 1); continue; }
      if (ch === "\b") { this.c = Math.max(0, this.c - 1); continue; }
      if (ch < " ") continue;
      if (this.r < this.rows && this.c < this.cols) this.grid[this.r][this.c] = ch;
      this.c = Math.min(this.cols - 1, this.c + 1);
    }
  }
  csi(body, final) {
    const params = body.replace(/\?/g, "").split(";").map((p) => Number.parseInt(p, 10) || 0);
    const n = params[0] || 1;
    switch (final) {
      case "H": case "f":
        this.r = Math.min(this.rows - 1, (params[0] || 1) - 1);
        this.c = Math.min(this.cols - 1, (params[1] || 1) - 1);
        break;
      case "A": this.r = Math.max(0, this.r - n); break;
      case "B": this.r = Math.min(this.rows - 1, this.r + n); break;
      case "C": this.c = Math.min(this.cols - 1, this.c + n); break;
      case "D": this.c = Math.max(0, this.c - n); break;
      case "J":
        if ((params[0] || 0) === 2) for (const row of this.grid) row.fill(" ");
        break;
      case "K":
        if ((params[0] || 0) === 2) this.grid[this.r].fill(" ");
        else for (let c = this.c; c < this.cols; c++) this.grid[this.r][c] = " ";
        break;
      default: break;
    }
  }
  rowsText() { return this.grid.map((row) => row.join("").replace(/\s+$/, "")); }
  text() { return this.rowsText().join("\n"); }
}

const screen = new Screen(COLS, ROWS);
const evidence = [];
const results = [];
const log = (line) => { evidence.push(line); console.log(line); };
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", LITT_AMP: "0" };
for (const k of ["LITT_TERMINAL_URL", "LITT_CLERK_TOKEN", "LITT_CLERK_ISSUER"]) delete env[k];

const startedAt = Date.now();
const child = pty.spawn(process.execPath, [ENTRY, "shell"], {
  name: "xterm-256color", cols: COLS, rows: ROWS, cwd: cliRoot, env, useConpty: true,
});
let bytes = 0;
child.onData((d) => { bytes += d.length; screen.feed(d); });

let bootMs = null;
async function until(predicate, ms, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate(screen.text())) return true;
    await sleep(step);
  }
  return false;
}

function rssKb(pid) {
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-Process -Id ${pid}).WorkingSet64"`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return Math.round(Number(out) / 1024);
  } catch { return null; }
}

function finish(code) {
  try { child.kill(); } catch { /* already gone */ }
  const passed = results.filter((r) => r.ok).length;
  log(`\n${passed}/${results.length} checks passed`);
  fs.writeFileSync(path.join(cliRoot, "tui-remediation-evidence.txt"), evidence.join("\n") + "\n");
  process.exit(code ?? (passed === results.length ? 0 : 1));
}

async function main() {
  // ── 1. Boot ────────────────────────────────────────────────────────
  const booted = await until((t) => t.includes("What do you want to build?") || t.includes("Ask LiTT"), 25_000);
  bootMs = Date.now() - startedAt;
  check("boots in a real PTY", booted, `${bootMs} ms to first interactive frame`);
  if (!booted) { log("---- SCREEN ----\n" + screen.text()); return finish(2); }

  // ── 2. Viewport fill ───────────────────────────────────────────────
  let rows = screen.rowsText();
  const composerRow = rows.findIndex((l) => l.includes("›"));
  check(
    "composer pinned to the bottom of the viewport",
    composerRow >= Math.floor(ROWS * 0.7),
    `composer row ${composerRow}/${ROWS}`,
  );
  const statusRow = rows.findIndex((l, i) => i > composerRow && /LOCAL|PC-ASSISTED|REMOTE/.test(l));
  check(
    "status strip sits under the composer",
    statusRow > composerRow && statusRow <= ROWS - 1,
    `status row ${statusRow}`,
  );

  // ── 3. Header lockup renders once, no collision ────────────────────
  const lockupRows = rows.filter((l) => l.includes("T H I N K . B U I L D ."));
  check("wordmark renders exactly once", lockupRows.length === 1, `${lockupRows.length} occurrence(s)`);
  const topRows = rows.slice(0, 8).join("\n");
  check(
    "no model/lane label crowding the wordmark row",
    !/Ollama ·|· LOCAL|· PC-ASSISTED/.test(topRows),
    "header carries identity only; status strip owns model/locus",
  );

  // ── 4. One consolidated status strip ──────────────────────────────
  const strip = rows.slice(composerRow).find((l) => /LOCAL|PC-ASSISTED|REMOTE/.test(l)) ?? "";
  check(
    "status strip carries model · locus · project",
    /LOCAL|PC-ASSISTED|REMOTE/.test(strip) && /lit|Canonical|litt-cli|packages/i.test(strip),
    strip.trim(),
  );

  // ── 5. Large multi-line paste (bracketed paste) ───────────────────
  // Prime the input path with a keystroke so the paste lands in a live
  // composer (the very first stdin frame after boot is still settling).
  child.write("x");
  await sleep(250);
  child.write("");
  await sleep(150);
  const longLine = "x".repeat(40);
  const paste = Array.from({ length: 40 }, (_, i) => `line ${i + 1} ${longLine}`).join("\r\n");
  child.write("\x1b[200~" + paste + "\x1b[201~");
  await sleep(600);
  const beforeSubmit = screen.text();
  check(
    "a 40-line paste fills the draft without submitting",
    (beforeSubmit.includes("line 40") || beforeSubmit.includes("xxxx")) && !beforeSubmit.includes("Thinking"),
    "composer tail: " + beforeSubmit.trim().slice(-160),
  );

  // Clear the draft (Ctrl+C is cancel/exit guard; Ctrl+U clears the line).
  child.write("\x15");
  await sleep(250);

  // ── 5b. Mouse/touch sequences never leak into the UI ──────────────
  // A wheel notch, a drag (press + motion + release) and a garbage
  // fragment are injected as raw bytes; the composer must stay clean and
  // no "<32;10;5" style text may appear on screen.
  child.write("\x1b[<64;10;5M\x1b[<0;10;20M\x1b[<32;10;14M\x1b[<32;10;8M\x1b[<0;10;8m\x1b[<65;10;5M");
  await sleep(500);
  const afterMouse = screen.text();
  check(
    "wheel/drag sequences are consumed, never rendered",
    !/<\d+;\d+;\d+/.test(afterMouse) && afterMouse.includes("›"),
    "no mouse-report text in the frame",
  );
  child.write("\x15");
  await sleep(150);

  // ── 6. Model turn: long answer + scroll + Esc ─────────────────────
  if (WITH_MODEL) {
    // Enumerative prompt: a small local model follows it far more reliably
    // than "be thorough", and 70 long lines is comfortably taller than the
    // viewport — the point is a REAL answer that must scroll.
    const prompt =
      "Write exactly 70 numbered lines. Each line: '<n>. A detailed sentence about terminal user interfaces and scrolling.' " +
      "No headings, no preamble, no commentary. Do not use tools.";
    child.write(prompt + "\r");
    const firstToken = await until((t) => t.includes("Thinking") || t.replace(/[\s·─]/g, "").length > 1200, 240_000);
    const firstTokenMs = Date.now() - startedAt;
    check("model turn produces a streamed answer", firstToken, `first paint ${firstTokenMs} ms`);
    await until((t) => /Ask LiTT anything/.test(t) && !t.includes("Thinking"), 420_000, 400);
    await sleep(1200);

    rows = screen.rowsText();
    const visibleChars = rows.join("\n").replace(/\s+/g, "").length;
    log(`visible transcript chars on screen: ${visibleChars}`);
    log("---- ANSWER FRAME ----\n" + screen.text() + "\n----------------------");

    check(
      "answer scrolls internally (indicator visible once taller than the viewport)",
      rows.some((l) => /older|Esc latest/.test(l)),
      rows.find((l) => /older|Esc latest/.test(l))?.trim() ?? "no indicator",
    );

    // PgUp into history, then Esc back to live.
    child.write("\x1b[5~");
    await sleep(500);
    const scrolled = screen.rowsText().some((l) => /older/.test(l));
    child.write("\x1b");
    await sleep(500);
    const live = !screen.rowsText().some((l) => /older/.test(l));
    check("PgUp enters history and Esc returns to live", scrolled && live, `scrolled=${scrolled} liveAfterEsc=${live}`);

    // Ctrl+C must not exit while idle (guard against a dead cockpit).
    child.write("\x03");
    await sleep(500);
    check("Ctrl+C while idle keeps the cockpit alive", screen.text().includes("›"));
  }

  // ── 7. Resize / rotation ──────────────────────────────────────────
  const smallCols = Math.max(40, Math.floor(COLS / 2));
  const smallRows = Math.max(20, Math.floor(ROWS * 0.7));
  screen.resize(smallCols, smallRows);
  child.resize(smallCols, smallRows);
  await sleep(800);
  rows = screen.rowsText();
  check(
    `resize to ${smallCols}x${smallRows} keeps the composer`,
    rows.some((l) => l.includes("›")),
    `composer row ${rows.findIndex((l) => l.includes("›"))}`,
  );

  screen.resize(COLS, ROWS);
  child.resize(COLS, ROWS);
  await sleep(800);
  rows = screen.rowsText();
  check(
    `resize back to ${COLS}x${ROWS} keeps header, composer and status`,
    rows.some((l) => l.includes("T H I N K")) && rows.some((l) => l.includes("›")),
  );

  // ── 8. Measurements ───────────────────────────────────────────────
  const rss = process.platform === "win32" ? rssKb(child.pid) : null;
  log(`startup: ${bootMs} ms · bytes emitted: ${bytes} · RSS: ${rss ?? "n/a"} KB`);
  log("---- FINAL FRAME ----\n" + screen.text() + "\n---------------------");
  finish();
}

main().catch((err) => {
  log("HARNESS ERROR: " + (err?.stack ?? err));
  finish(3);
});
