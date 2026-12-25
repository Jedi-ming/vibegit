#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 24 is required." >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Error: Node.js >= 24 is required (found $(node --version))." >&2
  exit 1
fi

SAFE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/vibegit-verify-home.XXXXXX")"
trap 'rm -rf "$SAFE_HOME"' EXIT
chmod 700 "$SAFE_HOME"

export HOME="$SAFE_HOME"
export XDG_CONFIG_HOME="$SAFE_HOME/.config"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_SYSTEM="$SAFE_HOME/empty-gitconfig"
export GIT_CONFIG_GLOBAL="$SAFE_HOME/empty-gitconfig"
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS="$SAFE_HOME/deny-askpass.sh"
export SSH_ASKPASS="$SAFE_HOME/deny-askpass.sh"
printf '' > "$GIT_CONFIG_GLOBAL"
printf '#!/bin/sh\nexit 1\n' > "$GIT_ASKPASS"
chmod 700 "$GIT_ASKPASS"

echo "==> Node $(node --version) · $(git --version)"
echo "==> Running contract check"
npm run test:contracts

echo "==> Running full test suite (isolated HOME, no global credential helpers)"
npm test
