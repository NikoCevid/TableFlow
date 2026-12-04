#!/usr/bin/env bash
# TableFlow LAN demo (macOS), A-211: double-click to stop it. Data and the demo
# CA are kept.
cd "$(dirname "$0")/../.." || exit 1
if ! docker info > /dev/null 2>&1; then
  echo "Docker is not running: the demo is not running either."
  read -r -p "Press Enter to close." _
  exit 0
fi
node scripts/demo/lan.mjs down
echo "TableFlow LAN demo stopped."
read -r -p "Press Enter to close." _
