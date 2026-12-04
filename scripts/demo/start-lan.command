#!/usr/bin/env bash
# TableFlow LAN demo (macOS), A-211: double-click to start the demo for a tablet
# and a phone in the local Wi-Fi, over HTTPS on this computer's LAN address
# only. Local manual testing only; MFA is off.
cd "$(dirname "$0")/../.." || exit 1

if ! command -v node > /dev/null 2>&1; then
  echo "Node.js is not installed: https://nodejs.org"
  read -r -p "Press Enter to close." _
  exit 1
fi
if ! docker info > /dev/null 2>&1; then
  echo "Docker is not running. Start Docker Desktop, wait until it is ready, then try again."
  read -r -p "Press Enter to close." _
  exit 1
fi

if [ -n "$1" ]; then node scripts/demo/lan.mjs up --ip "$1"; else node scripts/demo/lan.mjs up; fi
read -r -p "Press Enter to close this window (the demo keeps running)." _
