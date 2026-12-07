#!/data/data/com.termux/files/usr/bin/bash
# Cancellation qualification — run ON THE PHONE in Termux.
#
#   bash scripts/termux/qualify-cancel.sh [prompt]
#
# Why this exists: the 2026-12-07 candidate test sent SIGINT to a background
# job and observed the run survive for 10 s. That result cannot distinguish
# "the CLI ignores SIGINT" from "the signal never reached the node process"
# — a launcher wrapper, a subshell, or `nohup` all swallow signals aimed at
# $!. This harness finds the ACTUAL node process, sends the interrupt there,
# and measures the three things that matter:
#
#   1. exit within the bounded window (CLI hard stop is 3 s; allow 6 s)
#   2. no surviving descendant of the run (process cleanup)
#   3. the workspace file is byte-identical afterwards (no partial write)
#
# It never upgrades the timeout to hide a hang: if the run is still alive at
# 8 s it is SIGKILLed, reported FAIL, and the pid chain is printed so the
# harness (not the CLI) can be corrected.

set -u

PROMPT="${1:-Write a long detailed explanation of the history of computing.}"
WINDOW_SECONDS=6
KILL_AFTER_SECONDS=8
TIMEOUT_MS=180000

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/litt-cancel.XXXXXX")"
# A minimal project so ask's project resolution succeeds non-interactively.
printf '{"name":"litt-cancel-fixture","private":true}\n' > "$WORKDIR/package.json"
FIXTURE="$WORKDIR/unchanged.txt"
printf 'cancellation must not modify this file\n' > "$FIXTURE"
BEFORE_HASH="$(sha256sum "$FIXTURE" | awk '{print $1}')"

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; }
info() { echo "  -> $*"; }

failures=0

# Children of a pid: pgrep when present, /proc otherwise (Termux does not
# always install procps).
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

# Descend from a pid to the first process whose cmdline is node.
node_pid_for() {
  local pid="$1" child
  if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'node'; then
    printf '%s' "$pid"
    return 0
  fi
  for child in $(children_of "$pid"); do
    local found
    found="$(node_pid_for "$child")"
    if [ -n "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
  done
  return 1
}

echo "=== LiTT cancellation qualification — $(date -u +%FT%TZ) ==="
info "workspace: $WORKDIR"
info "fixture:   $FIXTURE (sha256 ${BEFORE_HASH:0:12}…)"
info "prompt:    $PROMPT"

cd "$WORKDIR" || { fail "cannot enter workspace"; exit 1; }

# stdin is a pipe (headless ask, like the failing run); stdout/stderr are
# captured so the CLI's own cancellation message can be checked.
LITT_ASK_TIMEOUT_MS="$TIMEOUT_MS" litt ask "$PROMPT" > run.out 2> run.err &
wrapper_pid=$!

# Wait until the run has actually started inference. A fixed sleep is the
# other half of the original bug: on a cold phone the CLI can still be
# resolving the project when the signal arrives, and "it ignored SIGINT"
# is really "it was not running yet".
started=0
for _ in $(seq 1 100); do
  if grep -qiE 'streaming|thinking|model|agent|○|›' run.out run.err 2>/dev/null; then
    started=1
    break
  fi
  if ! kill -0 "$wrapper_pid" 2>/dev/null; then
    break
  fi
  sleep 0.2
done
if [ "$started" -eq 0 ]; then
  info "no inference-start marker observed; continuing once the process is alive"
fi

node_pid="$(node_pid_for "$wrapper_pid" || true)"
if [ -z "$node_pid" ]; then
  fail "could not resolve the node process under pid $wrapper_pid"
  info "process tree:"
  ps -o pid,ppid,args -p "$wrapper_pid" 2>/dev/null || true
  kill -KILL "$wrapper_pid" 2>/dev/null || true
  exit 1
fi
info "wrapper pid=$wrapper_pid node pid=$node_pid"
info "node cmdline: $(tr '\0' ' ' < "/proc/$node_pid/cmdline" | cut -c1-120)"

# Snapshot descendants so cleanup can be checked even if the tree changes.
descendants_before="$(children_of "$node_pid" | tr '\n' ' ')"
info "descendants at interrupt: ${descendants_before:-none}"

interrupt_at="$(date +%s)"
kill -INT "$node_pid" 2>/dev/null || {
  fail "kill -INT $node_pid failed (signal delivery)"
  failures=$((failures + 1))
}

exited=0
elapsed=0
while [ "$elapsed" -lt "$KILL_AFTER_SECONDS" ]; do
  if ! kill -0 "$node_pid" 2>/dev/null; then
    exited=1
    break
  fi
  sleep 0.2
  elapsed=$(( $(date +%s) - interrupt_at ))
done

wait "$wrapper_pid" 2>/dev/null
run_exit=$?

if [ "$exited" -eq 1 ]; then
  if [ "$elapsed" -le "$WINDOW_SECONDS" ]; then
    pass "process exited ${elapsed}s after SIGINT (window ${WINDOW_SECONDS}s)"
  else
    fail "process exited after ${elapsed}s — outside the ${WINDOW_SECONDS}s window"
    failures=$((failures + 1))
  fi
else
  fail "process still alive ${KILL_AFTER_SECONDS}s after SIGINT; forcing kill"
  kill -KILL "$node_pid" 2>/dev/null || true
  failures=$((failures + 1))
fi

if [ "$run_exit" -eq 130 ]; then
  pass "exit code 130 (cancelled)"
else
  fail "exit code $run_exit (expected 130)"
  failures=$((failures + 1))
fi

if grep -qiE 'cancelled|canceled|force exit' run.out run.err 2>/dev/null; then
  pass "CLI reported cancellation"
else
  info "no cancellation message observed — check run.err"
fi

survivors=""
for pid in $descendants_before; do
  if kill -0 "$pid" 2>/dev/null; then
    survivors="$survivors $pid"
  fi
done
if [ -z "$survivors" ]; then
  pass "no surviving descendants from the cancelled run"
else
  fail "surviving descendant pids:$survivors"
  failures=$((failures + 1))
fi

AFTER_HASH="$(sha256sum "$FIXTURE" | awk '{print $1}')"
if [ "$AFTER_HASH" = "$BEFORE_HASH" ]; then
  pass "fixture unchanged (${AFTER_HASH:0:12}…)"
else
  fail "fixture modified during cancellation"
  failures=$((failures + 1))
fi

echo "--- run.err (tail) ---"
tail -5 run.err 2>/dev/null || true

rm -rf "$WORKDIR"
echo
if [ "$failures" -eq 0 ]; then
  echo "RESULT: PASS — cancellation is responsive, clean and non-destructive"
  exit 0
fi
echo "RESULT: FAIL — $failures check(s) failed"
exit 1
