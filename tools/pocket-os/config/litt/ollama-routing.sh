export LITT_PC_OLLAMA="http://100.107.123.73:11434"
export LITT_PHONE_OLLAMA="http://127.0.0.1:11434"

# Mode gate (2026-11-25): in standalone mode the PC is known-unavailable —
# skip the per-shell connectivity probe entirely and pin the local lane.
# `litt-mode pc` restores the probe + PC-preferred selection below.
_LITT_OLLAMA_MODE="$(cat "$HOME/.config/litt/ollama-mode" 2>/dev/null || echo pc)"

if [ "$_LITT_OLLAMA_MODE" = "standalone" ]; then
  export OLLAMA_HOST="$LITT_PHONE_OLLAMA"
  export LITT_OLLAMA_URL="$LITT_PHONE_OLLAMA"
  export OLLAMA_ROUTE_ORDER="local"
  # Defaults only: an explicit LITT_MODEL (shell, profile, or a coding-model
  # override file) always wins, so a deliberate pin is never clobbered.
  : "${LITT_MODEL:=ollama:litt-oc-phone:1.7b-4k}"
  : "${LITT_SELECTED_MODEL:=litt-oc-phone:1.7b-4k}"
else
  # PC-first with local fallback DISABLED (2026-11-25): LITT_OLLAMA_URL is
  # a single-candidate override — pin it to the PC unconditionally so a PC
  # outage fails honestly offline instead of silently routing to the
  # on-device daemon. `litt-mode standalone` remains the explicit
  # local-only escape hatch.
  # OLLAMA_ROUTE_ORDER is enforced by @litt/models'
  # resolveOllamaRouteCandidates for entry points where the pin above is
  # not in env — "tailscale,lan" excludes the local daemon as a candidate
  # entirely, so phone Ollama can never win the route automatically.
  export OLLAMA_HOST="$LITT_PC_OLLAMA"
  export LITT_OLLAMA_URL="$LITT_PC_OLLAMA"
  export OLLAMA_ROUTE_ORDER="tailscale,lan"
  # Qualified default for PC-mode execution is the builder lane; the
  # experimental coder models are opt-in via an explicit LITT_MODEL.
  : "${LITT_MODEL:=ollama:litt-builder:8k}"
  : "${LITT_SELECTED_MODEL:=litt-builder:8k}"
fi
unset _LITT_OLLAMA_MODE
