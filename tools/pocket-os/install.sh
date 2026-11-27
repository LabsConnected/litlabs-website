#!/data/data/com.termux/files/usr/bin/bash
# install.sh — install the POCKETOS Termux bridge scripts from this
# version-controlled source tree into ~/bin.
#
#   tools/pocket-os/install.sh           install/update scripts
#   tools/pocket-os/install.sh --check   syntax-check only, no writes
#
# What it does:
#   1. Copies litt-pc-ai, pocket-ai, pocket-ai-guard to ~/bin (+x).
#   2. Installs workspace-map to ~/.config/pocket/ ONLY if absent —
#      local edits to the map are never clobbered.
#   3. Reports the active PC runtime resolution (env > runtime-root >
#      default C:\LiTT\pocket-rc).
#
# Active-runtime switching (no reinstall needed):
#   echo 'C:\LiTT\pocket-rc-candidate' > ~/.config/pocket/runtime-root
#   rm ~/.config/pocket/runtime-root        # back to default pocket-rc
#   POCKET_ROOT='C:\LiTT\pocket-rc' pocket ai agent "..."   # one-shot
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
BIN="$HOME/bin"
CONF="$HOME/.config/pocket"
SCRIPTS="litt-pc-ai pocket-ai pocket-ai-guard"

for s in $SCRIPTS; do bash -n "$SRC/$s"; done

if [ "${1:-}" = "--check" ]; then
  echo "syntax OK: $SCRIPTS"
  exit 0
fi

mkdir -p "$BIN" "$CONF"
for s in $SCRIPTS; do
  cp "$SRC/$s" "$BIN/$s"
  chmod +x "$BIN/$s"
done

if [ ! -f "$CONF/workspace-map" ]; then
  cp "$SRC/workspace-map" "$CONF/workspace-map"
  echo "installed workspace-map -> $CONF/workspace-map"
else
  echo "kept existing $CONF/workspace-map"
fi

RT="${POCKET_ROOT:-$(cat "$CONF/runtime-root" 2>/dev/null || true)}"
RT="${RT:-C:\\LiTT\\pocket-rc}"
echo "installed: $SCRIPTS -> $BIN"
echo "active PC runtime: $RT"
