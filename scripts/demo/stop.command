#!/usr/bin/env bash
# TableFlow demo (macOS): double-click to stop the local demo stack. Data is kept
# (pnpm demo:reset starts from a fresh database).
cd "$(dirname "$0")/../.." || exit 1

if ! docker info > /dev/null 2>&1; then
  echo "Docker is not running: the demo is not running either."
  read -r -p "Press Enter to close." _
  exit 0
fi

docker compose -p tableflow-demo -f docker-compose.yml -f docker-compose.demo.yml down
echo "TableFlow demo stopped. It stays off until you start it again."
read -r -p "Press Enter to close." _
