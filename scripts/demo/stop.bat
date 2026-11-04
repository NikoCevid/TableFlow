@echo off
rem TableFlow demo (Windows): double-click to stop the local demo stack. Data is
rem kept (pnpm demo:reset starts from a fresh database).
setlocal
cd /d "%~dp0..\.."

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running: the demo is not running either.
  pause
  exit /b 0
)

docker compose -p tableflow-demo -f docker-compose.yml -f docker-compose.demo.yml down
echo TableFlow demo stopped. It stays off until you start it again.
pause
