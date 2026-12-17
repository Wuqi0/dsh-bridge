#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js not found in PATH. Please install Node.js 22+ first." >&2
  exit 1
fi

NODE_VER="$(node -v)"
MAJOR="${NODE_VER#v}"
MAJOR="${MAJOR%%.*}"
if [ "${MAJOR:-0}" -lt 22 ]; then
  echo "Error: Node.js $NODE_VER detected, but Node.js 22+ is required." >&2
  exit 1
fi
echo "[1/3] Node.js check passed: $NODE_VER"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST_DIR="$HOME/.gemini/config/plugins/dsh-bridge"
mkdir -p "$HOME/.gemini/config/plugins"

if [ "$SRC_DIR" != "$DST_DIR" ]; then
  rm -rf "$DST_DIR"
  cp -R "$SRC_DIR" "$DST_DIR"
  echo "[2/3] Installed dsh-bridge to: $DST_DIR"
else
  echo "[2/3] Already located in target plugin directory: $DST_DIR"
fi

echo "[3/3] Running read-only DSH bridge self-test (0 model tokens)..."
node "$DST_DIR/scripts/test-readonly.mjs"
echo ""
echo "Done! Open Antigravity -> Plugins and confirm 'DSH Agent Bridge' is enabled."
