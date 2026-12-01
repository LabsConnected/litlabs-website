# ============================================================
# LiTT / LiTree canonical mobile environment
# ============================================================

export LITT_PROJECT="$HOME/litt-canonical"
export LITT_PROJECT_ROOT="$HOME/litt-canonical"

alias litt-home='cd "$HOME/litt-canonical"'
alias litt-opencode='cd "$HOME/litt-canonical" && opencode'
alias litt-hermes='cd "$HOME/litt-canonical" && hermes'

# litt-status is provided by $PREFIX/bin/litt-status (see also
# ~/.litt-functions). The old inline function that cd'd to the canonical
# repo as a side effect was removed — it shadowed the real command.
