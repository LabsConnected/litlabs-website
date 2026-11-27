# pocket-runtime.sh — shared POCKETOS PC runtime + model-pin resolution.
#
# Sourced by litt-pc-ai and pocket-ai (installed to ~/bin by install.sh).
# Not meant to be executed directly.
#
# Runtime resolution order (first non-empty wins):
#   1. $POCKET_ROOT env override (testing/rollback)
#   2. $POCKET_RUNTIME_ROOT_FILE (default ~/.config/pocket/runtime-root)
#      — the active-runtime switch
#   3. C:\LiTT\pocket-rc stable default
#
# Model pins mirror litt-pc-ai's per-mode pins; every pin is overridable
# via the corresponding POCKET_*_MODEL env var. Keep doctor/status and
# the bridge on THESE functions so they can never disagree about which
# runtime or models are active.

pocket_runtime_root_file() {
    printf '%s' "${POCKET_RUNTIME_ROOT_FILE:-$HOME/.config/pocket/runtime-root}"
}

pocket_runtime_root() {
    local rt="${POCKET_ROOT:-}"
    if [ -z "$rt" ]; then
        rt="$(cat "$(pocket_runtime_root_file)" 2>/dev/null || true)"
    fi
    # Command substitution already strips trailing newlines; also drop
    # any stray CR so a CRLF-edited file cannot corrupt the path.
    rt="${rt//$'\r'/}"
    printf '%s' "${rt:-C:\\LiTT\\pocket-rc}"
}

pocket_chat_model()   { printf '%s' "${POCKET_CHAT_MODEL:-litt-hermes-fast:4k}"; }
pocket_code_model()   { printf '%s' "${POCKET_CODE_MODEL:-litt-coder:16k}"; }
pocket_agent_model()  { printf '%s' "${POCKET_AGENT_MODEL:-litt-hermes-fast:8k}"; }
pocket_quick_model()  { printf '%s' "${POCKET_QUICK_MODEL:-litt-fast:2k}"; }
# Agent fallback retry model. Unset -> litt-hermes:16k; set-but-empty or
# "none" disables the retry (matches pocket-ai's historical semantics).
pocket_agent_fallback_model() {
    printf '%s' "${POCKET_AGENT_FALLBACK_MODEL-litt-hermes:16k}"
}
