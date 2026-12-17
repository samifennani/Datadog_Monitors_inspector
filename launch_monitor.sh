#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8888}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is required. Install from https://nodejs.org"
  exit 1
fi

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp ".env.example" ".env"
  echo "[Setup] Created .env from .env.example. Add your DATADOG_ACCESS_TOKEN for live queries."
fi

echo "Starting Monitor Inspector on http://localhost:${PORT} ..."
node daily_monitor_inspector.js --serve --open
