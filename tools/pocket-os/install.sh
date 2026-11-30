#!/data/data/com.termux/files/usr/bin/bash
# install.sh — install the POCKETOS Termux environment from this
# version-controlled source tree.
#
#   tools/pocket-os/install.sh           install/update scripts + config
#   tools/pocket-os/install.sh --check   syntax-check only, no writes
#   tools/pocket-os/install.sh --scripts-only   skip config files
#
# What it does:
#   1. Copies every executable in this directory to ~/bin (+x), except
#      *.ps1 (PC-side), *.md, this script, test-runtime.sh and
#      workspace-map (installed to ~/.config/pocket/ only if absent —
#      local edits to the map are never clobbered).
#   2. Installs config/** to its mirrored target:
#        config/ssh/rc            -> ~/.ssh/rc
#        config/ssh/environment   -> ~/.ssh/environment
#        config/sshd/*.conf       -> $PREFIX/etc/ssh/sshd_config.d/
#        config/termux-boot/*     -> ~/.termux/boot/
#        config/home/.*           -> ~/   (dotfiles: .litt-startup.sh ...)
#        config/litt/*            -> ~/.config/litt/
#        config/shell/.*          -> ~/   (.bashrc .bash_profile .profile)
#      Config files ARE canonical here: local edits must be made in the
#      repo, or they are overwritten on the next install.
#   3. Reports the active PC runtime resolution.
#
# NOT versioned on purpose: ~/.config/litt/env (contains API keys),
# ops.zsh/toolbox.zsh, and the personal scripts litt-menu, litt-audio,
# litt-note/inbox/last/capture, phone-*, hermes-*, devin, rish.
#
# Active-runtime switching (no reinstall needed):
#   echo 'C:\LiTT\pocket-rc-candidate' > ~/.config/pocket/runtime-root
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
BIN="$HOME/bin"
CONF="$HOME/.config/pocket"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"

# ---- collect installable scripts (flat files in this dir) ----
SCRIPTS=()
for f in "$SRC"/*; do
  b="$(basename "$f")"
  case "$b" in
    install.sh|test-runtime.sh|workspace-map|*.ps1|*.md) continue ;;
    *) [ -f "$f" ] && SCRIPTS+=("$b") ;;
  esac
done

syntax_check() {
  local f="$1" rc=0
  case "$f" in
    *.py) command -v python3 >/dev/null && python3 -m py_compile "$f" ;;
    *)    bash -n "$f" ;;
  esac || rc=$?
  return $rc
}

if [ "${1:-}" = "--check" ]; then
  for s in "${SCRIPTS[@]}"; do syntax_check "$SRC/$s" || { echo "SYNTAX FAIL: $s"; exit 1; }; done
  find "$SRC/config" -type f | while read -r c; do
    if bash -n "$c" 2>/dev/null; then :; else echo "note: $(basename "$c") not bash-clean (may be data)"; fi
  done
  echo "syntax OK: ${#SCRIPTS[@]} scripts"
  exit 0
fi

DO_CONFIG=1
[ "${1:-}" = "--scripts-only" ] && DO_CONFIG=0

mkdir -p "$BIN" "$CONF"
for s in "${SCRIPTS[@]}"; do
  syntax_check "$SRC/$s" || { echo "syntax check failed: $s" >&2; exit 1; }
  cp "$SRC/$s" "$BIN/$s"
  chmod +x "$BIN/$s"
done

if [ ! -f "$CONF/workspace-map" ]; then
  cp "$SRC/workspace-map" "$CONF/workspace-map"
  echo "installed workspace-map -> $CONF/workspace-map"
else
  echo "kept existing $CONF/workspace-map"
fi

if [ "$DO_CONFIG" -eq 1 ]; then
  install_cfg() { # $1 src-rel-under-config, $2 target
    local rel="$1" dst="$2"
    mkdir -p "$(dirname "$dst")"
    cp "$SRC/config/$rel" "$dst"
    echo "config $rel -> $dst"
  }
  [ -f "$SRC/config/ssh/rc" ]        && install_cfg ssh/rc          "$HOME/.ssh/rc"
  [ -f "$SRC/config/ssh/environment" ] && install_cfg ssh/environment "$HOME/.ssh/environment"
  chmod 700 "$HOME/.ssh" 2>/dev/null || true
  chmod 600 "$HOME/.ssh/environment" 2>/dev/null || true
  chmod 700 "$HOME/.ssh/rc" 2>/dev/null || true
  for c in "$SRC"/config/sshd/*.conf; do
    [ -e "$c" ] || continue
    install_cfg "sshd/$(basename "$c")" "$PREFIX/etc/ssh/sshd_config.d/$(basename "$c")"
  done
  for c in "$SRC"/config/termux-boot/*; do
    [ -e "$c" ] || continue
    install_cfg "termux-boot/$(basename "$c")" "$HOME/.termux/boot/$(basename "$c")"
    chmod +x "$HOME/.termux/boot/$(basename "$c")"
  done
  for c in "$SRC"/config/home/.*; do
    [ -e "$c" ] || continue
    install_cfg "home/$(basename "$c")" "$HOME/$(basename "$c")"
  done
  for c in "$SRC"/config/litt/*; do
    [ -e "$c" ] || continue
    install_cfg "litt/$(basename "$c")" "$HOME/.config/litt/$(basename "$c")"
    chmod +x "$HOME/.config/litt/$(basename "$c")" 2>/dev/null || true
  done
  for c in "$SRC"/config/shell/.*; do
    [ -e "$c" ] || continue
    install_cfg "shell/$(basename "$c")" "$HOME/$(basename "$c")"
  done
fi

# shellcheck source=/dev/null
. "$BIN/pocket-runtime.sh"
RT="$(pocket_runtime_root)"
echo "installed: ${#SCRIPTS[@]} scripts -> $BIN"
echo "active PC runtime: $RT"
