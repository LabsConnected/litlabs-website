# LiTT Termux canonical environment

export LITT_HOME="$HOME/litt-canonical"
export LITT_PROJECT="$HOME/litt-canonical"

# CLI state home — keeps ~/.litt authoritative for model-prefs.json,
# recent-projects.json, config.json, sessions.json. LITT_HOME above stays
# the REPOSITORY variable for the shell tooling that needs it.
export LITT_STATE_HOME="$HOME/.litt"

# PC Ollama routes
# Route-tier vars (OLLAMA_LAN_URL / OLLAMA_TAILSCALE_URL /
# OLLAMA_ROUTE_ORDER / OLLAMA_LOCAL_URL) are canonical ONLY in
# ~/.config/litt/ollama-routes.env — do not re-export them here.
# OLLAMA_HOST_PC stays: the .bashrc ollama-pc* helpers use it, and it
# names the same PC endpoint (non-conflicting legacy alias).
export OLLAMA_HOST_PC="http://[fd7a:115c:a1e0::4337:7b49]:11434"

# Canonical LiTT model selection: no global LITT_MODEL pin. A fixed id
# hard-fails on whichever Ollama endpoint lacks it — under tailscale-first
# routing (OLLAMA_ROUTE_ORDER in ollama-routes.env) a phone-model pin
# broke every PC-served request. With no pin, each endpoint's preference
# order serves its own build: litt-fast:2k on the PC,
# litt-oc-phone:1.7b-8k on the phone.
unset LITT_MODEL

# Do NOT maintain a competing coding-model override.
unset OLLAMA_CODE_MODEL

# Clean PATH
# Prepend LiTT paths and keep any PATH entries set before this file (was:
# PATH replaced outright). Dedupe so re-sourcing never grows PATH.
_litt_path="$PREFIX/bin:$HOME/bin:$HOME/.local/bin:$HOME/LiTT/bin:$PATH"
PATH=$(printf '%s' "$_litt_path" | awk -v RS=: -v ORS=: '!seen[$0]++ && length($0)' | sed 's/:$//')
export PATH; unset _litt_path

# LiTT owns model selection
unset OLLAMA_MODEL
unset OLLAMA_CODE_MODEL
