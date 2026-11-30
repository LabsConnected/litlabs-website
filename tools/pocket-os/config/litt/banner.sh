litt_banner() {
  local repo branch model svc
  repo=${PWD##*/}
  branch=$(git branch --show-current 2>/dev/null)
  branch=${branch:-—}
  model="${LITT_MODEL:-}"
  if [ -z "$model" ]; then
    model=$(sed -n 's/.*"selectedModel"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${LITT_STATE_HOME:-$HOME/.litt}/model-prefs.json" 2>/dev/null | head -1)
    model="${model#ollama:}"
  fi
  model="${model:-auto}"
  if pgrep -f 'litt-svc' >/dev/null 2>&1; then
    svc='● phone services running'
  else
    svc='○ phone services — type services'
  fi

  local R=$'\033[0m' B=$'\033[1m'
  local TITLE=$'\033[38;5;183m' TAG=$'\033[38;5;103m' RULE=$'\033[38;5;99m'
  local NAME=$'\033[38;5;141m' DOT=$'\033[38;5;54m' DIM=$'\033[38;5;103m'
  local T1=$'\033[38;5;183m' T2=$'\033[38;5;141m' T3=$'\033[38;5;99m' T4=$'\033[38;5;61m'
  local rule='────────────────────────────────────────────────'

  printf '\n'
  printf '%s%s%-41s%s   ▄   %s\n' "$TITLE" "$B" '◬ LiTT' "$T1" "$R"
  printf '%s%-41s%s  ▄█▄  %s\n' "$TAG" 'build · ship · create' "$T2" "$R"
  local line3="$repo · $branch · $model"; line3=${line3:0:41}
  printf '%-41s%s ▄███▄ %s\n' "$line3" "$T3" "$R"
  printf '%s%-41s%s   █   %s\n' "$TAG" "$svc" "$T4" "$R"
  printf '%s%s%s\n' "$RULE" "$rule" "$R"
  printf '  %s%s%s %s······%s %s\n' "$NAME" "$B" 'menu    ' "$DOT" "$R" 'everything you can do'
  printf '  %s%s%s %s······%s %s\n' "$NAME" "$B" 'status  ' "$DOT" "$R" 'where everything stands'
  printf '  %s%s%s %s······%s %s\n' "$NAME" "$B" 'sync    ' "$DOT" "$R" 'get the latest code'
  printf '  %s%s%s %s······%s %s\n' "$NAME" "$B" 'services' "$DOT" "$R" 'phone services check'
  printf '  %s%s%s %s······%s %s\n' "$NAME" "$B" 'help    ' "$DOT" "$R" 'see this screen again'
  printf '\n'
  printf '%s%s%s\n' "$DIM" '— or just talk to LiTT —' "$R"
  printf '%s%s%s\n' "$RULE" "$rule" "$R"
  printf '\n'
}

# Larry's quick commands (added 2026-11-28 at his request): plain words
# he can remember, each wired to the real command underneath.
menu() {
  # Fixed 2026-11-29: 'litt menu' does not exist in the CLI, so the old
  # wiring bounced with "Unknown command: menu". Print the list here.
  printf '\n'
  printf '  EVERYTHING YOU CAN DO - just type the word:\n'
  printf '\n'
  printf '    menu       this list\n'
  printf '    status     where everything stands\n'
  printf '    sync       get the latest code for this phone\n'
  printf '    services   check the phone services are running\n'
  printf '    help       see the welcome screen again\n'
  printf '\n'
  printf '  TALKING TO LiTT:\n'
  printf '\n'
  printf '    litt             open LiTT and just talk\n'
  printf '    litt ask "..."   ask LiTT one question\n'
  printf '    pocket           type pocket alone - it shows its own list\n'
  printf '    pocket ai ask "..."  ask the phone brain a question
'
  printf '\n'
}
status() { litt status; }
services() { litt-svc status; }
help() { litt_banner; }
sync() {
  printf 'Getting the latest...\n'
  if git -C "$HOME/litt-canonical" fetch origin && git -C "$HOME/litt-canonical" merge --ff-only origin/main; then
    printf 'Done — this phone is up to date.\n'
  else
    printf 'Sync stopped safely — nothing was forced or overwritten. Tell LiTT and it will sort it out.\n'
  fi
}

litt_prompt() {
  local branch
  branch=$(git branch --show-current 2>/dev/null)
  PROMPT_DIRTRIM=3

  if [[ -n $branch ]]; then
    PS1="\[\033[38;5;141m\]◬\[\033[0m\] \w \[\033[38;5;183m\]$branch\[\033[0m\] \[\033[38;5;141m\]❯\[\033[0m\] "
  else
    PS1="\[\033[38;5;141m\]◬\[\033[0m\] \w \[\033[38;5;141m\]❯\[\033[0m\] "
  fi
}

PROMPT_COMMAND=litt_prompt
