#!/data/data/com.termux/files/usr/bin/bash
# LiTT Termux/Android qualification — run ON THE PHONE, in Termux.
#
#   bash termux-qualify.sh [/path/to/workspace]
#
# READ-ONLY with respect to the installation: it never installs, upgrades,
# links or overwrites LiTT. All file activity happens in a fresh mktemp
# directory that is removed at the end. It writes one evidence file (plus
# sidecar captures) and nothing else.
#
# COUNTING CONTRACT — read this before comparing numbers:
#   14 GROUPS  = the capability areas in the qualification report.
#   N ASSERTIONS = every PASS/FAIL/SKIP line the script emits.
#   A group passes only when ALL of its assertions pass. A SKIP is not a
#   pass. The gate is 14/14 groups, 0 FAIL, 0 SKIP — never "14 PASS" read
#   as an assertion count.
#
# WHAT AUTOMATION CANNOT PROVE:
#   Rendering bytes in a PTY are not a phone keyboard. Groups 13 proves that
#   keystrokes reach the composer and survive a keyboard-sized resize; group
#   14 requires hand-recorded device evidence for keyboard hide/show cycles,
#   focus after cancellation/response, long-press selection, paste and both
#   orientations. Without that file the run is NOT QUALIFIED — a skip counts
#   as unproven, never as a pass.
#
# HARNESS INTEGRITY:
#   - The 40-column cockpit check sets the PTY size with stty INSIDE the
#     PTY and POLLS for readiness instead of killing the app after a fixed
#     6 s. A cold phone start is not a missing composer.
#   - The SIGINT check resolves the actual node pid and requires exit 130,
#     reaped descendants and unchanged files. Signalling the launcher pid
#     is how a correct CLI can look unresponsive.
#
# Exit code 0 only when all 14 groups pass with zero FAIL and zero SKIP.

set -u

WORKSPACE="${1:-}"
EVIDENCE="${HOME}/termux-qualify-evidence-$(date -u +%Y%m%dT%H%M%SZ).txt"
GROUPS_TOTAL=14
GROUP_PASSED=0
GROUP_FAILED=0
TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_SKIP=0
CUR_NAME=""
CUR_PASS=0
CUR_FAIL=0
CUR_SKIP=0

log() { printf '%s\n' "$*" | tee -a "$EVIDENCE"; }
pass() { log "PASS  $*"; CUR_PASS=$((CUR_PASS + 1)); TOTAL_PASS=$((TOTAL_PASS + 1)); }
fail() { log "FAIL  $*"; CUR_FAIL=$((CUR_FAIL + 1)); TOTAL_FAIL=$((TOTAL_FAIL + 1)); }
skip() { log "SKIP  $*"; CUR_SKIP=$((CUR_SKIP + 1)); TOTAL_SKIP=$((TOTAL_SKIP + 1)); }
hr() { log "----------------------------------------------------------------"; }

group_start() { # <number> <name>
  CUR_NAME="$2"
  CUR_PASS=0
  CUR_FAIL=0
  CUR_SKIP=0
  log ""
  log "CHECK $1 — $2"
}

group_end() {
  if [ $((CUR_PASS + CUR_FAIL + CUR_SKIP)) -eq 0 ]; then
    # Never a vacuous pass: a group that ran no assertion is a failure.
    fail "group '$CUR_NAME' executed no assertions"
  fi
  if [ "$CUR_FAIL" -gt 0 ]; then
    GROUP_FAILED=$((GROUP_FAILED + 1))
    log "GROUP $CUR_NAME: FAIL ($CUR_PASS passed, $CUR_FAIL failed, $CUR_SKIP skipped)"
  elif [ "$CUR_SKIP" -gt 0 ]; then
    GROUP_FAILED=$((GROUP_FAILED + 1))
    log "GROUP $CUR_NAME: UNPROVEN — $CUR_SKIP skipped ($CUR_PASS passed, $CUR_FAIL failed)"
  else
    GROUP_PASSED=$((GROUP_PASSED + 1))
    log "GROUP $CUR_NAME: PASS ($CUR_PASS assertions)"
  fi
  hr
}

# Children of a pid: pgrep when present, /proc otherwise.
children_of() {
  local pid="$1" entry ppid
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -P "$pid" 2>/dev/null
    return
  fi
  for entry in /proc/[0-9]*; do
    ppid="$(awk '{print $4}' "$entry/stat" 2>/dev/null)"
    if [ "$ppid" = "$pid" ]; then
      basename "$entry"
    fi
  done
}

# Descend to the process whose cmdline is node (the launcher execs node, but
# a wrapper may leave a shell in between).
node_pid_for() {
  local pid="$1" child found
  if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'node'; then
    printf '%s' "$pid"
    return 0
  fi
  for child in $(children_of "$pid"); do
    found="$(node_pid_for "$child")"
    if [ -n "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
  done
  return 1
}

# Candidate-only. Explicit LITT_BIN wins; otherwise litt-candidate. There is
# deliberately NO fallback to `litt`: this script qualifies the candidate, and
# testing the stable executable while reporting candidate results would be a
# silent, false PASS.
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
litt() { "$LITT_BIN" "$@"; }

log "=== LiTT Termux qualification — $(date -u +%FT%TZ) ==="
log "binary under test: $LITT_BIN"
log "litt --version: $(litt --version 2>&1 | head -1)"
log "evidence: $EVIDENCE"
log "counting: 14 groups; every PASS/FAIL/SKIP line is one assertion"

# ─── 1. Environment ────────────────────────────────────────────────
group_start 1 "environment"
log "  $(uname -a)"
log "  TERM=${TERM:-?} COLUMNS=${COLUMNS:-?} LINES=${LINES:-?} PREFIX=${PREFIX:-unset}"
if command -v node >/dev/null 2>&1; then
  pass "node $(node --version)"
else
  fail "node not found on PATH"
fi
if command -v litt >/dev/null 2>&1; then pass "stable launcher resolves at $(command -v litt)"; else fail "stable launcher 'litt' not on PATH"; fi
group_end

# ─── 2. Build provenance ───────────────────────────────────────────
group_start 2 "build provenance"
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
group_end

# ─── 3. Doctor capabilities (truthful reporting) ───────────────────
group_start 3 "doctor capabilities"
DOCTOR_OUT="$(litt doctor 2>&1 || true)"
printf '%s\n' "$DOCTOR_OUT" > "${EVIDENCE}.doctor"
for key in "Provider keys" "Runtime Capabilities" "Execution:" "Workspace access" "MCP" "Bridge" "n8n bridge" "Auth"; do
  if printf '%s\n' "$DOCTOR_OUT" | grep -q "$key"; then
    pass "doctor reports '$key' — $(printf '%s\n' "$DOCTOR_OUT" | grep "$key" | head -1)"
  else
    fail "doctor does not report '$key'"
  fi
done
if printf '%s\n' "$DOCTOR_OUT" | grep -q "Workspace access: read + write"; then
  pass "workspace is readable and writable"
else
  fail "workspace access is not read + write"
fi
group_end

# ─── 4. Authentication ─────────────────────────────────────────────
group_start 4 "authentication"
WHOAMI_OUT="$(litt whoami 2>&1 || true)"
printf '%s\n' "$WHOAMI_OUT" > "${EVIDENCE}.whoami"
if printf '%s\n' "$WHOAMI_OUT" | grep -qi "signed in"; then
  pass "signed in — $(printf '%s\n' "$WHOAMI_OUT" | grep -i 'email' | head -1)"
else
  skip "signed out (local-only operation is still qualified below); $(printf '%s\n' "$WHOAMI_OUT" | head -1)"
fi
CRED="${HOME}/.config/litt/default.json"
if [ -f "$CRED" ]; then
  MODE="$(stat -c '%a' "$CRED" 2>/dev/null || echo '?')"
  if [ "$MODE" = "600" ]; then pass "credential file mode 600"; else fail "credential file mode is $MODE (expected 600)"; fi
else
  log "  no credential file at $CRED (signed-out local mode)"
fi
group_end

# ─── 5. Inference over the active route ────────────────────────────
group_start 5 "route inference"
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
group_end

# ─── 6. Deterministic calculator ───────────────────────────────────
group_start 6 "deterministic calculator"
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
else
  pass "calculator left files unchanged (no change receipt)"
fi
group_end

# ─── Isolated workspace ───────────────────────────────────────────
TMPWS="$(mktemp -d "${TMPDIR:-$HOME}/litt-termux-qualify.XXXXXX")" || TMPWS=""
if [ -z "$TMPWS" ]; then
  for spec in "7|file reading" "8|isolated editing" "9|command execution" "10|cancellation" "11|persistent history" "12|cockpit rendering" "13|interactive input and resize"; do
    group_start "${spec%%|*}" "${spec#*|}"
    fail "isolated workspace could not be created — check not executable"
    group_end
  done
else
  if [ -n "$WORKSPACE" ]; then
    log "  user workspace (read-only reference): $WORKSPACE"
  fi
  printf '{"name":"termux-qualify","version":"1.0.0"}\n' > "$TMPWS/package.json"
  printf 'seed line\n' > "$TMPWS/notes.md"
  printf '{"keep":"unchanged"}\n' > "$TMPWS/unrelated.json"
  UNRELATED_BEFORE="$(sha256sum "$TMPWS/unrelated.json" | cut -d' ' -f1)"
  cd "$TMPWS" || log "  WARN could not cd into $TMPWS"

  # ─── 7. File reading ─────────────────────────────────────────────
  group_start 7 "file reading"
  READ_OUT="$(litt ask "read notes.md and tell me what it says" --yes 2>&1 || true)"
  if printf '%s\n' "$READ_OUT" | grep -q "seed line"; then
    pass "read notes.md and answered with its content"
  else
    fail "read did not surface 'seed line' — $(printf '%s\n' "$READ_OUT" | tail -2 | tr '\n' ' ')"
  fi
  if printf '%s\n' "$READ_OUT" | grep -qi "no model call"; then
    pass "read ran deterministically (no model call)"
  else
    fail "read was routed to a model — $(printf '%s\n' "$READ_OUT" | grep -iE 'Model:|Served by' | head -1)"
  fi
  group_end

  # ─── 8. Isolated editing ────────────────────────────────────────
  group_start 8 "isolated editing"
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
  group_end

  # ─── 9. Command execution ───────────────────────────────────────
  group_start 9 "command execution"
  RUN_OUT="$(litt ask "create runme.js that prints exactly: TERMUX_RUN_OK then run it with node" --yes 2>&1 || true)"
  if printf '%s\n' "$RUN_OUT" | grep -q "TERMUX_RUN_OK" && [ -f runme.js ]; then
    pass "created runme.js and captured real stdout TERMUX_RUN_OK"
  else
    fail "script execution failed — $(printf '%s\n' "$RUN_OUT" | tail -3 | tr '\n' ' ')"
  fi
  group_end

  # ─── 10. Cancellation ───────────────────────────────────────────
  group_start 10 "cancellation"
  BEFORE_CANCEL="$(sha256sum notes.md unrelated.json | sha256sum | cut -d' ' -f1)"
  litt ask "explain the entire architecture of this project in depth, with examples" --yes > cancel.out 2>&1 &
  CANCEL_WRAPPER=$!
  sleep 2
  CANCEL_NODE="$(node_pid_for "$CANCEL_WRAPPER" || true)"
  if [ -z "$CANCEL_NODE" ]; then
    fail "could not resolve the node pid (cannot prove signal delivery)"
    kill -KILL "$CANCEL_WRAPPER" 2>/dev/null || true
  elif ! kill -0 "$CANCEL_WRAPPER" 2>/dev/null; then
    fail "run finished before SIGINT — cancellation was not exercised"
  else
    log "  wrapper pid=$CANCEL_WRAPPER node pid=$CANCEL_NODE"
    DESCENDANTS="$(children_of "$CANCEL_NODE" | tr '\n' ' ')"
    kill -INT "$CANCEL_NODE" 2>/dev/null || fail "kill -INT $CANCEL_NODE failed"
    WAITED=0
    while kill -0 "$CANCEL_WRAPPER" 2>/dev/null && [ "$WAITED" -lt 16 ]; do
      sleep 0.5
      WAITED=$((WAITED + 1))
    done
    if kill -0 "$CANCEL_WRAPPER" 2>/dev/null; then
      kill -KILL "$CANCEL_NODE" 2>/dev/null || true
      kill -KILL "$CANCEL_WRAPPER" 2>/dev/null || true
      fail "run ignored SIGINT for 8s (node pid $CANCEL_NODE)"
    else
      wait "$CANCEL_WRAPPER" 2>/dev/null
      CANCEL_CODE=$?
      if [ "$CANCEL_CODE" -eq 130 ]; then
        pass "SIGINT stopped the run in ${WAITED} half-seconds with exit 130"
      else
        fail "SIGINT exit code $CANCEL_CODE (expected 130)"
      fi
      SURVIVORS=""
      for pid in $DESCENDANTS; do
        # A reaped-but-not-yet-collected zombie is not a survivor.
        STATE="$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || echo "")"
        if [ "$STATE" != "Z" ] && kill -0 "$pid" 2>/dev/null; then
          SURVIVORS="$SURVIVORS $pid"
        fi
      done
      if [ -z "$SURVIVORS" ]; then
        pass "no surviving child processes from the cancelled run"
      else
        fail "surviving child pids:$SURVIVORS"
      fi
      AFTER_CANCEL="$(sha256sum notes.md unrelated.json | sha256sum | cut -d' ' -f1)"
      if [ "$BEFORE_CANCEL" = "$AFTER_CANCEL" ]; then
        pass "cancellation left files byte-identical"
      else
        fail "cancellation changed files"
      fi
      # Recovery: cancelling must not wedge the CLI. The very next request
      # has to run normally, answer correctly, and still leave the
      # workspace untouched.
      litt ask "what is 25 multiplied by 16" --yes > "$TMPWS/recovery.out" 2>&1
      RECOVERY_CODE=$?
      RECOVERY_OUT="$(cat "$TMPWS/recovery.out" 2>/dev/null || true)"
      if [ "$RECOVERY_CODE" -eq 0 ] && printf '%s\n' "$RECOVERY_OUT" | grep -qE '(^|[^0-9])400([^0-9]|$)'; then
        pass "next request completed after cancellation — 25 multiplied by 16 = 400"
      else
        fail "post-cancellation request failed (exit $RECOVERY_CODE) — $(printf '%s\n' "$RECOVERY_OUT" | tail -2 | tr '\n' ' ')"
      fi
    fi
  fi
  group_end

  # ─── 11. Persistent history ─────────────────────────────────────
  group_start 11 "persistent history"
  litt ask --session termux-qualify "create hist.txt containing history-marker" --yes >/dev/null 2>&1 || true
  SESSIONS_OUT="$(litt ask --sessions 2>&1 || true)"
  if printf '%s\n' "$SESSIONS_OUT" | grep -q "termux-qualify"; then
    pass "session 'termux-qualify' persisted and is listed"
  else
    fail "session did not persist — $(printf '%s\n' "$SESSIONS_OUT" | head -3 | tr '\n' ' ')"
  fi
  group_end

  # ─── 12. Cockpit rendering at 40 columns ────────────────────────
  group_start 12 "cockpit rendering (40 columns)"
  if command -v script >/dev/null 2>&1; then
    COCKPIT_RUN="$TMPWS/cockpit-run.sh"
    COCKPIT_SIZE="$TMPWS/cockpit-size.txt"
    COCKPIT_CHILD="$TMPWS/cockpit-child.pid"
    COCKPIT_LOG="${EVIDENCE}.cockpit"
    cat > "$COCKPIT_RUN" <<COCKPIT_EOF
#!${PREFIX:-/data/data/com.termux/files/usr}/bin/bash
stty cols 40 rows 24 2>/dev/null || true
stty size > "$COCKPIT_SIZE" 2>&1 || true
echo \$\$ > "$COCKPIT_CHILD"
exec "$LITT_BIN"
COCKPIT_EOF
    chmod +x "$COCKPIT_RUN"
    : > "$COCKPIT_LOG"
    COLUMNS=40 LINES=24 script -q -c "$COCKPIT_RUN" /dev/null > "$COCKPIT_LOG" 2>&1 &
    COCKPIT_PID=$!
    READY=0
    for _ in $(seq 1 60); do
      if grep -q "Ask LiTT" "$COCKPIT_LOG" 2>/dev/null; then READY=1; break; fi
      if ! kill -0 "$COCKPIT_PID" 2>/dev/null; then break; fi
      sleep 0.5
    done
    CHILD_PID="$(cat "$COCKPIT_CHILD" 2>/dev/null || true)"
    [ -n "$CHILD_PID" ] && kill -TERM "$CHILD_PID" 2>/dev/null || true
    kill -TERM "$COCKPIT_PID" 2>/dev/null || true
    sleep 1
    [ -n "$CHILD_PID" ] && kill -KILL "$CHILD_PID" 2>/dev/null || true
    kill -KILL "$COCKPIT_PID" 2>/dev/null || true
    wait "$COCKPIT_PID" 2>/dev/null
    SIZE_LINE="$(cat "$COCKPIT_SIZE" 2>/dev/null | tr -d '\r')"
    log "  pty size: ${SIZE_LINE:-unreported}"
    if [ "$SIZE_LINE" = "24 40" ]; then
      pass "PTY was actually 40 columns"
    else
      fail "PTY was not 40 columns (${SIZE_LINE:-unreported}) — harness sizing, not renderer"
    fi
    if [ "$READY" -eq 1 ]; then
      pass "cockpit rendered its composer at 40 columns"
    elif grep -qi "error\|cannot find module" "$COCKPIT_LOG"; then
      fail "cockpit crashed at 40 columns (see $COCKPIT_LOG)"
    else
      fail "cockpit did not render a composer within 30s (see $COCKPIT_LOG)"
    fi
  else
    skip "script(1) unavailable — cannot measure the 40-column cockpit"
  fi
  group_end

  # ─── 13. Interactive input + keyboard-sized resize ─────────────
  # Keystrokes are fed through the SAME PTY the cockpit renders in, then the
  # PTY is resized the way the soft keyboard resizes it (rows lost). This
  # proves the input PATH and reflow — it does not prove the Android
  # keyboard UI (group 14).
  group_start 13 "interactive input and resize"
  if command -v script >/dev/null 2>&1 && command -v mkfifo >/dev/null 2>&1; then
    INTERACT_RUN="$TMPWS/interactive-run.sh"
    INTERACT_LOG="${EVIDENCE}.interactive"
    INTERACT_CHILD="$TMPWS/interactive-child.pid"
    INTERACT_SIZE="$TMPWS/interactive-size.txt"
    INTERACT_FIFO="$TMPWS/interactive.fifo"
    cat > "$INTERACT_RUN" <<INTERACT_EOF
#!${PREFIX:-/data/data/com.termux/files/usr}/bin/bash
stty cols 40 rows 24 2>/dev/null || true
stty size > "$INTERACT_SIZE" 2>&1 || true
# Foreground exec: a background job in a non-interactive shell gets stdin
# from /dev/null, so the cockpit would (correctly) refuse it as a non-TTY.
# The resizer stays in a subshell and addresses the PTY explicitly.
APP=\$\$
echo \$APP > "$INTERACT_CHILD"
(
  sleep 8
  stty cols 32 rows 16 < /dev/tty 2>/dev/null || true
  printf 'RESIZED 16 32\n' >> "$INTERACT_SIZE"
  sleep 45
  kill -TERM \$APP 2>/dev/null || true
) &
exec "$LITT_BIN"
INTERACT_EOF
    chmod +x "$INTERACT_RUN"
    : > "$INTERACT_LOG"
    rm -f "$INTERACT_FIFO"
    if mkfifo "$INTERACT_FIFO" 2>/dev/null; then
      script -q -c "$INTERACT_RUN" /dev/null < "$INTERACT_FIFO" > "$INTERACT_LOG" 2>&1 &
      INTERACT_PID=$!
      exec 9>"$INTERACT_FIFO"
      # If the PTY exits early, writing to fd 9 raises SIGPIPE and would kill
      # the whole qualifier before the summary. Ignore it for this group so a
      # failure is reported as FAIL, never as an unexplained exit 141.
      trap '' PIPE
      READY=0
      for _ in $(seq 1 60); do
        if grep -q "Ask LiTT" "$INTERACT_LOG" 2>/dev/null; then READY=1; break; fi
        if ! kill -0 "$INTERACT_PID" 2>/dev/null; then break; fi
        sleep 0.5
      done
      SIZE_LINE="$(head -1 "$INTERACT_SIZE" 2>/dev/null | tr -d '\r')"
      log "  interactive pty size: ${SIZE_LINE:-unreported}"
      if [ "$SIZE_LINE" = "24 40" ]; then
        pass "interactive PTY started at 40 columns"
      else
        fail "interactive PTY was not 40 columns (${SIZE_LINE:-unreported})"
      fi
      if [ "$READY" -eq 1 ]; then
        pass "cockpit reached the composer before input"
      else
        fail "cockpit never reached the composer (see $INTERACT_LOG)"
      fi

      printf 'audit-marker' >&9 2>/dev/null || true
      TYPED=0
      for _ in $(seq 1 20); do
        # Match across soft-wrap: a 32-column composer breaks long drafts
        # with a newline plus an indent, so a literal grep after the resize
        # would miss text that is genuinely rendered.
        if tr -d '[:space:]' < "$INTERACT_LOG" 2>/dev/null | grep -q "audit-marker"; then TYPED=1; break; fi
        sleep 0.5
      done
      if [ "$TYPED" -eq 1 ]; then
        pass "keys written to the PTY reached the composer (audit-marker rendered)"
      else
        fail "typed keys never reached the composer (see $INTERACT_LOG)"
      fi

      RESIZED=0
      for _ in $(seq 1 40); do
        if grep -q 'RESIZED 16 32' "$INTERACT_SIZE" 2>/dev/null; then RESIZED=1; break; fi
        sleep 0.5
      done
      if [ "$RESIZED" -eq 1 ]; then
        pass "PTY resized to 32x16 mid-run (keyboard-style row loss)"
      else
        fail "PTY resize never happened — resize handling not exercised"
      fi

      # Typing AFTER the shrink is the actual regression: the composer must
      # still be on screen, focused and reachable, not pushed off the frame.
      printf 'post-shrink-marker' >&9 2>/dev/null || true
      TYPED2=0
      for _ in $(seq 1 20); do
        if tr -d '[:space:]' < "$INTERACT_LOG" 2>/dev/null | grep -q "post-shrink-marker"; then TYPED2=1; break; fi
        sleep 0.5
      done
      if [ "$TYPED2" -eq 1 ]; then
        pass "composer still accepted input after the resize"
      else
        fail "composer stopped accepting input after the resize (see $INTERACT_LOG)"
      fi

      if grep -qiE 'cannot find module|uncaught exception|TypeError:' "$INTERACT_LOG" 2>/dev/null; then
        fail "cockpit errored during input/resize (see $INTERACT_LOG)"
      else
        pass "no crash recorded during input/resize"
      fi

      CHILD_PID="$(cat "$INTERACT_CHILD" 2>/dev/null || true)"
      [ -n "$CHILD_PID" ] && kill -TERM "$CHILD_PID" 2>/dev/null || true
      exec 9>&-
      sleep 1
      [ -n "$CHILD_PID" ] && kill -KILL "$CHILD_PID" 2>/dev/null || true
      kill -TERM "$INTERACT_PID" 2>/dev/null || true
      sleep 0.5
      kill -KILL "$INTERACT_PID" 2>/dev/null || true
      wait "$INTERACT_PID" 2>/dev/null || true

      # ── Session history: navigate, select, restore, continue ──────
      # The physical defect was arrow-key navigation and Enter restoring a
      # conversation other than the highlighted one. Both are exercised
      # here with REAL bytes through the same PTY: Ctrl+R opens /resume,
      # Down Down selects the third row, Enter restores it. Three seeded
      # records with distinct markers make "which conversation loaded"
      # checkable from the rendered transcript, and typing afterwards proves
      # the composer kept focus. LITT_SESSIONS_FILE keeps the probe off the
      # operator's real history.
      SESS="$TMPWS/sessions.json"
      cat > "$SESS" <<SESS_EOF
[
  {"id":"s_probe_alpha","createdAt":1700000003000,"updatedAt":1700000003000,"project":"probe","cwd":"$TMPWS","branch":"main","mode":"act","routingMode":"auto","selectedModel":null,"summary":"probe conversation alpha","messages":[{"role":"user","content":"alpha question","status":"complete","ts":1700000003000},{"role":"assistant","content":"RESUME-ALPHA","status":"complete","ts":1700000003001}]},
  {"id":"s_probe_beta","createdAt":1700000002000,"updatedAt":1700000002000,"project":"probe","cwd":"$TMPWS","branch":"main","mode":"act","routingMode":"auto","selectedModel":null,"summary":"probe conversation beta","messages":[{"role":"user","content":"beta question","status":"complete","ts":1700000002000},{"role":"assistant","content":"RESUME-BETA","status":"complete","ts":1700000002001}]},
  {"id":"s_probe_gamma","createdAt":1700000001000,"updatedAt":1700000001000,"project":"probe","cwd":"$TMPWS","branch":"main","mode":"act","routingMode":"auto","selectedModel":null,"summary":"probe conversation gamma","messages":[{"role":"user","content":"gamma question","status":"complete","ts":1700000001000},{"role":"assistant","content":"RESUME-GAMMA","status":"complete","ts":1700000001001}]}
]
SESS_EOF
      RESUME_RUN="$TMPWS/resume-run.sh"
      RESUME_LOG="${EVIDENCE}.resume"
      RESUME_FIFO="$TMPWS/resume.fifo"
      cat > "$RESUME_RUN" <<RESUME_EOF
#!${PREFIX:-/data/data/com.termux/files/usr}/bin/bash
stty cols 40 rows 24 2>/dev/null || true
exec "$LITT_BIN"
RESUME_EOF
      chmod +x "$RESUME_RUN"
      : > "$RESUME_LOG"
      rm -f "$RESUME_FIFO"
      if mkfifo "$RESUME_FIFO" 2>/dev/null; then
        LITT_SESSIONS_FILE="$SESS" script -q -c "$RESUME_RUN" /dev/null < "$RESUME_FIFO" > "$RESUME_LOG" 2>&1 &
        RESUME_PID=$!
        exec 8>"$RESUME_FIFO"
        RREADY=0
        for _ in $(seq 1 60); do
          if grep -q "Ask LiTT" "$RESUME_LOG" 2>/dev/null; then RREADY=1; break; fi
          if ! kill -0 "$RESUME_PID" 2>/dev/null; then break; fi
          sleep 0.5
        done
        printf '\022' >&8 2>/dev/null || true   # Ctrl+R → /resume
        ROPEN=0
        for _ in $(seq 1 20); do
          if grep -q "RECENT" "$RESUME_LOG" 2>/dev/null; then ROPEN=1; break; fi
          sleep 0.5
        done
        if [ "$ROPEN" -eq 1 ]; then
          pass "Ctrl+R opened the resume list on the device PTY"
        else
          fail "resume list never opened (see $RESUME_LOG)"
        fi
        # Down, Down, Enter in ONE write — the SSH/Termux coalescing that
        # used to make Enter restore the first row instead of the third.
        printf '\033[B\033[B\r' >&8 2>/dev/null || true
        RESTORED=0
        for _ in $(seq 1 30); do
          if grep -q "RESUME-GAMMA" "$RESUME_LOG" 2>/dev/null; then RESTORED=1; break; fi
          sleep 0.5
        done
        if [ "$RESTORED" -eq 1 ]; then
          pass "Down Down Enter restored the THIRD (highlighted) conversation"
        elif grep -q "RESUME-ALPHA" "$RESUME_LOG" 2>/dev/null; then
          fail "Enter restored the FIRST row instead of the highlighted one"
        else
          fail "no conversation was restored after Down Down Enter (see $RESUME_LOG)"
        fi
        if grep -q "RESUME-ALPHA" "$RESUME_LOG" 2>/dev/null; then
          fail "restored transcript also contains a different conversation"
        else
          pass "restored transcript contains only the selected conversation"
        fi
        printf 'resume-focus-marker' >&8 2>/dev/null || true
        RFOCUS=0
        for _ in $(seq 1 20); do
          if tr -d '[:space:]' < "$RESUME_LOG" 2>/dev/null | grep -q "resume-focus-marker"; then RFOCUS=1; break; fi
          sleep 0.5
        done
        if [ "$RFOCUS" -eq 1 ]; then
          pass "composer accepted input immediately after the restore"
        else
          fail "composer did not take focus after the restore (see $RESUME_LOG)"
        fi
        exec 8>&-
        sleep 1
        kill -TERM "$RESUME_PID" 2>/dev/null || true
        sleep 0.5
        kill -KILL "$RESUME_PID" 2>/dev/null || true
        wait "$RESUME_PID" 2>/dev/null || true
        # Restart persistence: the record must still be on disk, still one
        # record, with its restored conversation intact.
        if node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const g=a.find(s=>s.id==="s_probe_gamma");process.exit(a.length===3&&g&&g.messages.some(m=>m.content.includes("RESUME-GAMMA"))?0:1)' "$SESS" 2>/dev/null; then
          pass "seeded/restored history survived the restart unchanged"
        else
          fail "session file changed shape across the restore/restart"
        fi
      else
        fail "mkfifo failed — cannot drive the resume PTY"
      fi
    else
      fail "mkfifo failed — cannot drive the interactive PTY"
    fi
  else
    fail "script(1)/mkfifo unavailable — interactive input cannot be exercised"
  fi
  trap - PIPE
  group_end

  cd "$HOME" || true
  rm -rf "$TMPWS"
fi

# ─── 14. Keyboard + touch — manual device evidence REQUIRED ───────
# No renderer test can prove the Android keyboard reopened. A human must
# record the cycles on the device; this group only verifies the record.
group_start 14 "keyboard and touch (manual device evidence)"
MANUAL="${LITT_MANUAL_EVIDENCE:-$HOME/litt-android-manual-evidence.md}"
if [ ! -f "$MANUAL" ]; then
  skip "no manual evidence at $MANUAL — keyboard hide/show, focus after cancel/response, selection, paste and orientations are UNPROVEN"
else
  log "  manual evidence: $MANUAL"
  DEVICE_LINE="$(grep -i '^Device:' "$MANUAL" | head -1)"
  if [ -n "$DEVICE_LINE" ]; then
    pass "device recorded — $DEVICE_LINE"
  else
    fail "manual evidence has no 'Device:' line (which phone/Termux build?)"
  fi
  for entry in \
    "Keyboard hide/show cycles: PASS" \
    "Focus after cancellation: PASS" \
    "Cancellation recovery: PASS" \
    "Focus after completed response: PASS" \
    "Touch selection: PASS" \
    "Paste: PASS" \
    "Portrait: PASS" \
    "Landscape: PASS"; do
    if grep -Fqi "$entry" "$MANUAL"; then
      pass "manual: $entry"
    else
      fail "manual evidence missing or not PASS: $entry"
    fi
  done
  if grep -qE ': (FAIL|TODO|SKIP)' "$MANUAL"; then
    fail "manual evidence still contains FAIL/TODO/SKIP entries"
  else
    pass "manual evidence contains no FAIL/TODO/SKIP entries"
  fi
fi
group_end

# ─── Summary ──────────────────────────────────────────────────────
log ""
log "=== SUMMARY ($GROUPS_TOTAL groups) ==="
log "groups:     $GROUP_PASSED/$GROUPS_TOTAL passed, $GROUP_FAILED not passed"
log "assertions: $TOTAL_PASS passed, $TOTAL_FAIL failed, $TOTAL_SKIP skipped"
log "Evidence file: $EVIDENCE"
if [ "$GROUP_PASSED" -eq "$GROUPS_TOTAL" ] && [ "$TOTAL_FAIL" -eq 0 ] && [ "$TOTAL_SKIP" -eq 0 ]; then
  log "QUALIFIED on this device: 14/14 groups, 0 failed, 0 skipped."
  exit 0
fi
log "NOT QUALIFIED — all $GROUPS_TOTAL groups must pass with 0 FAIL and 0 SKIP."
exit 1
