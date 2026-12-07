#!/data/data/com.termux/files/usr/bin/bash
# LiTT Termux/Android qualification — run ON THE PHONE, in Termux.
#
#   bash termux-qualify.sh [/path/to/workspace]
#
# READ-ONLY with respect to the installation: it never installs, upgrades,
# links or overwrites LiTT. All file activity happens in a fresh mktemp
# directory that is removed at the end. It writes exactly one evidence file.
#
# Every check prints PASS / FAIL / SKIP with the actual output it judged.
# Nothing is PASS without evidence in the log. Exit code: 0 only when there
# are no FAILs (SKIPs are reported and do not fail the script).
#
# Coverage: binary + provenance, doctor capabilities, authentication,
# Tailscale/local inference, deterministic routing, calculator, file read,
# isolated edit (append/insert/replace with integrity), command execution,
# cancellation (SIGINT), persistent history, cockpit rendering, layout width.

set -u

WORKSPACE="${1:-}"
EVIDENCE="${HOME}/termux-qualify-evidence-$(date -u +%Y%m%dT%H%M%SZ).txt"
fail_count=0
skip_count=0
pass_count=0

log() { printf '%s\n' "$*" | tee -a "$EVIDENCE"; }
pass() { log "PASS  $*"; pass_count=$((pass_count + 1)); }
fail() { log "FAIL  $*"; fail_count=$((fail_count + 1)); }
skip() { log "SKIP  $*"; skip_count=$((skip_count + 1)); }
hr() { log "----------------------------------------------------------------"; }

# Candidate-only. Explicit LITT_BIN wins; otherwise litt-candidate. There is
# deliberately NO fallback to `litt`: this script qualifies the candidate, and
# testing the stable executable while reporting candidate results would be a
# silent, false PASS. Set LITT_BIN to override.
LITT_BIN="${LITT_BIN:-}"
if [ -z "$LITT_BIN" ] && command -v litt-candidate >/dev/null 2>&1; then
  LITT_BIN="$(command -v litt-candidate)"
fi
if [ -z "$LITT_BIN" ] || [ ! -x "$LITT_BIN" ]; then
  log "FATAL candidate executable not found (LITT_BIN=${LITT_BIN:-unset}, litt-candidate not on PATH)."
  log "Refusing to fall back to the stable 'litt'. Install litt-candidate or set LITT_BIN. Nothing was changed."
  exit 2
fi
case "$LITT_BIN" in
  */litt) log "FATAL LITT_BIN points at the stable 'litt' binary — candidate qualification aborted."; exit 2 ;;
esac
# All `litt …` calls below resolve to the selected candidate binary.
litt() { "$LITT_BIN" "$@"; }

log "=== LiTT Termux qualification — $(date -u +%FT%TZ) ==="
log "binary under test: $LITT_BIN"
log "litt --version: $(litt --version 2>&1 | head -1)"
log "evidence: $EVIDENCE"
hr

# ─── 1. Environment ────────────────────────────────────────────────
log "CHECK 1 — environment"
log "  $(uname -a)"
log "  TERM=${TERM:-?} COLUMNS=${COLUMNS:-?} LINES=${LINES:-?} PREFIX=${PREFIX:-unset}"
if command -v node >/dev/null 2>&1; then
  log "  node $(node --version)"
else
  fail "node not found on PATH"
fi
if command -v litt >/dev/null 2>&1; then pass "litt resolves at $(command -v litt)"; fi
hr

# ─── 2. Build provenance ───────────────────────────────────────────
log "CHECK 2 — build provenance (doctor --paths)"
PATHS_OUT="$(litt doctor --paths 2>&1 || true)"
printf '%s\n' "$PATHS_OUT" > "${EVIDENCE}.paths"
BUILD_LINE="$(printf '%s\n' "$PATHS_OUT" | grep -i 'Build SHA' | head -1)"
if printf '%s\n' "$BUILD_LINE" | grep -qi 'fresh'; then
  pass "build provenance fresh — $BUILD_LINE"
elif printf '%s\n' "$BUILD_LINE" | grep -qi 'stale'; then
  fail "build is stale — $BUILD_LINE"
else
  fail "no build provenance line (expected 'Build SHA: … fresh')"
fi
LAUNCH_LINE="$(printf '%s\n' "$PATHS_OUT" | grep -i 'Launcher state' | head -1)"
log "  ${LAUNCH_LINE:-launcher state not reported}"
# The provenance line must name the commit this checkout is at, or the phone
# is testing something other than the reviewed candidate.
SCRIPT_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo .)"
REPO_SHA="$(git -C "$SCRIPT_DIR" rev-parse --short=8 HEAD 2>/dev/null || true)"
if [ -n "$REPO_SHA" ]; then
  if printf '%s\n' "$BUILD_LINE" | grep -q "$REPO_SHA"; then
    pass "build SHA matches this checkout ($REPO_SHA)"
  else
    fail "build SHA does not match this checkout ($REPO_SHA) — $BUILD_LINE"
  fi
else
  fail "cannot read HEAD from $SCRIPT_DIR (not a git checkout) — candidate identity unproven"
fi
hr

# ─── 3. Doctor capabilities (truthful reporting) ───────────────────
log "CHECK 3 — doctor capabilities"
DOCTOR_OUT="$(litt doctor 2>&1 || true)"
printf '%s\n' "$DOCTOR_OUT" > "${EVIDENCE}.doctor"
for key in "Provider keys" "Runtime Capabilities" "Execution:" "Workspace access" "MCP" "Bridge" "n8n bridge" "Auth"; do
  if printf '%s\n' "$DOCTOR_OUT" | grep -q "$key"; then
    log "  reported: $(printf '%s\n' "$DOCTOR_OUT" | grep "$key" | head -1)"
  else
    fail "doctor does not report '$key'"
  fi
done
if printf '%s\n' "$DOCTOR_OUT" | grep -q "Workspace access: read + write"; then
  pass "workspace is readable and writable"
fi
hr

# ─── 4. Authentication ─────────────────────────────────────────────
log "CHECK 4 — authentication state"
WHOAMI_OUT="$(litt whoami 2>&1 || true)"
printf '%s\n' "$WHOAMI_OUT" > "${EVIDENCE}.whoami"
if printf '%s\n' "$WHOAMI_OUT" | grep -qi "signed in"; then
  pass "signed in — $(printf '%s\n' "$WHOAMI_OUT" | grep -i 'email' | head -1)"
else
  skip "signed out (local-only operation is still qualified below); $(printf '%s\n' "$WHOAMI_OUT" | head -1)"
fi
# Credential file must exist and be 600 when signed in via the file store.
CRED="${HOME}/.config/litt/default.json"
if [ -f "$CRED" ]; then
  MODE="$(stat -c '%a' "$CRED" 2>/dev/null || echo '?')"
  if [ "$MODE" = "600" ]; then pass "credential file mode 600"; else fail "credential file mode is $MODE (expected 600)"; fi
fi
hr

# ─── 5. Inference over the active route ────────────────────────────
log "CHECK 5 — inference (local Ollama / Tailscale route)"
ROUTE_LINE="$(printf '%s\n' "$DOCTOR_OUT" | grep -iE 'Active route|Ollama Route' | head -2)"
log "  ${ROUTE_LINE:-no route line}"
START=$(date +%s%3N)
INFER_OUT="$(litt ask "Reply with exactly: TERMUX_OK" --yes 2>&1 || true)"
END=$(date +%s%3N)
if printf '%s\n' "$INFER_OUT" | grep -q "TERMUX_OK"; then
  pass "inference answered in $((END - START))ms — $(printf '%s\n' "$INFER_OUT" | grep -i 'Model:' | head -1)"
else
  fail "inference did not return TERMUX_OK — $(printf '%s\n' "$INFER_OUT" | tail -3 | tr '\n' ' ')"
fi
hr

# ─── 6. Deterministic paths (no model needed) ──────────────────────
log "CHECK 6 — deterministic calculator and routing"
CALC_START=$(date +%s%3N)
CALC_OUT="$(litt ask "what is 17*3" --yes 2>&1 || true)"
CALC_MS=$(( $(date +%s%3N) - CALC_START ))
if printf '%s\n' "$CALC_OUT" | grep -qE '(^|[^0-9])51([^0-9]|$)'; then
  pass "calculator returned 51 in ${CALC_MS}ms"
else
  fail "calculator did not return 51 — $(printf '%s\n' "$CALC_OUT" | tail -2 | tr '\n' ' ')"
fi
if printf '%s\n' "$CALC_OUT" | grep -qi "Files changed"; then
  fail "calculator run reported file changes (must be side-effect free)"
fi
hr

# ─── Isolated workspace ───────────────────────────────────────────
TMPWS="$(mktemp -d "${TMPDIR:-$HOME}/litt-termux-qualify.XXXXXX")" || TMPWS=""
if [ -z "$TMPWS" ]; then
  fail "could not create an isolated workspace"
  TMPWS=""
else
  if [ -n "$WORKSPACE" ]; then
    # Optional: also report the user's workspace, but never write into it.
    log "  user workspace (read-only reference): $WORKSPACE"
  fi
  printf '{"name":"termux-qualify","version":"1.0.0"}\n' > "$TMPWS/package.json"
  printf 'seed line\n' > "$TMPWS/notes.md"
  printf '{"keep":"unchanged"}\n' > "$TMPWS/unrelated.json"
  UNRELATED_BEFORE="$(sha256sum "$TMPWS/unrelated.json" | cut -d' ' -f1)"

  cd "$TMPWS" || fail "cd into isolated workspace"

  # ─── 7. File reading ─────────────────────────────────────────────
  log "CHECK 7 — file reading"
  READ_OUT="$(litt ask "read notes.md and tell me what it says" --yes 2>&1 || true)"
  if printf '%s\n' "$READ_OUT" | grep -q "seed line"; then
    pass "read notes.md and answered with its content"
  else
    fail "read did not surface 'seed line' — $(printf '%s\n' "$READ_OUT" | tail -2 | tr '\n' ' ')"
  fi
  hr

  # ─── 8. Isolated editing ────────────────────────────────────────
  log "CHECK 8 — isolated editing (append / insert / replace, verified)"
  litt ask "append hello to notes.md" --yes >/dev/null 2>&1 || true
  if grep -q "hello" notes.md && head -1 notes.md | grep -q "seed line"; then
    pass "append preserved the original line and added 'hello'"
  else
    fail "append result wrong — $(tr '\n' '|' < notes.md)"
  fi

  litt ask "insert IMPORTANT after the line seed in notes.md" --yes >/dev/null 2>&1 || true
  if [ "$(sed -n 2p notes.md)" = "IMPORTANT" ]; then
    pass "insert-after placed IMPORTANT on line 2"
  else
    fail "insert-after result wrong — $(tr '\n' '|' < notes.md)"
  fi

  litt ask "replace hello with goodbye in notes.md" --yes >/dev/null 2>&1 || true
  if grep -q "goodbye" notes.md && ! grep -q "^hello$" notes.md; then
    pass "replace changed hello -> goodbye and kept other lines"
  else
    fail "replace result wrong — $(tr '\n' '|' < notes.md)"
  fi

  UNRELATED_AFTER="$(sha256sum "$TMPWS/unrelated.json" | cut -d' ' -f1)"
  if [ "$UNRELATED_BEFORE" = "$UNRELATED_AFTER" ]; then
    pass "unrelated.json untouched (sha256 unchanged)"
  else
    fail "unrelated.json was modified by an unrelated request"
  fi
  hr

  # ─── 9. Command execution ───────────────────────────────────────
  log "CHECK 9 — command execution"
  RUN_OUT="$(litt ask "create runme.js that prints exactly: TERMUX_RUN_OK then run it with node" --yes 2>&1 || true)"
  if printf '%s\n' "$RUN_OUT" | grep -q "TERMUX_RUN_OK" && [ -f runme.js ]; then
    pass "created runme.js and captured real stdout TERMUX_RUN_OK"
  else
    fail "script execution failed — $(printf '%s\n' "$RUN_OUT" | tail -3 | tr '\n' ' ')"
  fi
  hr

  # ─── 10. Cancellation ───────────────────────────────────────────
  log "CHECK 10 — cancellation (SIGINT)"
  BEFORE_CANCEL="$(sha256sum notes.md unrelated.json | sha256sum | cut -d' ' -f1)"
  litt ask "explain the entire architecture of this project in depth, with examples" --yes >/dev/null 2>&1 &
  CANCEL_PID=$!
  sleep 2
  kill -INT "$CANCEL_PID" 2>/dev/null || true
  WAITED=0
  while kill -0 "$CANCEL_PID" 2>/dev/null && [ "$WAITED" -lt 20 ]; do
    sleep 0.5
    WAITED=$((WAITED + 1))
  done
  if kill -0 "$CANCEL_PID" 2>/dev/null; then
    kill -KILL "$CANCEL_PID" 2>/dev/null || true
    fail "cancelled run ignored SIGINT for 10s"
  else
    wait "$CANCEL_PID" 2>/dev/null
    CANCEL_CODE=$?
    AFTER_CANCEL="$(sha256sum notes.md unrelated.json | sha256sum | cut -d' ' -f1)"
    if [ "$BEFORE_CANCEL" = "$AFTER_CANCEL" ]; then
      pass "SIGINT stopped the run (exit $CANCEL_CODE) with no file changes"
    else
      fail "cancellation changed files"
    fi
  fi
  hr

  # ─── 11. Persistent history ─────────────────────────────────────
  log "CHECK 11 — persistent history"
  litt ask --session termux-qualify "create hist.txt containing history-marker" --yes >/dev/null 2>&1 || true
  SESSIONS_OUT="$(litt ask --sessions 2>&1 || true)"
  if printf '%s\n' "$SESSIONS_OUT" | grep -q "termux-qualify"; then
    pass "session 'termux-qualify' persisted and is listed"
  else
    fail "session did not persist — $(printf '%s\n' "$SESSIONS_OUT" | head -3 | tr '\n' ' ')"
  fi
  hr

  # ─── 12. Cockpit rendering ──────────────────────────────────────
  log "CHECK 12 — cockpit rendering (40 columns, 6s)"
  if command -v script >/dev/null 2>&1; then
    COCKPIT_OUT="$( (COLUMNS=40 LINES=24 timeout 6 script -q -c "$LITT_BIN" /dev/null 2>&1 || true) )"
    printf '%s\n' "$COCKPIT_OUT" > "${EVIDENCE}.cockpit"
    if printf '%s\n' "$COCKPIT_OUT" | grep -q "Ask LiTT"; then
      pass "cockpit rendered its composer at 40 columns"
    elif printf '%s\n' "$COCKPIT_OUT" | grep -qi "error\|cannot find module"; then
      fail "cockpit crashed at 40 columns"
    else
      fail "cockpit did not render a composer at 40 columns (see ${EVIDENCE}.cockpit)"
    fi
  else
    skip "script(1) unavailable — run 'COLUMNS=40 litt' interactively and confirm the composer renders"
  fi
  hr

  cd "$HOME" || true
  rm -rf "$TMPWS"
fi

# ─── Summary ──────────────────────────────────────────────────────
log ""
log "=== SUMMARY: $pass_count passed, $fail_count failed, $skip_count skipped ==="
log "Evidence file: $EVIDENCE"
if [ "$fail_count" -gt 0 ]; then
  log "NOT QUALIFIED — send this evidence file back."
  exit 1
fi
if [ "$skip_count" -gt 0 ]; then
  log "NOT QUALIFIED — $skip_count skipped (full qualification requires 0 SKIP)."
  exit 1
fi
if [ "$pass_count" -lt 12 ]; then
  log "NOT QUALIFIED — only $pass_count PASS (full qualification requires 12)."
  exit 1
fi
log "QUALIFIED on this device: 12+ PASS, 0 FAIL, 0 SKIP."
exit 0
