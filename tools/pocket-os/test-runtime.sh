#!/data/data/com.termux/files/usr/bin/bash
# test-runtime.sh — regression tests for POCKETOS runtime/model-pin
# resolution shared by litt-pc-ai and pocket-ai.
#
#   tools/pocket-os/test-runtime.sh
#
# Two layers:
#   1. Unit: pocket-runtime.sh resolution order + pin defaults/overrides.
#   2. Integration: `pocket-ai status`/`doctor` against a stub `ssh` on
#      PATH — verifies they report/validate the ACTIVE runtime (from
#      runtime-root / POCKET_ROOT) and the REAL model pins, and that an
#      unverifiable runtime fails explicitly.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL - $1"; }
check() { # $1 desc, $2 expected-substring, $3 actual
  case "$3" in *"$2"*) ok "$1" ;; *) bad "$1 (want '*$2*' got '$3')" ;; esac
}

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
STUBBIN="$TMP/bin"; FAKEHOME="$TMP/home"; CONF="$FAKEHOME/.config/pocket"
mkdir -p "$STUBBIN" "$CONF"

# ---------- stub ssh ----------
# pc_ssh() calls `ssh -T -i <key> -p <port> ... <host> <remote-cmd...>`.
# The stub inspects the joined args and answers by marker. The remote
# side is canned — this tests OUR resolution/reporting, not the PC.
cat > "$STUBBIN/ssh" <<'STUB'
#!/data/data/com.termux/files/usr/bin/bash
args="$*"
case "$args" in
  *build-meta.json*)
    if [ "${STUB_META:-ok}" = "missing" ]; then echo MISSING; exit 0; fi
    case "$args" in
      *pocket-rc-candidate*) echo "6e23ee33|defect001-6e23ee33|6e23ee33" ;;
      *pocket-runtime*)      echo "196a4172|feat/pocket-pc-integration|196a4172" ;;
      *)                     echo "dd39bf58|release/pocket-phase3-rc|dd39bf58" ;;
    esac ;;
  *api/version*) echo "0.40.13" ;;
  *"ollama ps"*)  printf 'NAME    ID    SIZE    PROCESSOR    CONTEXT    RUNNER    UNTIL \n' ;;
  *"ollama list"*)
    printf '%s\n' "litt-builder:8k" "litt-hermes-fast:4k" "litt-coder:16k" "litt-hermes-fast:8k" \
      "litt-fast:2k" "litt-hermes:16k" "litt-tools:4k" | \
      grep -v "^${STUB_OLLAMA_MISSING:-^$}" ;;
  *pocket-sessions*) echo yes ;;
  *"echo ok"*)    echo ok ;;
  *)              echo ok ;;
esac
exit 0
STUB
chmod +x "$STUBBIN/ssh"

# ---------- 1. unit: pocket-runtime.sh ----------
. "$HERE/pocket-runtime.sh"

unset POCKET_ROOT POCKET_RUNTIME_ROOT_FILE
export POCKET_RUNTIME_ROOT_FILE="$CONF/runtime-root"

[ "$(pocket_runtime_root)" = 'C:\LiTT\pocket-rc' ] \
  && ok "default runtime is pocket-rc" || bad "default runtime (got $(pocket_runtime_root))"

printf 'C:\\LiTT\\pocket-rc-candidate\n' > "$CONF/runtime-root"
[ "$(pocket_runtime_root)" = 'C:\LiTT\pocket-rc-candidate' ] \
  && ok "runtime-root file wins over default" || bad "runtime-root file (got $(pocket_runtime_root))"

[ "$(POCKET_ROOT='C:\LiTT\pocket-runtime' pocket_runtime_root)" = 'C:\LiTT\pocket-runtime' ] \
  && ok "POCKET_ROOT env beats runtime-root file" || bad "POCKET_ROOT env precedence"

: > "$CONF/runtime-root"
[ "$(pocket_runtime_root)" = 'C:\LiTT\pocket-rc' ] \
  && ok "empty runtime-root falls back to default" || bad "empty runtime-root (got $(pocket_runtime_root))"
rm -f "$CONF/runtime-root"

[ "$(pocket_chat_model)" = 'litt-builder:8k' ] \
  && [ "$(pocket_quick_model)" = 'litt-hermes-fast:4k' ] \
  && [ "$(pocket_code_model)" = 'litt-coder:16k' ] \
  && [ "$(pocket_build_model)" = 'litt-builder:8k' ] \
  && [ "$(pocket_agent_model)" = 'litt-hermes:16k' ] \
  && [ "$(pocket_agent_fallback_model)" = 'litt-hermes:16k' ] \
  && ok "model pin defaults" || bad "model pin defaults"

[ "$(POCKET_AGENT_MODEL=x:1 pocket_agent_model)" = 'x:1' ] \
  && [ "$(POCKET_AGENT_FALLBACK_MODEL=none pocket_agent_fallback_model)" = 'none' ] \
  && ok "model pin env overrides" || bad "model pin env overrides"

# ---------- 2. integration: pocket-ai status/doctor via stub ssh ----------
run_pocket() { # $1.. args; env already set by caller
  env -i HOME="$FAKEHOME" PATH="$STUBBIN:/data/data/com.termux/files/usr/bin:/usr/bin:/bin" \
    POCKET_RUNTIME_ROOT_FILE="$CONF/runtime-root" \
    STUB_META="${STUB_META:-ok}" STUB_OLLAMA_MISSING="${STUB_OLLAMA_MISSING:-^$}" \
    ${POCKET_ROOT:+POCKET_ROOT=$POCKET_ROOT} \
    bash "$HERE/pocket-ai" "$@" 2>&1
}

printf 'C:\\LiTT\\pocket-rc-candidate\n' > "$CONF/runtime-root"

out="$(run_pocket doctor)"; rc=$?
check "doctor: reports candidate runtime"   'pocket-rc-candidate @6e23ee33' "$out"
check "doctor: reports candidate branch"    'on defect001-6e23ee33'          "$out"
check "doctor: checks chat/build litt-builder:8k" 'model litt-builder:8k'  "$out"
check "doctor: checks quick hermes-fast:4k"   'model litt-hermes-fast:4k' "$out"
check "doctor: checks agent primary 16k"      'model litt-hermes:16k'      "$out"
check "doctor: checks code litt-coder:16k"    'model litt-coder:16k'       "$out"
case "$out" in *litt-tools:4k*) bad "doctor still checks stale litt-tools:4k pin" ;; *) ok "doctor dropped stale litt-tools pin" ;; esac
[ $rc -eq 0 ] && ok "doctor exits 0 when all verified" || bad "doctor rc=$rc: $out"

out="$(run_pocket status)"; rc=$?
check "status: runtime line = candidate"    'C:\LiTT\pocket-rc-candidate'   "$out"
check "status: build sha+branch"            '6e23ee33'                      "$out"
check "status: pins show real agent model"  'agent=litt-hermes:16k'        "$out"
check "status: pins show fallback"          'fallback=litt-hermes:16k'      "$out"
[ $rc -eq 0 ] && ok "status exits 0 when runtime verified" || bad "status rc=$rc: $out"

# POCKET_ROOT env override -> doctor must validate THAT tree, not runtime-root
out="$(POCKET_ROOT='C:\LiTT\pocket-runtime' run_pocket doctor)"; rc=$?
check "doctor: POCKET_ROOT override honored" 'pocket-runtime @196a4172'     "$out"
[ $rc -eq 0 ] && ok "doctor rc=0 under POCKET_ROOT override" || bad "doctor override rc=$rc"

# runtime-root removed -> default pocket-rc
rm -f "$CONF/runtime-root"
out="$(run_pocket doctor)"; rc=$?
check "doctor: default runtime pocket-rc"    'pocket-rc @dd39bf58'           "$out"
[ $rc -eq 0 ] && ok "doctor rc=0 on default runtime" || bad "doctor default rc=$rc"

# unverifiable runtime -> explicit failure (doctor nonzero, status nonzero)
printf 'C:\\LiTT\\pocket-rc-candidate\n' > "$CONF/runtime-root"
out="$(STUB_META=missing run_pocket doctor)"; rc=$?
check "doctor: FAILs on missing build-meta"  'FAIL  active runtime'          "$out"
[ $rc -ne 0 ] && ok "doctor exits nonzero on unverifiable runtime" || bad "doctor missing-meta rc=$rc"

out="$(STUB_META=missing run_pocket status)"; rc=$?
check "status: reports UNVERIFIED"           'UNVERIFIED'                    "$out"
[ $rc -ne 0 ] && ok "status exits nonzero on unverifiable runtime" || bad "status missing-meta rc=$rc"

# missing fallback model on PC -> doctor must flag it
out="$(STUB_OLLAMA_MISSING='litt-hermes:16k' run_pocket doctor)"; rc=$?
check "doctor: flags missing fallback model" 'FAIL  model litt-hermes:16k'   "$out"
[ $rc -ne 0 ] && ok "doctor exits nonzero on missing model" || bad "doctor missing-model rc=$rc"

echo "----------------------------------------"
echo "test-runtime: $PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
