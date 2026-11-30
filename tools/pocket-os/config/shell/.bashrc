# LiTT canonical Termux environment — load before helpers/banner
source "$HOME/.config/litt/termux-env.sh"

# LiTT Ollama routing config (OLLAMA_LAN_URL / OLLAMA_TAILSCALE_URL) —
# sourced unconditionally (not just inside litt-local/litt-status) so a
# plain `litt` invocation also gets local -> LAN -> Tailscale failover
# without needing to export anything by hand each session. Deliberately
# NOT sourcing the full termux.env here — that file also sets
# LITT_LOCAL_MODE=1 (hard-locks to local-only, blocking /remote), which
# must stay scoped to the litt-local/litt-status dev workflow, not apply
# to every shell.
[ -f "$HOME/.config/litt/ollama-routes.env" ] && source "$HOME/.config/litt/ollama-routes.env"
[ -f "$HOME/.config/litt/ollama-mode.env" ] && source "$HOME/.config/litt/ollama-mode.env"

# LiTT Termux — permanent startup
if [[ $- == *i* ]]; then
  if [ "$PWD" = "$HOME" ] && [ -d "$HOME/litt-canonical" ]; then
    cd "$HOME/litt-canonical"
  fi
  unset PROMPT_DIRTRIM
  # starship removed for speed — the cached LiTT prompt is installed by
  # .litt-functions (sourced at the bottom of this file).
fi

alias littplain='TERM=dumb LITT_PLAIN=1 litt'
alias littask='TERM=dumb LITT_PLAIN=1 litt ask'
alias ll='eza -la --icons=auto'
alias cat='bat --paging=never'

# LiTT / Termux security defaults
umask 077
export HISTCONTROL=ignoreboth:erasedups
export HISTSIZE=2000
export HISTFILESIZE=3000
export TZ=America/Detroit

# claude-code-android: native-install launcher discovery

# Give Node enough memory on this phone.
# 3072 (was 4096): a heap cap above the ~3.9G typically available on this
# 7.5G device let node grow until LMK killed it silently; a lower cap forces
# earlier GC and turns silent kills into visible OOM errors.
case " ${NODE_OPTIONS:-} " in
  *"--max-old-space-size="*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=3072" ;;
esac

# Linux compatibility environment — manual only
# Enter Ubuntu with LiTT mounted at /root/litt-canonical
litt-ubuntu() {
  proot-distro login ubuntu \
    --bind "$HOME/litt-canonical:/root/litt-canonical"
}

u() {
  proot-distro login ubuntu \
    --bind "$HOME/litt-canonical:/root/litt-canonical"
}

ur() {
  proot-distro login ubuntu -- bash -lc "$*"
}

# BEGIN OLLAMA PC BLOCK
# Ollama running on my Windows PC

ollama-pc() {
  curl -fsS "$OLLAMA_HOST_PC/api/generate" \
    -H 'Content-Type: application/json' \
    -d "$(jq -n \
      --arg model "${OLLAMA_MODEL:-litt-fast:2k}" \
      --arg prompt "$*" \
      '{model: $model, prompt: $prompt, stream: false}')" \
    | jq -r '.response'
}

ollama-pc-models() {
  curl -fsS "$OLLAMA_HOST_PC/api/tags" | jq -r '.models[].name'
}

ollama-pc-health() {
  curl -fsS "$OLLAMA_HOST_PC/api/tags" | jq .
}

ollama-pc-ask() {
  curl --max-time 180 -sN "$OLLAMA_HOST_PC/api/generate" \
    -H 'Content-Type: application/json' \
    -d "$(jq -n \
      --arg model "${OLLAMA_MODEL:-litt-fast:2k}" \
      --arg prompt "$*" \
      '{
        model:$model,
        prompt:$prompt,
        stream:true,
        keep_alive:"30m",
        options:{
          num_ctx:4096,
          num_predict:512,
          temperature:0.7
        }
      }')" |
    jq --unbuffered -j '.response // empty'

  printf '\n'
}

ollama-pc-code() {
  curl --max-time 300 -sN "$OLLAMA_HOST_PC/api/generate" \
    -H 'Content-Type: application/json' \
    -d "$(jq -n \
      --arg model "${OLLAMA_CODE_MODEL:-litt-coder:8k}" \
      --arg prompt "$*" \
      '{
        model:$model,
        prompt:$prompt,
        stream:true,
        keep_alive:"30m",
        options:{
          num_ctx:8192,
          num_predict:1024,
          temperature:0.2
        }
      }')" |
    jq --unbuffered -j '.response // empty'

  printf '\n'
}

alias ai='ollama-pc-ask'
alias aicode='ollama-pc-code'
alias aimodels='ollama-pc-models'
alias aihealth='ollama-pc-health'
# END OLLAMA PC BLOCK

# >>> LITT TERMUX WELCOME >>>
# The big welcome banner ran 4 synchronous git probes (incl. diff --quiet,
# ~1-3s each on the canonical repo) at every shell start — removed.
# A compact once-per-session banner + live branch/dirty indicator now
# come from the cached LiTT prompt in .litt-functions (zero forks at
# render). On-demand equivalents: `litt status`, `litt doctor`.
# <<< LITT TERMUX WELCOME <<<

# LiTT shared shell functions — sourced LAST so these definitions win.
export LITT_STARTUP=0 # LiTT lan startup line hidden for the Open Deck welcome screen (Larry, 2026-11-29); delete this line to bring it back
[ -f "$HOME/.litt-functions" ] && . "$HOME/.litt-functions"
export PATH="$HOME/bin:$PATH"

# >>> LITT COCKPIT AUTOSTART >>>
# Open Termux directly into the LiTT Ink cockpit. Guarded and reversible:
#   * interactive login TTYs only — scripts, pipes, and non-TTY shells unaffected
#   * escape: `export LITT_NO_AUTOSTART=1` before opening a shell, or
#     `touch ~/.litt-no-autostart` to disable persistently (delete to re-enable)
#   * LITT_COCKPIT marker prevents recursion if the cockpit spawns a shell
# Exiting LiTT (Ctrl+D on empty composer, or /exit) returns to normal Termux.
if [[ $- == *i* && -t 0 && -t 1 \
      && -z "${LITT_NO_AUTOSTART:-}" && -z "${LITT_COCKPIT:-}" \
      && ! -f "$HOME/.litt-no-autostart" ]]; then
  LITT_COCKPIT=1 litt
fi
# <<< LITT COCKPIT AUTOSTART <<<

# litt-audio wrapper: route `litt audio ...` to ~/bin/litt-audio
litt() {
  if [ "${1:-}" = "audio" ]; then shift; litt-audio "$@"; else command litt "$@"; fi
}

# >>> litt-svc watchdog revive >>>
# Ensure the service supervisor is alive. Cheap: one pgrep; the flock
# inside `litt-svc watch` makes a redundant spawn a no-op. Covers the
# case where Termux:Boot never fired (app not opened after reboot).
if ! pgrep -f "litt-svc watch" >/dev/null 2>&1; then
  nohup "$HOME/bin/litt-svc" watch >/dev/null 2>&1 &
fi
# <<< litt-svc watchdog revive <<<

# >>> litt-backup-sched (auto-revive; remove this block to disable) >>>
# DISABLED-DURING-CLEANUP litt-backup-sched start >/dev/null 2>&1 &
# <<< litt-backup-sched <<<

# LiTT command center
source ~/.config/litt/banner.sh
litt_banner
source "$HOME/.config/litt/ollama-routing.sh"

# POCKETOS PATH DEDUP
export PATH="$(printf '%s' "$PATH" | awk -v RS=: '
length($0) && !seen[$0]++ {
    printf "%s%s", sep, $0
    sep=":"
}')"
