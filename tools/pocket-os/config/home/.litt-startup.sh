export LITT_HOME="$HOME/litt-canonical"
export LITT_PROJECT="$HOME/litt-canonical"
export LITT_STATE_HOME="$HOME/.litt"
export LITT_CLI_ENTRY="$HOME/litt-canonical/packages/litt-cli/dist/index.js"
export PATH="$HOME/bin:$HOME/.local/bin:$PATH"
# Ollama route env — .bash_profile/.profile source this file for login
# shells, which never read ~/.bashrc; without it, `litt` in login,
# non-interactive, ssh, or boot contexts loses the PC-first route config.
[ -f "$HOME/.config/litt/ollama-routes.env" ] && source "$HOME/.config/litt/ollama-routes.env"
[ -f "$HOME/.config/litt/ollama-mode.env" ] && source "$HOME/.config/litt/ollama-mode.env"
[ -f "$HOME/.litt-install-path.sh" ] && source "$HOME/.litt-install-path.sh"
case "$PWD" in "$HOME"|"$HOME/litt-workspace"|"$HOME/litlabs-website"|"$HOME/litt") [ -d "$HOME/litt-canonical/.git" ] && cd "$HOME/litt-canonical" ;; esac
