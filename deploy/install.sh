#!/bin/bash
# Install and run the bridge on a fresh Ubuntu box. No secrets are written here:
# create .env yourself (see .env.example) before running this.
# Restarting ends any live call, after writing its record.
set -e
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "missing .env - copy .env.example and fill it"; exit 1; }
[ -f prompt.txt ] || echo "note: no prompt.txt, the bridge will use prompt.example.txt"
node -e 'process.exit(+process.versions.node.split(".")[0] < 22)' || { echo "Node 22 or newer is needed"; exit 1; }
npm ci --omit=dev --silent
mkdir -p /srv/gradglobe-call
command -v pm2 >/dev/null || npm install -g pm2 --silent
pm2 delete gradglobe-bridge >/dev/null 2>&1 || true
pm2 start bridge.js --name gradglobe-bridge --time
pm2 save >/dev/null
sleep 2
curl -s "localhost:${PORT:-3212}/api/health"; echo
