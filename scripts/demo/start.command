#!/usr/bin/env bash
# TableFlow demo (macOS): double-click to start the local demo stack and open
# http://localhost:3000/login. Local manual testing only; MFA is off.
cd "$(dirname "$0")/../.." || exit 1

compose() { docker compose -p tableflow-demo -f docker-compose.yml -f docker-compose.demo.yml "$@"; }

if ! docker info > /dev/null 2>&1; then
  echo "Docker is not running. Start Docker Desktop, wait until it is ready, then try again."
  read -r -p "Press Enter to close." _
  exit 1
fi

echo "Starting the TableFlow demo (the first start builds the images: several minutes)..."
if ! compose up -d --build --wait; then
  echo "The demo did not start. Logs: pnpm demo:logs (or: docker compose -p tableflow-demo logs)"
  read -r -p "Press Enter to close." _
  exit 1
fi

echo "Waiting for http://localhost:3000/login ..."
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null http://localhost:3000/login; then
    open http://localhost:3000/login
    cat scripts/demo/demo-info.txt
    read -r -p "Press Enter to close this window (the demo keeps running)." _
    exit 0
  fi
  sleep 2
done
echo "http://localhost:3000/login did not answer within 4 minutes. Logs: pnpm demo:logs"
read -r -p "Press Enter to close." _
exit 1
