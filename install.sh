#!/bin/sh
# Installs AGY Bridge into OpenCode: checks the Antigravity CLI, signs in if needed, adds the plugin.
set -eu

PLUGIN="${AGY_BRIDGE_PLUGIN:-github:Myumiitsu/opencode-antigravity-cli-acp}"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
# `curl ... | sh` uses stdin for the script, so questions are read from the terminal.
has_tty() { (: </dev/tty) 2>/dev/null; }

find_opencode() {
  command -v opencode || command -v opencode-cli && return
  # OpenCode Desktop on macOS keeps its CLI here without adding it to PATH.
  ls -t "$HOME/Library/Application Support/"*opencode*/cli/*/opencode-cli 2>/dev/null | head -n 1
}

find_agy() {
  command -v agy && return
  for candidate in "$HOME/.local/bin/agy" "$HOME/.antigravity/bin/agy" /opt/homebrew/bin/agy /usr/local/bin/agy; do
    if [ -x "$candidate" ]; then
      say "$candidate"
      return
    fi
  done
}

OPENCODE="$(find_opencode || true)"
[ -n "$OPENCODE" ] || die "OpenCode was not found. Install it, open it once, then run this again."

AGY="$(find_agy || true)"
if [ -z "$AGY" ]; then
  if command -v brew >/dev/null 2>&1 && has_tty; then
    printf 'The Antigravity CLI (agy) is not installed. Install it with Homebrew? [y/N] '
    read -r answer </dev/tty
    case "$answer" in
      [yY]*) brew install --cask antigravity-cli ;;
    esac
    AGY="$(find_agy || true)"
  fi
  [ -n "$AGY" ] || die "Install the Antigravity CLI (https://antigravity.google/product/antigravity-cli), then run this again."
fi

if ! "$AGY" login --status >/dev/null 2>&1; then
  has_tty || die "agy is not signed in. Run '$AGY login', then run this again."
  say "Signing in to agy..."
  "$AGY" login </dev/tty
  "$AGY" login --status >/dev/null 2>&1 || die "agy is still not signed in."
fi

"$OPENCODE" plugin add "$PLUGIN" </dev/null
say "Done. In OpenCode, open /models and pick an AGY Bridge model (it can take a few seconds to appear)."
