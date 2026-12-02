#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "============================================"
echo "  deeplink-web - Linux"
echo "============================================"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Please install Node.js 18+ (22+ recommended)."
  exit 1
fi
echo "Node: $(node -v)"

if [ ! -d web/node_modules ]; then
  echo "[1/3] Installing frontend dependencies..."
  if command -v pnpm >/dev/null 2>&1; then
    (cd web && pnpm install)
  else
    (cd web && npm install)
  fi
else
  echo "[1/3] Dependencies already installed."
fi

if [ ! -f web/dist/index.html ] || [ "${1:-}" = "--rebuild" ]; then
  echo "[2/3] Building frontend..."
  (cd web && npm run build)
else
  echo "[2/3] Build found. Use --rebuild to force a fresh build."
fi

RELAY_PID=""
cleanup() {
  if [ -n "$RELAY_PID" ]; then
    kill "$RELAY_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [ "${START_RELAY:-0}" = "1" ]; then
  echo "[3/3] Starting relay service on port ${RELAY_PORT:-8443}..."
  (cd relay && node src/server.mjs) &
  RELAY_PID=$!
else
  echo "[3/3] Relay skipped (START_RELAY=1 to enable)."
fi

PORT="${WEB_PORT:-8080}"
echo ""
echo "Open http://127.0.0.1:${PORT}/"
echo "Press Ctrl+C to stop."
echo ""
node server/server.mjs
