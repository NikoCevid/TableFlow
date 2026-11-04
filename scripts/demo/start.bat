@echo off
rem TableFlow demo (Windows): double-click to start the local demo stack and open
rem http://localhost:3000/login. Local manual testing only; MFA is off.
setlocal
cd /d "%~dp0..\.."

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running. Start Docker Desktop, wait until it is ready, then try again.
  pause
  exit /b 1
)

echo Starting the TableFlow demo (the first start builds the images: several minutes)...
docker compose -p tableflow-demo -f docker-compose.yml -f docker-compose.demo.yml up -d --build --wait
if errorlevel 1 (
  echo The demo did not start. Logs: pnpm demo:logs ^(or: docker compose -p tableflow-demo logs^)
  pause
  exit /b 1
)

echo Waiting for http://localhost:3000/login ...
powershell -NoProfile -Command "for ($i = 0; $i -lt 120; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 http://localhost:3000/login | Out-Null; exit 0 } catch { Start-Sleep -Seconds 2 } }; exit 1"
if errorlevel 1 (
  echo http://localhost:3000/login did not answer within 4 minutes. Logs: pnpm demo:logs
  pause
  exit /b 1
)

start "" http://localhost:3000/login
type scripts\demo\demo-info.txt
echo.
echo You can close this window: the demo keeps running.
pause
